// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-parametric-family — one family node → one variant (plan-650 Phase 4).
 *
 * The pipeline every entry point shares (asset editor, MCP, the cache-miss
 * rebuild of a draft replay):
 *
 *   family node (`ParametricComponent`) → parse → normalize values
 *     → base parts under `PartsRoot` → `InputHash`
 *     → `runGenerator` (QuickJS, pure function) → `assemble` (duplicate / stretch / bend / place)
 *     → a detached `_Generated` subtree.
 *
 * Nothing here mutates the document or the scene. The editor op layer
 * (`rv-parametric-regenerate.ts`) turns the subtree into ONE undo step; the
 * runtime placement path (Phase 5) will use the same {@link buildVariant}.
 *
 * Also home of the standstill guard {@link canRegenerate} (§2.6a): the
 * generator never runs while the simulation runs.
 *
 * Loaded by dynamic import only (it pulls three.js geometry code and, on first
 * run, QuickJS) — never from the entry bundle.
 */

import type { Object3D, BufferGeometry, Material } from 'three';
import { BLUEPRINT_RESOURCE_MARKER, BLUEPRINT_LABEL_MARKER, BLUEPRINT_SHAPE_MARKER, blueprintHashResources, usesShapeOptions } from './rv-parametric-blueprint';
import { ownParametricResources } from './rv-parametric-resources';
import {
  DEFAULT_GENERATED_ROOT,
  DEFAULT_PARTS_ROOT,
  PARAMETRIC_API_VERSION,
  PARAMETRIC_COMPONENT_TYPE,
  normalizeValues,
  parseParametricComponent,
  type ParametricComponentExtras,
  type ParamValue,
} from './rv-parametric-component';
import { runGenerator, type BuildPlan, type GeneratorLimits, type GeneratorStats } from './rv-parametric-generator';
import { nativeRunConsent, requireNativeGrant } from './rv-native-run-consent';
import { nativeConsentKey } from './rv-native-consent-key';
import type { NativeConsentRequest } from '../project/rv-native-grants';
import type { NativeConsentToken, NativeRuleResult } from './rv-parametric-native';
import { assemble, collectParts, partHashEntries, type AssemblyStats, type ParametricPart } from './rv-parametric-assembly';
import { computeCodeHash, computeInputHash, computePartsHash } from './rv-parametric-hash';
import { identityIdOf } from './rv-decode-identity';
import { resolveBlueprintMaterials, type BlueprintMaterials } from './rv-blueprint-materials';
import { publishNativeMaterialProblems, reportParametricMaterialUndeclared } from './rv-parametric-problems';
import { getNativeRuleRunner, nativeConsentCovers, nativeHashResources, nativeLimits, NATIVE_UNAVAILABLE_CODE, NATIVE_UNAVAILABLE_MESSAGE } from './rv-parametric-native';

// ─── Lookup ──────────────────────────────────────────────────────────────

/** A family node with its validated extras. */
export interface ParametricFamily {
  node: Object3D;
  extras: ParametricComponentExtras;
  partsRootName: string;
  generatedRootName: string;
}

/** The raw `ParametricComponent` extras of a node, or undefined. */
export function rawParametricExtras(node: Object3D): unknown {
  const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
  return rv?.[PARAMETRIC_COMPONENT_TYPE];
}

/** Parse the family on `node`; throws an Error listing every validation problem. */
export function readFamily(node: Object3D): ParametricFamily {
  const raw = rawParametricExtras(node);
  if (raw === undefined) throw new Error(`"${node.name}" carries no ${PARAMETRIC_COMPONENT_TYPE}`);
  const parsed = parseParametricComponent(raw);
  if (!parsed.ok) throw new Error(`${PARAMETRIC_COMPONENT_TYPE} on "${node.name}" is invalid: ${parsed.errors.join('; ')}`);
  return {
    node,
    extras: parsed.value,
    partsRootName: parsed.value.PartsRoot ?? DEFAULT_PARTS_ROOT,
    generatedRootName: parsed.value.GeneratedRoot ?? DEFAULT_GENERATED_ROOT,
  };
}

/** The direct child named `name`, or null. */
export function childNamed(node: Object3D, name: string): Object3D | null {
  return node.children.find((c) => c.name === name) ?? null;
}

/**
 * The family whose GENERATED subtree contains `node` (the node itself or an
 * ancestor below the family), or null. Used by the manual-attach guard (F10).
 */
export function familyOwningGenerated(node: Object3D): ParametricFamily | null {
  let child: Object3D = node;
  let parent = node.parent;
  while (parent) {
    if (rawParametricExtras(parent) !== undefined) {
      try {
        const fam = readFamily(parent);
        if (child.name === fam.generatedRootName) return fam;
      } catch { /* an invalid family owns nothing */ }
    }
    child = parent;
    parent = parent.parent;
  }
  return null;
}

// ─── Hash ────────────────────────────────────────────────────────────────

export interface FamilyInputs {
  family: ParametricFamily;
  partsRoot: Object3D | null;
  parts: ParametricPart[];
  values: Record<string, ParamValue>;
  codeHash: string;
  inputHash: string;
  usesBlueprint?: boolean;
  usesLabels?: boolean;
}

/** Throws unless `Materials` is at most 256 `{Name, ContentHash}` non-empty string pairs with unique names (plan-2362 R2-3). */
export function checkParametricMaterials(mats: unknown): void {
  const ok = mats === undefined || (Array.isArray(mats) && mats.length <= 256
    && mats.every((m) => m !== null && typeof m === 'object' && !Array.isArray(m)
      && Object.keys(m).every((k) => k === 'Name' || k === 'ContentHash')
      && typeof m.Name === 'string' && m.Name && typeof m.ContentHash === 'string' && m.ContentHash)
    && new Set(mats.map((m) => m.Name)).size === mats.length);
  if (!ok) throw new Error('Materials must be at most 256 {Name, ContentHash} string pairs with unique names');
}
/** Normalized values + optional base parts + `InputHash` (§2.3). */
export async function resolveFamilyInputs(
  node: Object3D,
  values?: Readonly<Record<string, unknown>>,
  planUsesBlueprint?: boolean,
  planUsesLabels?: boolean,
  materialBindings?: ParametricComponentExtras['Materials'],
): Promise<FamilyInputs> {
  const family = readFamily(node);
  // Materials is read here, not by the boot-path parser (plan-2362 R2-3).
  const rawMaterials = (node.userData?.realvirtual?.[PARAMETRIC_COMPONENT_TYPE] as { Materials?: unknown } | undefined)?.Materials;
  checkParametricMaterials(rawMaterials);
  family.extras.Materials = materialBindings ?? rawMaterials as ParametricComponentExtras['Materials'];
  const partsRoot = childNamed(node, family.partsRootName);
  const normalized = normalizeValues(family.extras.Params, values ?? family.extras.Values);
  const parts = partsRoot ? collectParts(partsRoot) : [];
  const partsHash = await computePartsHash(await partHashEntries(parts));
  // The stored CodeHash is display data; the key hashes the code that actually runs.
  const codeHash = await computeCodeHash(family.extras.Code);
  // A result remembers blueprint use even when JS constructed the API key
  // dynamically. Tying that metadata to CodeHash prevents stale classification.
  // plan-2429: a `Three` family never runs a blueprint; its own resources enter the hash.
  const native = family.extras.Runtime === 'Three';
  const usesBlueprint = !native && (planUsesBlueprint
    ?? (childNamed(node, family.generatedRootName)?.userData[BLUEPRINT_RESOURCE_MARKER] === codeHash));
  const usesLabels = usesBlueprint && (planUsesLabels
    ?? (childNamed(node, family.generatedRootName)?.userData[BLUEPRINT_LABEL_MARKER] === codeHash));
  const inputHash = await computeInputHash({
    ApiVersion: PARAMETRIC_API_VERSION, CodeHash: codeHash, Values: normalized, PartsHash: partsHash,
    Uses: (family.extras.Uses ?? []).map((u) => [u.Family, u.DocHash] as const),
    ...(usesBlueprint ? { Blueprint: blueprintHashResources(family.extras.Materials ?? [], usesLabels) } : {}),
    ...(native ? { Native: nativeHashResources(family.extras.Materials ?? []) } : {}),
    // plan-2216: stamped generated NodeIds depend on the family identity.
    ...(identityIdOf(node) ? { FamilyId: identityIdOf(node) as string } : {}),
  });
  return { family, partsRoot, parts, values: normalized, codeHash, inputHash, usesBlueprint, usesLabels };
}

// ─── Build ───────────────────────────────────────────────────────────────

export type VariantErrorStage = 'input' | 'generator' | 'assembly';

export interface VariantError extends Partial<NativeConsentRequest> {
  stage: VariantErrorStage;
  code: string;
  message: string;
}

export interface VariantOk {
  ok: true;
  inputs: FamilyInputs;
  plan: BuildPlan;
  /** Detached `_Generated`: family-local with a blueprint; otherwise the legacy PartsRoot frame. */
  root: Object3D;
  ownedGeometries: BufferGeometry[];
  ownedMaterials: Material[];
  /** Idempotent: frees only this calculation's allocations, never base parts. */
  dispose(): void;
  generatorStats: GeneratorStats;
  assemblyStats: AssemblyStats;
  messages: { level: 'info' | 'warning'; text: string }[];
  materialProblems?: { code: string; part: string; message: string }[];
  /** Wall time of generator + assembly in ms (display only, never asserted). */
  elapsedMs: number;
}

export type VariantResult = VariantOk | { ok: false; error: VariantError; inputs?: FamilyInputs };

/** Options of {@link buildVariant}. */
export interface BuildVariantOptions {
  /**
   * The token of the run rule for THIS family's `Three` code
   * (`requireParametricGeneratorConsent` or a placement gate). A token minted
   * for other code is refused and every token is used once (plan-2429).
   * With no supplied token, buildNativeVariant asks the same grant decision.
   * Explicit null records a Sandbox-only check; it cannot authorize Three.
   */
  nativeConsent?: NativeConsentToken | null;
  /** Concrete opening of the owning document. Missing means consent-required. */
  documentOpenId?: number;
  /** Immutable effective source that passed the executing entry's gate. */
  checkedCode?: Readonly<{ runtime: string; code: string }>;
}

/**
 * Generate + assemble the variant of the family on `node` for `values`
 * (default: the stored `Values`). Throw-free.
 */
export async function buildVariant(
  node: Object3D,
  values?: Readonly<Record<string, unknown>>,
  limits?: Partial<GeneratorLimits>,
  refreshMaterials = false,
  materialScope = node,
  options: BuildVariantOptions = {},
): Promise<VariantResult> {
  const checked = options.checkedCode;
  const matches = () => !checked || ((rawParametricExtras(node) as { Runtime?: unknown; Code?: unknown } | undefined)?.Runtime ?? 'Sandbox') === checked.runtime
    && (rawParametricExtras(node) as { Code?: unknown } | undefined)?.Code === checked.code;
  const refused = (): VariantResult => ({ ok: false, error: { stage: 'generator', code: 'parametric-generator-refused',
    message: `Component code of "${node.name}" changed after it was checked` } });
  if (!matches()) return refused();
  let inputs: FamilyInputs;
  try {
    inputs = await resolveFamilyInputs(node, values);
  } catch (e) {
    return { ok: false, error: { stage: 'input', code: 'invalid-input', message: e instanceof Error ? e.message : String(e) } };
  }
  if (!matches() || checked && ((inputs.family.extras.Runtime ?? 'Sandbox') !== checked.runtime || inputs.family.extras.Code !== checked.code)) return refused();
  if (inputs.family.extras.Runtime === 'Three') return buildNativeVariant(node, inputs, refreshMaterials, materialScope, options);
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const gen = await runGenerator(inputs.family.extras.Code, inputs.values, inputs.parts.map((p) => p.info), limits);
  if (!gen.ok) return { ok: false, error: { stage: 'generator', code: gen.error.code, message: gen.error.message }, inputs };
  // Only the actual result classifies a new generation. A previous result's
  // marker helps pre-run cache lookup, but cannot classify a different result.
  const usesLabels = !!gen.plan.blueprint?.parts.some(p => p.labels?.length);
  if (!!gen.plan.blueprint !== !!inputs.usesBlueprint || usesLabels !== !!inputs.usesLabels) {
    try { inputs = await resolveFamilyInputs(node, inputs.values, !!gen.plan.blueprint, usesLabels); }
    catch (e) { return { ok: false, error: { stage: 'input', code: 'invalid-input', message: e instanceof Error ? e.message : String(e) }, inputs }; }
  }
  if (!inputs.partsRoot && !gen.plan.blueprint) {
    return { ok: false, error: { stage: 'input', code: 'invalid-input', message: `family "${node.name}" has no "${inputs.family.partsRootName}" child with the base parts and no blueprint` }, inputs };
  }
  let resolved: BlueprintMaterials | undefined;
  const materialProblems: NonNullable<VariantOk['materialProblems']> = [];
  if (gen.plan.blueprint) {
    try {
      resolved = await resolveBlueprintMaterials(node, inputs.family.extras.Materials ?? [], refreshMaterials, materialScope);
      if (resolved) {
        inputs = await resolveFamilyInputs(node, inputs.values, true, usesLabels, resolved.bindings);
        for (const part of gen.plan.blueprint.parts) for (const name of new Set([part.material, part.lamp?.onMaterial])) {
          if (name && resolved.missing.includes(name)) {
            reportParametricMaterialUndeclared(identityIdOf(node) ?? node.name, part.name, name, true);
            materialProblems.push({ code: 'parametric-material-undeclared', part: part.name,
              message: `Material ${name} was not found in the document or material library; the default material was bound. Use refreshMaterials: true on a new draft to retry the library.` });
          }
        }
      }
    } catch (e) {
      resolved?.dispose();
      return { ok: false, error: { stage: 'input', code: 'invalid-input', message: e instanceof Error ? e.message : String(e) }, inputs };
    }
  }
  const asm = assemble(inputs.partsRoot, gen.plan, {
    generatedName: inputs.family.generatedRootName, parts: inputs.parts,
    uses: inputs.family.extras.Uses ?? [],
    materials: inputs.family.extras.Materials ?? [],
    resolvedMaterials: resolved?.materials,
    // plan-769 F12: the family node's identity (authored NodeId or decode seed).
    childIdPrefix: identityIdOf(node) ?? node.name,
    familyId: identityIdOf(node) ?? null,
  });
  if (!asm.ok) {
    resolved?.dispose();
    return { ok: false, error: { stage: 'assembly', code: asm.error.code, message: asm.error.message }, inputs };
  }
  if (gen.plan.blueprint) {
    asm.root.userData[BLUEPRINT_RESOURCE_MARKER] = inputs.codeHash;
    if (gen.plan.blueprint.ops.some(usesShapeOptions)) asm.root.userData[BLUEPRINT_SHAPE_MARKER] = true;
  }
  if (usesLabels) asm.root.userData[BLUEPRINT_LABEL_MARKER] = inputs.codeHash;
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const resources = ownParametricResources(asm.root, asm.ownedGeometries,
    [...(asm.ownedMaterials ?? []), ...(resolved?.materials.values() ?? [])], [...(asm.ownedTextures ?? []), ...(resolved?.textures ?? [])]);
  return {
    ok: true, inputs, plan: gen.plan, root: asm.root,
    ownedGeometries: asm.ownedGeometries, ownedMaterials: asm.ownedMaterials ?? [],
    dispose: () => resources.dispose(),
    generatorStats: gen.stats, assemblyStats: asm.stats, messages: asm.messages, materialProblems,
    elapsedMs: Math.round((t1 - t0) * 10) / 10,
  };
}


// ─── Runtime: Three (plan-2429 Phase 2) ──────────────────────────────────

/**
 * The `Three` branch of {@link buildVariant}: declared materials are resolved
 * before the run (as for a blueprint), the registered runner executes the code
 * with the real three.js, and `assemble()` turns the returned tree into
 * `_Generated` (NodeIds, components, ownership). No runner = unavailable;
 * no run token from the caller = refused, nothing runs.
 */
async function buildNativeVariant(
  node: Object3D, inputs: FamilyInputs, refreshMaterials: boolean, materialScope: Object3D, options: BuildVariantOptions,
): Promise<VariantResult> {
  if (options.nativeConsent === null && options.documentOpenId !== undefined) {
    return { ok: false, error: { stage: 'generator', code: 'parametric-generator-refused',
      message: `Component code of "${node.name}" was not run: no native run check preceded it` }, inputs };
  }
  let token: NativeConsentToken;
  try {
    const key = await nativeConsentKey('Three', inputs.family.extras.Code);
    token = options.nativeConsent ?? await nativeRunConsent(options.documentOpenId, inputs.family.extras.Code);
    requireNativeGrant(options.documentOpenId, key);
    if (token.key !== key) throw new Error('The component code key changed after it was checked');
    if (token.documentOpenId !== options.documentOpenId) throw new Error('The document opening changed');
  } catch (error) {
    return { ok: false, error: { ...error as NativeConsentRequest, stage: 'generator',
      code: (error as { code?: string }).code ?? 'parametric-generator-refused',
      message: error instanceof Error ? error.message : String(error) }, inputs };
  }
  // The token covers one code; a runtime or code change after the check is refused, never run.
  if (!nativeConsentCovers(token, inputs.codeHash)) {
    return { ok: false, error: { stage: 'generator', code: 'parametric-generator-refused',
      message: `Component code of "${node.name}" was not run: it changed after it was checked` }, inputs };
  }
  // Fix round 3 (C1): the code the token covers is captured ONCE, here, and exactly this
  // text runs. Nothing read from the node after an await may change what runs; a
  // re-read that no longer matches (code or runtime swapped meanwhile) is refused.
  const consented = Object.freeze({ code: inputs.family.extras.Code, codeHash: inputs.codeHash });
  const runner = getNativeRuleRunner();
  if (!runner) return { ok: false, error: { stage: 'generator', code: NATIVE_UNAVAILABLE_CODE, message: NATIVE_UNAVAILABLE_MESSAGE }, inputs };
  let resolved: BlueprintMaterials | undefined;
  try {
    resolved = await resolveBlueprintMaterials(node, inputs.family.extras.Materials ?? [], refreshMaterials, materialScope);
    if (resolved) inputs = await resolveFamilyInputs(node, inputs.values, false, false, resolved.bindings);
  } catch (e) {
    resolved?.dispose();
    return { ok: false, error: { stage: 'input', code: 'invalid-input', message: e instanceof Error ? e.message : String(e) }, inputs };
  }
  const live = rawParametricExtras(node) as ParametricComponentExtras | undefined;
  if (inputs.codeHash !== consented.codeHash || inputs.family.extras.Runtime !== 'Three'
      || live?.Code !== consented.code || live?.Runtime !== 'Three') {
    resolved?.dispose();
    return { ok: false, error: { stage: 'generator', code: 'parametric-generator-refused',
      message: `Component code of "${node.name}" was not run: it changed after it was checked` }, inputs };
  }
  // Closing the opening during material resolution must stop this start. No await
  // separates this final decision and the runner invocation below.
  try { requireNativeGrant(options.documentOpenId, token.key); }
  catch (error) {
    resolved?.dispose();
    return { ok: false, error: { ...error as NativeConsentRequest, stage: 'generator', code: 'consent-required',
      message: error instanceof Error ? error.message : String(error) }, inputs };
  }
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let result: NativeRuleResult;
  try {
    result = await runner({ code: consented.code, values: inputs.values, parts: inputs.parts.map(p => p.info),
      materials: resolved?.materials, limits: nativeLimits() });
  } catch (e) {
    result = { ok: false, code: 'parametric-native-failed', message: e instanceof Error ? e.message : String(e) };
  }
  if (!result.ok) {
    resolved?.dispose();
    return { ok: false, error: { stage: 'generator', code: result.code, message: result.message }, inputs };
  }
  const plan: BuildPlan = { instances: [], nodes: [], components: result.components, messages: result.messages, native: result };
  const asm = assemble(inputs.partsRoot, plan, {
    generatedName: inputs.family.generatedRootName, parts: inputs.parts,
    uses: inputs.family.extras.Uses ?? [],
    materials: inputs.family.extras.Materials ?? [],
    childIdPrefix: identityIdOf(node) ?? node.name,
    familyId: identityIdOf(node) ?? null,
  });
  if (!asm.ok) {
    resolved?.dispose();
    return { ok: false, error: { stage: 'assembly', code: asm.error.code, message: asm.error.message }, inputs };
  }
  // Codex MEDIUM 7: the run's material problems reach Problems on EVERY path
  // (regeneration, placement, cold start, draft), replacing the family's previous ones.
  publishNativeMaterialProblems(identityIdOf(materialScope) ?? materialScope.name, result.problems);
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const resources = ownParametricResources(asm.root, asm.ownedGeometries,
    [...(asm.ownedMaterials ?? []), ...(resolved?.materials.values() ?? [])], [...(asm.ownedTextures ?? []), ...(resolved?.textures ?? [])]);
  return {
    ok: true, inputs, plan, root: asm.root,
    ownedGeometries: asm.ownedGeometries, ownedMaterials: asm.ownedMaterials ?? [],
    dispose: () => resources.dispose(),
    generatorStats: { interruptTicks: 0, resultChars: 0, vertices: result.vertices },
    assemblyStats: asm.stats, messages: asm.messages,
    materialProblems: result.problems,
    elapsedMs: Math.round((t1 - t0) * 10) / 10,
  };
}

// ─── Standstill guard (§2.6a) ────────────────────────────────────────────

// Lives in the (entry-loaded) component module since Phase 5 — the placement
// instancer needs it synchronously; re-exported here for the editor path.
export { canRegenerate, type StandstillView } from './rv-parametric-component';
