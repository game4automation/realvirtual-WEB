// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Synchronous reference/socket discovery on the placement materialization path. */
import type { Object3D } from 'three';
import { RV_BAKE_CHUNK_KEY, type InstanceOverrideLayer, type PlacementInstance } from './rv-bake-registry';
import type { BakedAsset } from './rv-bake-chunk';
import {
  MAX_REFERENCE_DEPTH, applyOverrideLayers, clearOverrideBases, getAssetOverrides, getAssetReference, getPlacementMeta,
  isUnresolvedReferenceNode, overrideAddressOf, overrideStrengthAt, readAssetOverridesRecord,
  type ComponentPatch, type OverrideLayer,
} from './rv-asset-reference';
import { getCapabilities } from './rv-component-registry';
import type { RoutedOverride } from './rv-placement-enabled';
import { childOccurrence } from './rv-node-id';
import { referenceEnabled, markPlacementEnabled } from './rv-placement-enabled';
import { identityIdOf } from './rv-decode-identity';
import { parametricRequestsOf } from './rv-parametric-component';
import { resolveReferenceUrl, weakestSignatureState } from './rv-glb-compose';
import { isStrictDocumentRef } from '../library/library-origin';
import type { NestedRefusalReason, DeferredPlacementEntry, NestedReferenceRefusal, NestedScanContext, NestedScanParent, PlacementRef } from './rv-placement-instancer';

/** The qualifier fields of an `AssetReference` as {@link PlacementRef} fields (none when absent). */
export function qualifierFieldsOf(reference: { providerId?: string; sourceId?: string } | null): Pick<PlacementRef, 'providerId' | 'sourceId'> {
  if (!reference?.providerId && !reference?.sourceId) return {};
  return {
    ...(reference.providerId ? { providerId: reference.providerId } : {}),
    ...(reference.sourceId ? { sourceId: reference.sourceId } : {}),
  };
}

/** plan-650 Phase 5b: most parametric levels in one placement tree (the family itself = 1). */
export const MAX_PARAMETRIC_DEPTH = 4;
/** Is `node` a parametric child reference (its overrides carry family values)? */
export function isParametricReferenceNode(node: Object3D): boolean {
  return parametricRequestsOf(getAssetOverrides(node)).length > 0;
}

/**
 * The reference nodes INSIDE an instance (walk form): below the instance root,
 * never descending into a reference node found, chunk meshes skipped.
 */
export function walkReferenceNodes(root: Object3D): Object3D[] {
  const out: Object3D[] = [];
  const walk = (node: Object3D): void => {
    if (node.userData?.[RV_BAKE_CHUNK_KEY] === true) return;
    if (isUnresolvedReferenceNode(node)) { out.push(node); return; }
    for (const child of node.children) walk(child);
  };
  for (const child of root.children) walk(child);
  return out;
}

export const RV_ASSET_SOCKET_KEY = 'AssetSocket';

/** Declared sockets can acquire a reference from an instance override after bake. */
export function walkSocketNodes(root: Object3D): Object3D[] {
  const sockets: Object3D[] = [];
  const visit = (node: Object3D): void => {
    if (node.userData?.[RV_BAKE_CHUNK_KEY] === true) return;
    const socket = node.userData?.realvirtual?.[RV_ASSET_SOCKET_KEY];
    if (socket !== null && typeof socket === 'object') sockets.push(node);
    // Nested asset content is scanned when its own instance is materialised.
    if (isUnresolvedReferenceNode(node)) return;
    for (const child of node.children) visit(child);
  };
  for (const child of root.children) visit(child);
  return sockets;
}

/** F14: the template's reference nodes per asset — mapped per instance through `nodeOf`. */
const templateRefs = new WeakMap<BakedAsset, readonly Object3D[]>();

/** F14: the template's reference and socket nodes of `baked`, memoised per asset. */
export function templateReferenceNodesOf(baked: BakedAsset): readonly Object3D[] {
  let refs = templateRefs.get(baked);
  if (!refs) {
    refs = [...new Set([...walkReferenceNodes(baked.template), ...walkSocketNodes(baked.template)])];
    templateRefs.set(baked, refs);
  }
  return refs;
}

/** Own layer tag; routed layers are tagged `<source occurrence>\0<key>` (one entry per source and key). */
const OWN_TAG = '\u0000own\u0000';

/**
 * plan-2580 (R2-1, R2-2): a root that receives a nested instance — a declared socket
 * or a reference node — gets the asset root's carried components
 * (`carriesToPlacementRoot`, `carryRootComponents`) when that instance is built, and a
 * component the root already holds is NOT carried. An outer override entry aimed at
 * such a root is therefore applied in two phases:
 *
 *  - before the scan, as before: everything the scan and the bake read
 *    (`AssetReference` incl. `enabled`, `AssetSocket`, parametric values) and every
 *    component the instance does not carry;
 *  - after the carry of the instance that root receives: only the carried components
 *    (`RobotIK`, …) — the order the live edit path has.
 *
 * Nothing is stored differently and the carry rule stays per component: overrides live
 * in the override layer of the outermost placement only (node-identity 9), applied
 * through the one precedence point (`applyOverrideLayers`, outer wins). Because the
 * carried value is in place first, the recorded override base is the asset's value.
 */
export class AfterCarryOverrides {
  /** Waiting carried parts per receiving root, by layer tag. */
  private readonly _byRoot = new Map<Object3D, Map<string, OverrideLayer>>();

  /** `liveOn(root)`: a nested instance stands on `root` (its carry has happened). */
  constructor(private readonly _liveOn: (root: Object3D) => boolean) {}

  /**
   * The override layers of `instance` (own record first when `layers` holds one more
   * than `routed`): carried parts aimed at its receiving roots are taken out of
   * `layers` (in place) and kept for those roots; live roots get them at once.
   */
  take(instance: PlacementInstance, layers: InstanceOverrideLayer[], occurrence: string, routed: readonly RoutedOverride[]): void {
    const roots = receivingRootsOf(instance);
    for (const node of roots.values()) this._byRoot.delete(node);
    if (roots.size === 0) return;
    const offset = layers.length - routed.length;
    layers.forEach((layer, i) => {
      const from = i < offset ? null : routed[i - offset]!;
      layers[i] = this._keep(roots, layer, from ? `${from.sourceOcc}\u0000${from.source.key}` : `${OWN_TAG}${occurrence}`);
    });
    for (const node of roots.values()) this.apply(node, false);
  }

  /** One routed layer arriving at a live instance: replaces what the same source kept. */
  deliver(instance: PlacementInstance, layer: InstanceOverrideLayer, entry: RoutedOverride): InstanceOverrideLayer {
    const roots = receivingRootsOf(instance);
    if (roots.size === 0) return layer;
    const tag = `${entry.sourceOcc}\u0000${entry.source.key}`;
    for (const node of roots.values()) this._byRoot.get(node)?.delete(tag);
    const early = this._keep(roots, layer, tag);
    for (const node of roots.values()) this.apply(node, false);
    return early;
  }

  /**
   * Apply what waits for `root` once its instance stands. `fresh` = the instance was
   * just built: the carried value is the asset's, so earlier bases are forgotten and
   * recorded anew (R2-3 — a Revert restores the asset that is there now).
   */
  apply(root: Object3D, fresh: boolean): void {
    const kept = this._byRoot.get(root);
    if (!kept || kept.size === 0 || !this._liveOn(root)) return;
    const layers = [...kept.values()];
    if (fresh) {
      for (const { patch } of layers) for (const [type, fields] of Object.entries(patch)) clearOverrideBases(root, type, Object.keys(fields));
    }
    applyOverrideLayers(root, layers);
  }

  /** The placement at `sourceOcc` routes afresh: forget what it routed. */
  drop(sourceOcc: string): void {
    const prefix = `${sourceOcc}\u0000`;
    for (const kept of this._byRoot.values()) for (const tag of [...kept.keys()]) if (tag.startsWith(prefix)) kept.delete(tag);
  }

  /** Released instances take the roots inside them along (a re-materialisation takes again). */
  forget(released: ReadonlySet<Object3D>): void {
    for (const node of [...this._byRoot.keys()]) {
      for (let cur = node.parent; cur; cur = cur.parent) if (released.has(cur)) { this._byRoot.delete(node); break; }
    }
  }

  clear(): void { this._byRoot.clear(); }

  /** Split one layer: the carried parts of entries aimed at `roots` are kept under `tag`. */
  private _keep(roots: ReadonlyMap<string, Object3D>, layer: InstanceOverrideLayer, tag: string): InstanceOverrideLayer {
    const overrides = readAssetOverridesRecord(layer.overrides);
    if (!overrides) return layer;
    let byAddress: Record<string, ComponentPatch> | null = null;
    for (const [address, patch] of Object.entries(overrides.byAddress)) {
      const node = roots.get(address);
      if (!node) continue;
      const early: ComponentPatch = {}, carried: ComponentPatch = {};
      for (const [type, fields] of Object.entries(patch)) {
        (getCapabilities(type).carriesToPlacementRoot ? carried : early)[type] = fields;
      }
      if (Object.keys(carried).length === 0) continue;
      // The entry stays (possibly empty): resolution, orphan ids and addressing are unchanged.
      (byAddress ??= { ...overrides.byAddress })[address] = early;
      let kept = this._byRoot.get(node);
      if (!kept) this._byRoot.set(node, kept = new Map());
      kept.set(tag, { strength: overrideStrengthAt(layer.depth), depth: layer.depth, patch: carried, context: layer.context });
    }
    return byAddress ? { ...layer, overrides: { ...overrides, byAddress } } : layer;
  }
}

/** Ids that name more than one node of a template — never a target (node-identity 4), memoised per asset. */
const ambiguousIds = new WeakMap<BakedAsset, ReadonlySet<string>>();
function ambiguousIdsOf(baked: BakedAsset): ReadonlySet<string> {
  let out = ambiguousIds.get(baked);
  if (!out) {
    const seen = new Set<string>(), twice = new Set<string>();
    baked.template.traverse((node) => {
      const id = identityIdOf(node);
      if (id) (seen.has(id) ? twice : seen).add(id);
    });
    ambiguousIds.set(baked, out = twice);
  }
  return out;
}

/**
 * The roots of `instance` that receive a nested instance (a socket or a reference
 * node, R2-2), by their local address (`#<id>`) — the address the instance's resolver
 * gives them. An ambiguous id stays with the resolver, which reports it.
 */
function receivingRootsOf(instance: PlacementInstance): Map<string, Object3D> {
  const roots = new Map<string, Object3D>();
  const refs = templateReferenceNodesOf(instance.baked);
  if (refs.length === 0) return roots;
  const ambiguous = ambiguousIdsOf(instance.baked);
  for (const template of refs) {
    const node = instance.nodeOf.get(template);
    const id = identityIdOf(template);
    if (node && id && node !== instance.root && !ambiguous.has(id)) roots.set(overrideAddressOf(id), node);
  }
  return roots;
}

/**
 * plan-757 Phase 2 (F8 — "a reference is a placement, always"): the reference
 * nodes INSIDE a freshly materialised instance, as deferred entries.
 *
 * The recipe leaves every reference node in the template as an EMPTY survivor
 * (`AssetReference` claims its node; `PlacementMeta` is the placement marker),
 * and `instantiate()` clones the whole template — so every instance carries
 * its nested reference nodes, extras included, and the ONLY thing missing is
 * to queue them. One entry per reference plus the refusals:
 *
 *  - `cycle` — the referenced asset is already on the chain (A → A, A → B → A,
 *    the document itself); keys are ONE derivation, `sourceOf(ref).key`, so
 *    the same file under two catalog ids is one asset (F13);
 *  - `depth` — deeper than {@link MAX_REFERENCE_DEPTH}, the same bound `compose()` has.
 *
 * Ids are occurrence chains (`<parent id>/<reference NodeId>`), because ten
 * instances of one asset carry ten clones of the SAME reference NodeId and the
 * instancer keys its queue by id. A relative `path` is resolved against the
 * PARENT ASSET's url exactly as `compose()` resolves it (F18/F3). The chain
 * state is the weakest verdict down to and including the parent asset (F7).
 */
export function collectNestedReferences(
  parent: NestedScanParent,
  ctx: NestedScanContext,
): { entries: DeferredPlacementEntry[]; refused: NestedReferenceRefusal[] } {
  const entries: DeferredPlacementEntry[] = [];
  const refused: NestedReferenceRefusal[] = [];
  const chain: readonly string[] = [...(parent.chain ?? []), ctx.parentKey];
  const depth = (parent.depth ?? 0) + 1;
  // The parent asset joins the chain: its own verdict, weakened by whatever is
  // above it. A parent WITHOUT a chain (a document-level placement) starts one.
  const chainState = parent.chainState === undefined
    ? ctx.parentState
    : weakestSignatureState(parent.chainState, ctx.parentState);
  const parentEnabled = referenceEnabled(parent.node);
  for (const node of ctx.nodes ?? walkReferenceNodes(parent.node)) {
    const reference = getAssetReference(node);
    if (!reference || reference.embedded === true) continue;
    // plan-769 F12: the occurrence segment is the reference node's IDENTITY — its
    // authored NodeId or its decode seed (every decoded node has one). The
    // positional `@ordinal` fallback is gone: an id-less reference node names no
    // occurrence anybody could address again, so it stays empty, visibly.
    const segment = identityIdOf(node);
    if (!segment) {
      console.warn(`[placement] nested reference "${node.name}" carries no identity (no NodeId, no decode seed) — left empty`);
      continue;
    }
    // plan-778 F4: a qualified nested reference ignores any stored path.
    const catalogId = reference.assetId || getPlacementMeta(node)?.catalogId || '';
    // plan-780: kept as written; the parent's scope travels with it, the ONE resolver decides.
    const scope = ctx.scope ?? null;
    const asWritten: PlacementRef = { catalogId, glbUrl: '', ...qualifierFieldsOf(reference) };
    const strict = isStrictDocumentRef(asWritten, scope);
    const glbUrl = !strict && reference.path ? resolveReferenceUrl(ctx.parentUrl, reference.path) : '';
    const ref: PlacementRef = { ...asWritten, glbUrl };
    // plan-650 Phase 5b: a reference whose overrides carry family values is a
    // parametric level - its own cycle code and the tighter depth bound.
    const isParam = isParametricReferenceNode(node);
    const paramDepth = (parent.paramDepth ?? 0) + (isParam ? 1 : 0);
    const entry: DeferredPlacementEntry = {
      node, ref, id: `${parent.id}/${segment}`, label: node.name,
      occurrence: childOccurrence(parent.occurrence, segment), chain, depth, chainState,
      pivot: getPlacementMeta(node) !== null, nestedOf: parent.id, paramDepth,
      paramRoot: parent.paramRoot ?? parent.id, scope,
    };
    const enabled = ctx.enabledOf ? ctx.enabledOf(entry)
      : reference.enabled !== false && parentEnabled;
    markPlacementEnabled(node, enabled);
    if (!enabled) continue;
    const key = ctx.keyOf(ref);
    const base = { node, label: node.name, ref, assetKey: key, chain, depth };
    const reason = nestedRefusal(entry, key, MAX_PARAMETRIC_DEPTH, isParam);
    if (reason) refused.push({ reason, ...base });
    else {
      entries.push(entry);
    }
  }
  return { entries, refused };
}

/** Discovery and re-enabling a previously skipped occurrence share the same guards. */
export function nestedRefusal(entry: DeferredPlacementEntry, key: string, maxParamDepth: number, parametric: boolean): NestedRefusalReason | null {
  if (entry.chain?.includes(key)) return parametric ? 'parametric-cycle' : 'cycle';
  if ((entry.depth ?? 0) > MAX_REFERENCE_DEPTH) return 'depth';
  if (parametric && (entry.paramDepth ?? 0) > maxParamDepth) return 'parametric-depth';
  return null;
}

