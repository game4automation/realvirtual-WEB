// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { nativeConsentFailure } from '../project/rv-native-consent-protocol';
import type { ParametricRunOptions } from '../engine/rv-parametric-request';

/**
 * rv-parametric-regenerate — the asset-editor path of a parametric family
 * (plan-650 Phase 4, §2.6 "Editor-Pfad", F7).
 *
 * Changing the values of a family is ONE undo step (`withTransaction`):
 *
 *   deleteNode(_Generated)
 *   → importCad(GLB of the new variant)      — cached under (InputHash, 'param-v2', 'parametric')
 *   → reparentNode under the family node     — importCad always attaches at the model root
 *   → transformNode to the variant's local TRS (reparent keeps the WORLD pose)
 *   → renameNode back to `_Generated` when a sibling forced a unique name
 *   → setField Values + BakedInputHash
 *
 * The op log carries only the hash (geometry by cache key, like every CAD
 * import). A draft replay whose cache entry is gone asks the CAD provider of
 * format `'parametric'` — registered by `rv-parametric-component.ts` — which
 * rebuilds the variant from the family's base parts and the values stored in
 * `CADLink.Parametric` ({@link rebuildParametricGlb}). Deterministic generator
 * → the same tree as the original.
 *
 * The generator never runs while the simulation runs (§2.6a): a request at a
 * running simulation is deferred and applied at the next standstill.
 *
 * Loaded by dynamic import only (inspector commit, MCP tools, replay rebuild).
 */

import { parametricStoreFor } from './rv-parametric-edit-store';
import { getActiveAssetContext, getActiveAssetVersion } from './active-asset-store';
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { AssetDocument } from './rv-asset-document';
import { type CADLinkExtras, type NodeTransform } from './rv-asset-ops';
import { getCadGlb, putCadGlb, type CadCacheTier } from '../import/rv-cad-glb-cache';
import { objectToGlb } from '../import/rv-import-object';
import { weldImportedGlb } from '../import/rv-glb-weld';
import { PARAMETRIC_COMPONENT_TYPE, type ParamValue } from '../engine/rv-parametric-component';
import {
  buildVariant,
  canRegenerate,
  childNamed,
  resolveFamilyInputs,
  type VariantError,
} from '../engine/rv-parametric-family';
import { canUseParametricCache } from '../engine/rv-parametric-blueprint';
import { clearParametricGenerationProblem } from '../engine/rv-parametric-problems';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import { replaceGeneratedChild } from './rv-generated-child';
import { pathInPlacedContent } from '../engine/rv-reference-scope';

/** Refusals already reported by the native grant decision. */
const NATIVE_RUN_RULE_CODES: ReadonlySet<unknown> = new Set(['consent-required']);

/** Refusal of a family inside placed content (fix round 3, T1). */
export const PLACED_CONTENT_CODE = 'parametric-placed-content';
export const PLACED_CONTENT_MESSAGE = 'This family is part of a placed asset. Change its parameters in the Layout Planner, or open the asset to edit its family.';

/** Fixed quality token of every parametric cache entry (§2.6, R2-Finding 6). */
export const PARAMETRIC_CACHE_QUALITY = 'param-v2';
/** Problem code of a refused hand-attach under `_Generated` (F10). */
export const PROBLEM_MANUAL_ATTACH = 'parametric-manual-attach';
/** Problem code of a failed regeneration. */
export const PROBLEM_REGENERATE_FAILED = 'parametric-regenerate-failed';

// ─── Paths ───────────────────────────────────────────────────────────────

/** Path of `node` relative to `modelRoot` (`''` = the root itself), or null when outside. */
export function relativeFamilyPath(modelRoot: Object3D, node: Object3D): string | null {
  const names: string[] = [];
  let n: Object3D | null = node;
  while (n && n !== modelRoot) {
    names.unshift(n.name);
    n = n.parent;
  }
  return n === modelRoot ? names.join('/') : null;
}

/** Resolve a {@link relativeFamilyPath} below `modelRoot`, or null. */
export function resolveFamilyPath(modelRoot: Object3D, rel: string): Object3D | null {
  if (rel === '') return modelRoot;
  let n: Object3D | null = modelRoot;
  for (const name of rel.split('/')) {
    n = n ? childNamed(n, name) : null;
  }
  return n;
}

function transformOf(node: Object3D): NodeTransform {
  return {
    position: node.position.toArray() as [number, number, number],
    quaternion: node.quaternion.toArray() as [number, number, number, number],
    scale: node.scale.toArray() as [number, number, number],
  };
}

function sameValues(a: Readonly<Record<string, unknown>> | undefined, b: Readonly<Record<string, unknown>>): boolean {
  if (!a) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && kb.every((k) => a[k] === b[k]);
}

// ─── Regenerate ──────────────────────────────────────────────────────────

export interface RegenerateContext {
  viewer: RVViewer;
  doc: AssetDocument;
  /** Optional input resolver for hosts that control asynchronous calculation. */
  resolveInputs?: typeof resolveFamilyInputs;
}

export interface RegenerateOptions extends ParametricRunOptions {
  /** Regenerate even when the values hash equals `BakedInputHash`. */
  force?: boolean;
  /**
   * plan-2429 fix round 3 (C2): the checked result of an accept, installed as is —
   * no cache lookup, no further generator run. Refused when its `inputHash` is not
   * the hash the stored definition resolves to.
   */
  checkedResult?: { inputHash: string; glb: ArrayBuffer };
}

export type RegenerateOutcome =
  | {
      status: 'applied';
      familyPath: string;
      generatedPath: string;
      inputHash: string;
      values: Record<string, ParamValue>;
      /** The variant came from the CAD-GLB cache — no generator run. */
      cacheHit: boolean;
      cacheTier: CadCacheTier | null;
      messages: { level: 'info' | 'warning'; text: string }[];
      stats: { instances: number; meshes: number; vertices: number; interruptTicks: number; elapsedMs: number } | null;
    }
  | { status: 'unchanged'; familyPath: string; inputHash: string; values: Record<string, ParamValue> }
  | { status: 'deferred'; familyPath: string; reason: string }
  | { status: 'superseded'; familyPath: string }
  | { status: 'failed'; familyPath: string; error: VariantError };

/**
 * Regenerate the family at `familyPath` (full registry path) with `values`
 * (partial values are completed by the stored ones, then normalized) as ONE
 * undo step. Never throws for a generator/assembly failure — the old variant
 * stays and the outcome (plus a Problems entry) names the cause.
 */
export async function regenerateParametric(
  ctx: RegenerateContext,
  familyPath: string,
  values?: Readonly<Record<string, unknown>>,
  opts: RegenerateOptions = {},
): Promise<RegenerateOutcome> {
  const node = ctx.viewer.registry?.getNode(familyPath);
  if (!node) return calculateAndCommit(ctx, familyPath, values, opts);
  const root = ctx.viewer.currentModelRoot;
  const openId = ctx.viewer.documentOpenId;
  const address = ctx.viewer.registry?.getAddressForNode(node);
  const active = getActiveAssetContext();
  const activeVersion = getActiveAssetVersion();
  const valid = () => ctx.viewer.documentOpenId === openId && ctx.viewer.currentModelRoot === root
    && ctx.viewer.registry?.getAddressForNode(node) === address
    && !!root && relativeFamilyPath(root, node) !== null
    && (active?.doc !== ctx.doc || (getActiveAssetContext()?.doc === ctx.doc && getActiveAssetVersion() === activeVersion));
  const store = parametricStoreFor(ctx.viewer, node, ctx.doc);
  if (!store.getSnapshot().busy && !store.getSnapshot().pending) {
    store.update({ draft: { ...(node.userData.realvirtual?.ParametricComponent?.Values ?? {}) } });
  }
  return store.request(values ?? {}, valid,
    (desired, current) => calculateAndCommit(ctx, familyPath, desired, opts, current),
    () => ({ status: 'superseded', familyPath }));
}

async function calculateAndCommit(
  ctx: RegenerateContext, familyPath: string, values: Readonly<Record<string, unknown>> | undefined,
  opts: RegenerateOptions, current: () => boolean = () => true,
): Promise<RegenerateOutcome> {
  const { viewer, doc } = ctx;
  const documentOpenId = viewer.documentOpenId;
  const problemId = `${PROBLEM_REGENERATE_FAILED}:${familyPath}`;
  const fail = (error: VariantError): RegenerateOutcome => {
    if (!current()) return { status: 'superseded', familyPath };
    // `Three` consent: the run rule reported its own entry (plan-2429).
    if (NATIVE_RUN_RULE_CODES.has(error.code)) { clearProblem(problemId); return { status: 'failed', familyPath, error,
      ...nativeConsentFailure(error) }; }
    reportProblem({
      id: problemId, severity: 'error', code: PROBLEM_REGENERATE_FAILED,
      title: `Parametric family could not be regenerated (${error.code})`,
      detail: `${error.message} — the previous variant is kept.`,
      nodePath: familyPath,
    });
    return { status: 'failed', familyPath, error };
  };

  if (!canRegenerate(viewer as never)) {
    deferRegenerate(ctx, familyPath, values, opts, current);
    return { status: 'deferred', familyPath, reason: 'simulation is running — applied at the next standstill' };
  }

  const modelRoot = viewer.currentModelRoot;
  const family = viewer.registry?.getNode(familyPath) ?? null;
  if (!modelRoot || !family) return fail({ stage: 'input', code: 'not-found', message: `node not found: ${familyPath}` });
  const rel = relativeFamilyPath(modelRoot, family);
  if (rel === null) return fail({ stage: 'input', code: 'not-found', message: `${familyPath} is not part of the open asset` });
  // Fix round 3 (T1): a family inside placed content is baked content of another file;
  // what would run there is the asset's code (or an override of it). Every entry
  // (command, MCP tool, accept) is refused here, not only the command's `enabled`.
  if (pathInPlacedContent(familyPath, viewer.registry)) {
    return fail({ stage: 'input', code: PLACED_CONTENT_CODE, message: PLACED_CONTENT_MESSAGE });
  }

  const stored = (family.userData.realvirtual?.[PARAMETRIC_COMPONENT_TYPE] ?? {}) as Record<string, unknown>;
  const merged = { ...((stored.Values ?? {}) as Record<string, unknown>), ...(values ?? {}) };

  let inputs;
  try {
    await viewer.features?.ensureForComponentTypes([PARAMETRIC_COMPONENT_TYPE]);
    inputs = await (ctx.resolveInputs ?? resolveFamilyInputs)(family, merged);
  } catch (e) {
    return fail({ stage: 'input', code: 'invalid-input', message: e instanceof Error ? e.message : String(e) });
  }
  const generatedName = inputs.family.generatedRootName;
  const oldGenerated = childNamed(family, generatedName);
  if (!opts.force && oldGenerated && stored.BakedInputHash === inputs.inputHash
      && sameValues(stored.Values as Record<string, unknown> | undefined, inputs.values)) {
    clearProblem(problemId);
    clearParametricGenerationProblem(family.name);
    return { status: 'unchanged', familyPath, inputHash: inputs.inputHash, values: inputs.values };
  }

  if (opts.checkedResult && opts.checkedResult.inputHash !== inputs.inputHash) {
    return fail({ stage: 'input', code: 'invalid-input', message: 'The accepted result does not belong to the stored definition; nothing was installed' });
  }
  // The checked Accept payload belongs to this request. Only cache hits need the gate check.
  const cached = opts.checkedResult ? null : await getCadGlb(inputs.inputHash, PARAMETRIC_CACHE_QUALITY, 'parametric');
  let glb = opts.checkedResult?.glb ?? (cached && canUseParametricCache(cached, inputs.usesBlueprint) ? cached : null);
  const cacheHit = !opts.checkedResult && glb !== null;
  let messages: { level: 'info' | 'warning'; text: string }[] = [];
  let stats: Extract<RegenerateOutcome, { status: 'applied' }>['stats'] = null;
  let localTransform: NodeTransform | null = null;
  if (!glb) {
    const { requireParametricGeneratorConsent, parametricCodeSnapshot } = await import('../engine/rv-parametric-consent');
    const checkedCode = parametricCodeSnapshot(family);
    let consent;
    try { consent = await requireParametricGeneratorConsent(viewer, family, { ...opts, ...checkedCode, documentOpenId }); }
    catch (e) {
      const raw = (e as { code?: unknown } | null)?.code;
      const code = NATIVE_RUN_RULE_CODES.has(raw) ? raw as string : 'parametric-generator-refused';
      return fail({ ...e as Partial<VariantError>, stage: 'generator', code, message: e instanceof Error ? e.message : String(e) });
    }
    if (!current()) return { status: 'superseded', familyPath };
    // The token covers exactly the code the run rule checked (plan-2429):
    // a runtime or code change meanwhile makes buildVariant refuse.
    const variant = await buildVariant(family, inputs.values, undefined, false, family, { checkedCode, nativeConsent: consent, documentOpenId });
    if (!variant.ok) return fail(variant.error);
    inputs = variant.inputs;
    messages = variant.messages;
    stats = {
      instances: variant.assemblyStats.instances, meshes: variant.assemblyStats.meshes,
      vertices: variant.assemblyStats.vertices, interruptTicks: variant.generatorStats.interruptTicks,
      elapsedMs: variant.elapsedMs,
    };
    localTransform = transformOf(variant.root);
    try { glb = await objectToGlb(variant.root); }
    catch (e) { return fail({ stage: 'assembly', code: 'export-failed', message: e instanceof Error ? e.message : String(e) }); }
    finally { variant.dispose(); }
  } else {
    // The cached subtree carries its assembly frame. A mixed/blueprint result
    // is family-local, while legacy base-only results retain PartsRoot's TRS.
    const { readParametricRootTransform } = await import('../engine/rv-parametric-glb-transform');
    localTransform = readParametricRootTransform(glb);
  }

  const cadlink: CADLinkExtras = {
    File: `${family.name || 'family'}.parametric`,
    Sha256: inputs.inputHash,
    Quality: PARAMETRIC_CACHE_QUALITY,
    ImportScaleFactor: 1,
    ZIsUpVector: false,
    Converter: 'parametric',
    Parametric: { FamilyPath: rel, Values: { ...inputs.values } },
  };
  const prevValues = stored.Values;
  const prevHash = stored.BakedInputHash;
  let generatedPath = '';

  // No document or history mutation may happen for an obsolete calculation.
  if (!current()) return { status: 'superseded', familyPath };
  try {
    await doc.withTransaction(`Regenerate ${family.name}`, async () => {
      generatedPath = await replaceGeneratedChild(doc, {
        owner: family, ownerPath: familyPath, oldChild: oldGenerated, name: generatedName,
        // The op keeps `cadlink` for replay; nothing reads it on the node, where it
        // only made generated geometry look like a CAD import (same as primitives).
        glb: glb!, cadlink, localTransform, removeCadLink: true,
      });
      await doc.setFieldAwaited(familyPath, PARAMETRIC_COMPONENT_TYPE, 'Values', { ...inputs.values }, prevValues);
      if (inputs.usesBlueprint && JSON.stringify(stored.Materials ?? []) !== JSON.stringify(inputs.family.extras.Materials ?? [])) {
        await doc.setFieldAwaited(familyPath, PARAMETRIC_COMPONENT_TYPE, 'Materials', inputs.family.extras.Materials ?? [], stored.Materials);
      }
      await doc.setFieldAwaited(familyPath, PARAMETRIC_COMPONENT_TYPE, 'BakedInputHash', inputs.inputHash, prevHash);
    });
  } catch (e) {
    return fail({ stage: 'assembly', code: 'commit-failed', message: e instanceof Error ? e.message : String(e) });
  }
  clearProblem(problemId);
  clearParametricGenerationProblem(family.name);
  return {
    status: 'applied', familyPath, generatedPath, inputHash: inputs.inputHash, values: inputs.values,
    cacheHit, cacheTier: null, messages, stats,
  };
}

// ─── Deferral (§2.6a) ────────────────────────────────────────────────────

interface Deferred {
  ctx: RegenerateContext;
  familyPath: string;
  current: () => boolean;
  values?: Readonly<Record<string, unknown>>;
  opts: RegenerateOptions;
}

const deferred = new Map<object, Deferred>();
let deferTimer: ReturnType<typeof setInterval> | null = null;
/** Poll period of the standstill check while something is deferred. */
const DEFER_POLL_MS = 500;

/** Families with a deferred regeneration (inspector: "applied when the simulation stops"). */
export function getDeferredFamilies(): string[] {
  return [...deferred.values()].map((d) => d.familyPath);
}

/** Drop every deferred regeneration (document closed, tests). */
export function clearDeferredRegenerations(): void {
  for (const key of deferred.keys()) (key as ReturnType<typeof parametricStoreFor>).cancel();
  deferred.clear();
  if (deferTimer) { clearInterval(deferTimer); deferTimer = null; }
}

function deferRegenerate(
  ctx: RegenerateContext, familyPath: string, values: Readonly<Record<string, unknown>> | undefined, opts: RegenerateOptions, current: () => boolean,
): void {
  // The latest request wins; its values complete the earlier ones.
  const node = ctx.viewer.registry?.getNode(familyPath);
  if (!node) throw new Error(`node not found: ${familyPath}`);
  const key = parametricStoreFor(ctx.viewer, node, ctx.doc);
  const prev = deferred.get(key);
  deferred.set(key, { ctx, familyPath, current, values: { ...(prev?.values ?? {}), ...(values ?? {}) }, opts });
  if (!deferTimer) deferTimer = setInterval(() => { void flushDeferredRegenerations(); }, DEFER_POLL_MS);
}

/** Apply every deferred regeneration whose viewer is at a standstill. Returns the outcomes. */
export async function flushDeferredRegenerations(): Promise<RegenerateOutcome[]> {
  const out: RegenerateOutcome[] = [];
  for (const [key, d] of [...deferred]) {
    const path = d.familyPath;
    if (!d.current()) { deferred.delete(key); (key as ReturnType<typeof parametricStoreFor>).cancel(); continue; }
    if (!canRegenerate(d.ctx.viewer as never)) continue;
    deferred.delete(key);
    out.push(await regenerateParametric(d.ctx, path, d.values, d.opts));
  }
  if (deferred.size === 0 && deferTimer) { clearInterval(deferTimer); deferTimer = null; }
  return out;
}

// ─── Replay rebuild (CAD provider 'parametric') ──────────────────────────

/**
 * Rebuild the GLB of a parametric `importCad` whose cache entry is gone:
 * resolve the family from `cadlink.Parametric.FamilyPath`, run generator +
 * assembly with the recorded values, verify the `InputHash` still matches
 * (base parts or code unchanged), cache and return the bytes. Throws with a
 * user-facing reason when the variant cannot be reproduced.
 */
export async function rebuildParametricGlb(cadlink: CADLinkExtras, modelRoot: Object3D | null, host?: object): Promise<ArrayBuffer> {
  const viewer = host as RVViewer | undefined;
  const documentOpenId = viewer?.documentOpenId;
  const p = cadlink.Parametric;
  if (!p) throw new Error('parametric variant without CADLink.Parametric — cannot be regenerated');
  if (!modelRoot) throw new Error('no asset loaded to regenerate the parametric variant from');
  const family = resolveFamilyPath(modelRoot, p.FamilyPath);
  if (!family) throw new Error(`parametric family "${p.FamilyPath}" not found in the asset`);
  const { requireParametricGeneratorConsent, parametricCodeSnapshot } = await import('../engine/rv-parametric-consent');
  let consent;
  let checkedCode;
  try {
    await viewer?.features?.ensureForComponentTypes([PARAMETRIC_COMPONENT_TYPE]);
    checkedCode = parametricCodeSnapshot(family);
    consent = await requireParametricGeneratorConsent(viewer, family, { ...checkedCode, documentOpenId, allowConsentDialog: false });
  } catch (e) {
    if (NATIVE_RUN_RULE_CODES.has((e as { code?: unknown } | null)?.code)) throw e; // reported by the run rule
    reportProblem({ id: `${PROBLEM_REGENERATE_FAILED}:${p.FamilyPath}`, severity: 'error', code: PROBLEM_REGENERATE_FAILED,
      title: 'Parametric replay could not run', detail: e instanceof Error ? e.message : String(e), nodePath: p.FamilyPath });
    throw e;
  }
  const variant = await buildVariant(family, p.Values, undefined, false, family, { checkedCode, nativeConsent: consent, documentOpenId });
  if (!variant.ok) throw Object.assign(new Error(`regenerating "${p.FamilyPath}" failed (${variant.error.code}): ${variant.error.message}`), variant.error);
  let glb: ArrayBuffer;
  try { glb = weldImportedGlb(await objectToGlb(variant.root), cadlink.File); }
  finally { variant.dispose(); }
  clearProblem(`${PROBLEM_REGENERATE_FAILED}:${p.FamilyPath}`);
  if (variant.inputs.inputHash !== cadlink.Sha256) {
    // Base parts or rule code changed since the op was recorded. The truthful geometry is the
    // variant of the CURRENT parts — an exception here would break the whole regenerate
    // composite (its reparent would find no node). The family's `BakedInputHash` then no longer
    // matches, which `web_parametric_inspect` reports as upToDate:false. Not cached under the
    // old key: that key names a different variant.
    console.warn(
      `[parametric] family "${p.FamilyPath}" changed since this variant was recorded (base parts or rule code) `
      + '— replayed with the current parts; regenerate it to refresh the baked hash.',
    );
    return glb;
  }
  // Same weld as `importCad` applies before caching — the cache holds one form.
  await putCadGlb(cadlink.Sha256, cadlink.Quality, glb, 'parametric');
  return glb;
}
