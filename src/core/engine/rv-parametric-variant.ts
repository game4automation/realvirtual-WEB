// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-parametric-variant — the placement path of a parametric family
 * (plan-650 Phase 5, §2.6 "Laufzeit-Pfad").
 *
 * `ModelCache` calls this on a FRESHLY decoded tree of the asset (never the
 * shared master) when a placement's `AssetOverrides` ask for family values:
 *
 *   1. {@link resolveParametricVariant} — find each family by NodeId, normalize
 *      the requested values against its schema, compute the `InputHash`. A
 *      family whose hash equals `BakedInputHash` needs nothing; when no family
 *      needs anything the placement IS the base bake (`variantHash: null`).
 *   2. `apply()` — per family that needs it: the CAD-GLB cache under the fixed
 *      triple (InputHash, 'param-v2', 'parametric') first (F15, zero generator
 *      runs), else generator + assembly (and the result is cached). The new
 *      `_Generated` replaces the old one under the family node; `Values` and
 *      `BakedInputHash` are stamped. `_Parts` is left for the pre-bake hook
 *      (`rv-parametric-component.ts`) that removes it from every bake.
 *
 * The generator never runs while the simulation runs (§2.6a): `apply` takes a
 * standstill probe and refuses (`ParametricDeferredError`) instead of running.
 *
 * Loaded by dynamic import only (from `ModelCache`).
 */

import type { Object3D, Mesh } from 'three';
import type { BakedAsset } from './rv-bake-chunk';
import { UNKNOWN_BYTE_ORIGIN, type ByteOrigin } from './rv-script-trust';
import {
  PARAMETRIC_COMPONENT_TYPE,
  storedParametricRuntime,
  type ParametricRequest,
  type ParamValue,
} from './rv-parametric-component';
import { buildVariant, childNamed, resolveFamilyInputs, type FamilyInputs } from './rv-parametric-family';
import { canonicalJSON, sha256Hex } from './rv-parametric-hash';
import { getNodeId } from './rv-node-id';
import { identityIdOf } from './rv-decode-identity';
import { nativeRunConsent } from './rv-native-run-consent';
import { parametricCodeSnapshot } from './rv-parametric-consent';
import type { NativeConsentToken } from './rv-parametric-native';
import { checkParametricRequest, type ParametricRunOptions } from './rv-parametric-request';

/**
 * A gate's answer: false = deferred, true = Sandbox may run, an object = the
 * consent token for this `Three` code ({@link NativeConsentToken}; verified by `buildVariant`).
 */
export type ParametricGateVerdict = boolean | object;
import { disposeParametricTree, ownParsedParametricResources, parametricResourcesOf } from './rv-parametric-resources';
import { canUseParametricCache, getBlueprintExecutor } from './rv-parametric-blueprint';
import { clearParametricGenerationProblem, publishParametricPortProblems, reportParametricGenerationProblem } from './rv-parametric-problems';
import { compensateParametricPorts } from './rv-parametric-port-scale';
export { disposeParametricTree } from './rv-parametric-resources';
export { clearParametricGenerationProblem } from './rv-parametric-problems';

/** Fixed quality token of every parametric cache entry (same as the editor path). */
export const PARAMETRIC_CACHE_QUALITY = 'param-v2';

export { PROBLEM_VARIANT_BUDGET } from './rv-model-cache-options';

/** The host's standstill/consent gate refused this generator run. */
export class ParametricDeferredError extends Error {
  readonly code = 'parametric-deferred';
  constructor(family: string) {
    super(`parametric family "${family}": generation was refused by the generation gate; check the script consent decision before retrying`);
    this.name = 'ParametricDeferredError';
  }
}

/** One family of the request that needs a new `_Generated`. */
export interface VariantFamily {
  node: Object3D;
  inputs: FamilyInputs;
}

export interface PreparedVariant {
  /** Hash of the variant, or null when every family is at its baked values (= base bake). */
  variantHash: string | null;
  /** The families that need a rebuild (empty when `variantHash` is null). */
  families: VariantFamily[];
  /** Families of the request that were not found in the asset (NodeId unknown / no family). */
  missing: string[];
}

export interface ApplyVariantOptions {
  signal?: AbortSignal;
  documentOpenId?: number;
  /** Standstill probe — false = the generator must not run now (§2.6a). Default: allowed. */
  canRunGenerator?: (family: Object3D) => ParametricGateVerdict | Promise<ParametricGateVerdict>;
}

export interface ApplyVariantStats {
  generatorRuns: number;
  cacheHits: number;
}

function nodesById(root: Object3D): Map<string, Object3D> {
  const out = new Map<string, Object3D>();
  root.traverse((n) => {
    const id = getNodeId(n);
    if (id && !out.has(id)) out.set(id, n);
  });
  return out;
}

/**
 * Step 1: inputs + `InputHash` of every requested family on `tree`. Throws with
 * a user-facing message on an invalid value (the placement then shows its
 * hole + problem instead of a silently wrong variant).
 */
export async function resolveParametricVariant(
  tree: Object3D,
  requests: readonly ParametricRequest[],
): Promise<PreparedVariant> {
  const byId = nodesById(tree);
  const families: VariantFamily[] = [];
  const missing: string[] = [];
  const keyParts: [string, string][] = [];
  for (const req of requests) {
    const node = byId.get(req.familyNodeId);
    const stored = node?.userData?.realvirtual?.[PARAMETRIC_COMPONENT_TYPE] as Record<string, unknown> | undefined;
    if (!node || !stored) { missing.push(req.familyNodeId); continue; }
    // Partial override values are completed by the asset's stored ones.
    const merged = { ...((stored.Values ?? {}) as Record<string, unknown>), ...req.values };
    let inputs: FamilyInputs;
    try {
      inputs = await resolveFamilyInputs(node, merged);
    } catch (e) {
      throw new Error(`parametric family "${node.name}": ${e instanceof Error ? e.message : String(e)}`);
    }
    if (inputs.inputHash === stored.BakedInputHash && childNamed(node, inputs.family.generatedRootName)) continue;
    families.push({ node, inputs });
    keyParts.push([req.familyNodeId, inputs.inputHash]);
  }
  if (missing.length > 0) {
    console.warn(`[parametric] placement override names ${missing.length} family node(s) the asset does not have: ${missing.join(', ')}`);
  }
  const variantHash = families.length === 0 ? null : (await sha256Hex(canonicalJSON(keyParts))).slice(0, 32);
  return { variantHash, families, missing };
}

/** Re-evaluate after generation too, for rules constructing the blueprint key dynamically. */
export async function generatedVariantHash(prepared: PreparedVariant): Promise<string> {
  return (await sha256Hex(canonicalJSON(prepared.families.map(f => [getNodeId(f.node), f.inputs.inputHash])))).slice(0, 32);
}

/** Replace `_Generated` of one family with `generated` and stamp the values. */
function installGenerated(fam: VariantFamily, generated: Object3D): void {
  const { node, inputs } = fam;
  const name = inputs.family.generatedRootName;
  const old = childNamed(node, name);
  if (old) {
    node.remove(old);
    const protectedResources = new Set<unknown>();
    inputs.partsRoot?.traverse(n => {
      const mesh = n as Mesh;
      if (mesh.geometry) protectedResources.add(mesh.geometry);
      if (mesh.material) for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) protectedResources.add(mat);
    });
    disposeParametricTree(old, undefined, protectedResources);
  }
  generated.name = name;
  // Assembly (or the cached GLB) owns the frame. Blueprint roots use the
  // family frame; legacy base-only variants still carry the PartsRoot frame.
  node.add(generated);
  // Cached GLBs may predate port compensation. Assigning 1 / ancestor scale
  // again leaves already compensated ports unchanged; the family/outer frame
  // is excluded by the generated root, just as it is during assembly.
  publishParametricPortProblems(identityIdOf(node) ?? 'family', compensateParametricPorts(generated));
  const pc = node.userData.realvirtual[PARAMETRIC_COMPONENT_TYPE] as Record<string, unknown>;
  pc.Values = { ...inputs.values } as Record<string, ParamValue>;
  if (inputs.usesBlueprint) pc.Materials = inputs.family.extras.Materials ?? [];
  pc.BakedInputHash = inputs.inputHash;
}

/**
 * Step 2: build (or fetch from the CAD-GLB cache) the `_Generated` subtree of
 * every family in `prepared` and install it on the tree. Mutates the tree.
 */
export async function applyParametricVariant(
  prepared: PreparedVariant,
  opts: ApplyVariantOptions = {},
): Promise<ApplyVariantStats> {
  const stats: ApplyVariantStats = { generatorRuns: 0, cacheHits: 0 };
  if (prepared.families.length === 0) return stats;
  const cache = await import('../import/rv-cad-glb-cache');
  for (const fam of prepared.families) {
    checkParametricRequest(opts.signal);
    const hash = fam.inputs.inputHash;
    const bytes = await cache.getCadGlb(hash, PARAMETRIC_CACHE_QUALITY, 'parametric');
    checkParametricRequest(opts.signal);
    if (bytes && canUseParametricCache(bytes, fam.inputs.usesBlueprint)) {
      const { parseGlbSubtree } = await import('./rv-glb-parse');
      const generated = await parseGlbSubtree(bytes);
      ownParsedParametricResources(generated);
      try { checkParametricRequest(opts.signal); installGenerated(fam, generated); }
      catch (e) { disposeParametricTree(generated); throw e; }
      stats.cacheHits++;
      continue;
    }
    if (fam.inputs.usesBlueprint && !getBlueprintExecutor()) {
      throw Object.assign(new Error('Blueprint executor is unavailable'), { code: 'blueprint-unavailable' });
    }
    // plan-2429 2.8 Nr. 2: `Three` code runs only behind a gate; without one it is refused.
    const checkedCode = parametricCodeSnapshot(fam.node);
    const native = checkedCode.runtime === 'Three';
    const verdict = opts.canRunGenerator ? await opts.canRunGenerator(fam.node)
      : native ? await nativeRunConsent(opts.documentOpenId, fam.inputs.family.extras.Code) : true;
    checkParametricRequest(opts.signal);
    if (!verdict) throw new ParametricDeferredError(fam.node.name);
    // `Three`: only the gate's token runs, and only for the code it was minted for (fix round finding 2).
    const variant = await buildVariant(fam.node, fam.inputs.values, undefined, false, fam.node,
      { checkedCode, nativeConsent: typeof verdict === 'object' ? verdict as NativeConsentToken : null,
        documentOpenId: typeof verdict === 'object' ? (verdict as NativeConsentToken).documentOpenId : opts.documentOpenId });
    if (!variant.ok) {
      throw Object.assign(new Error(`parametric family "${fam.node.name}" (${variant.error.code}): ${variant.error.message}`), variant.error);
    }
    if (opts.signal?.aborted) { variant.dispose(); checkParametricRequest(opts.signal); }
    stats.generatorRuns++;
    // Cache in the editor's form (welded GLB) — best effort, a 'none' tier just means the next
    // cold open runs the generator again (never a dead node).
    try {
      const [{ objectToGlb }, { weldImportedGlb }] = await Promise.all([
        import('../import/rv-import-object'), import('../import/rv-glb-weld'),
      ]);
      const glb = weldImportedGlb(await objectToGlb(variant.root), `${fam.node.name}.parametric`);
      if (!opts.signal?.aborted) await cache.putCadGlb(variant.inputs.inputHash, PARAMETRIC_CACHE_QUALITY, glb, 'parametric');
    } catch (e) {
      console.warn(`[parametric] caching the variant of "${fam.node.name}" failed (next open regenerates):`, e);
    }
    fam.inputs = variant.inputs;
    try { checkParametricRequest(opts.signal); installGenerated(fam, variant.root); }
    catch (e) { variant.dispose(); throw e; }
    clearParametricGenerationProblem(fam.node.name);
  }
  return stats;
}

/** What ModelCache hands to {@link bakeParametricVariant} (kept here so the boot path stays small). */
export interface VariantBakeJob {
  prepared: PreparedVariant;
  tree: Object3D;
  /** Host standstill/consent gate (plan-2346); asked with the tree's byte origin. */
  gate?: (family: Object3D, origin: ByteOrigin, opts?: ParametricRunOptions) => ParametricGateVerdict | Promise<ParametricGateVerdict>;
  run?: ParametricRunOptions;
  origin?: ByteOrigin;
  isCurrent: () => boolean;
  /** ModelCache counters (generator runs, cache hits, variant bakes). */
  stats: { generatorRuns: number; cacheHits: number; variantBakes: number };
  /** The error thrown when the cache epoch moved while the generator ran. */
  abort: () => Error;
  /** Bakes the generated tree under `<bakedKey>#param:<variantHash>`. */
  bake: (variantHash: string) => Promise<BakedAsset>;
}

/**
 * Generate, then bake one parametric variant (plan-2362). A generation failure disposes the
 * tree and is marked `parametricGenerationFailure` (the caller falls back to the BASE bake);
 * a bake failure disposes the tree's executor resources and propagates as a load error.
 * The baked asset retires the remaining executor resources with itself.
 */
export async function bakeParametricVariant(job: VariantBakeJob): Promise<BakedAsset> {
  const { prepared, tree } = job;
  try {
    // No host gate: a `Sandbox` family keeps running as before, `Three` code never runs (plan-2429).
    const canRunGenerator = async (family: Object3D): Promise<ParametricGateVerdict> => {
      if (!job.isCurrent()) return false;
      const verdict = await (job.gate?.(family, job.origin ?? UNKNOWN_BYTE_ORIGIN, job.run)
        ?? (storedParametricRuntime(family) === 'Three'
          ? nativeRunConsent(undefined, family.userData.realvirtual?.ParametricComponent?.Code ?? '') : true));
      return job.isCurrent() ? verdict : false;
    };
    const s = await applyParametricVariant(prepared, { canRunGenerator, signal: job.run?.signal });
    job.stats.generatorRuns += s.generatorRuns; job.stats.cacheHits += s.cacheHits;
    if (!job.isCurrent()) throw job.abort();
  } catch (e) {
    disposeParametricTree(tree);
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { parametricGenerationFailure: true });
  }
  const resources = parametricResourcesOf(tree);
  let asset: BakedAsset;
  try { asset = await job.bake(await generatedVariantHash(prepared)); job.stats.variantBakes++; }
  catch (e) { disposeParametricTree(tree, resources); throw e; }
  const disposeAsset = asset.dispose.bind(asset);
  asset.dispose = () => { disposeAsset(); for (const lease of resources) lease.dispose(); };
  return asset;
}

/** Activates the ParametricComponent features (the blueprint executor among them); a failure is `blueprint-unavailable`. */
export async function activateParametricFeatures(ensure: ((types: Iterable<string>) => Promise<void>) | undefined, failed: (f: boolean) => void): Promise<void> {
  try { await ensure?.([PARAMETRIC_COMPONENT_TYPE]); failed(false); }
  catch (e) { failed(true); throw Object.assign(new Error(`Parametric feature activation failed: ${e instanceof Error ? e.message : String(e)}`), { code: 'blueprint-unavailable' }); }
}

/**
 * ModelCache's catch (plan-2362 R2-2): a bake error stays a load error (bake-picking 3) and is
 * rethrown; a generation failure is reported, and the caller shows the BASE bake, unaliased
 * so a later retry (consent, feature) generates again.
 */
export function parametricFallback(e: unknown, bakeStarted: boolean, target: string): void {
  if (bakeStarted && !(e as { parametricGenerationFailure?: boolean } | null)?.parametricGenerationFailure) throw e;
  reportParametricGenerationProblem(target, e);
}
