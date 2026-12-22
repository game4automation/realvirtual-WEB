// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-integrate-overrides.ts — fold the `AssetOverrides` of a placement into the
 * component values of its integrated content (plan-2492 F4, node-identity rule 9).
 *
 * Runs AFTER the part's own references followed the new ids: an override's reference
 * values are addresses read from the DOCUMENT that stores the override (clarification
 * 2026-11-15, plan-2410), so they are NOT part-relative and must not meet the part-internal
 * rewrite. They are rewritten here, with the forward map of the integration, only where
 * they point INTO the placement; every other address stays exactly as written and is never
 * qualified.
 *
 * The one precedence point stays `applyResolvedOverrideSets` (outer wins, strength of the
 * document); the resolution is `resolveAssetOverrides` over `makeSubtreeResolvers`, the
 * same code composition and placements use, run on the integrated subtree under the
 * placement node with the keys translated to the new ids. An override aimed past the
 * content into an inner reference (`<b>#id`) lands on that now direct reference node as
 * `AssetOverrides.byAddress['#id']` and merges with its own entry (outer wins).
 */
import type { Object3D } from 'three';
import {
  RV_OVERRIDE_BASE_KEY, applyResolvedOverrideSets, getAssetOverrides, makeSubtreeResolvers, mergeComponentPatches,
  resolveAssetOverrides, setAssetOverrides,
  type AssetOverrides, type ComponentPatch, type OrphanedOverride, type OverrideHit,
} from './rv-asset-reference';
import { getNodeId } from './rv-node-id';
import { visitReferences } from './rv-node-path-rewrite.mjs';
import type { ForwardMap } from './rv-reference-integrate-map';

export interface FoldResult {
  /** Overrides that found no target — reported, never dropped (the archive keeps them as written). */
  orphaned: OrphanedOverride[];
  /** Reference values that point into the placement but name nothing the part holds (kept as written). */
  unresolvedReferences: string[];
  /** Nodes whose values changed. */
  applied: number;
}

/** A copy of `patch` whose address values into the placement follow the forward map. */
function rewriteValues(patch: ComponentPatch, fwd: ForwardMap, unresolved: string[]): ComponentPatch {
  const copy = JSON.parse(JSON.stringify(patch)) as ComponentPatch;
  visitReferences(copy as Record<string, unknown>, (ref) => {
    if (ref.form !== 'address' || typeof ref.address !== 'string') return;
    const mapped = fwd.map(ref.address);
    if (mapped.unresolved) {
      // Outside the placement is the normal case (the document's own nodes); anything else
      // points into it but names nothing: kept verbatim, shown to the caller.
      if (mapped.unresolved !== 'outside-placement') unresolved.push(ref.address);
      return;
    }
    if (mapped.address !== ref.address) ref.set({ ...(ref.value as Record<string, unknown>), address: mapped.address });
  });
  return copy;
}

/** AssetReference is itself a document-reference VALUE. Supplying assetId replaces
 * that value, including its scope; it must not inherit the part's qualifiers or
 * locators. A partial property override (e.g. enabled) keeps the original identity. */
function mergeValues(base: ComponentPatch | undefined, over: ComponentPatch): ComponentPatch {
  const merged = mergeComponentPatches(base, over);
  if (over.AssetReference && Object.hasOwn(over.AssetReference, 'assetId')) {
    const reference = mergeComponentPatches(undefined, { AssetReference: over.AssetReference }).AssetReference;
    if (reference) merged.AssetReference = reference;
  }
  return merged;
}

/** Express replacement through the shared precedence/apply path's null deletions.
 * Only the private application patch gains these deletions; the archived document
 * override and any forwarded reference value remain exactly as written. */
function replacementHit(hit: OverrideHit): OverrideHit {
  const reference = hit.patch.AssetReference;
  const previous = hit.target.userData.realvirtual?.AssetReference;
  if (!reference || !Object.hasOwn(reference, 'assetId') || !previous || typeof previous !== 'object') return hit;
  const removed = Object.fromEntries(Object.keys(previous).filter(key => !Object.hasOwn(reference, key)).map(key => [key, null]));
  return { ...hit, patch: { ...hit.patch, AssetReference: { ...removed, ...reference } } };
}

export function foldOverrides(
  placement: Object3D,
  placementId: string,
  assetId: string,
  overrides: AssetOverrides | null,
  fwd: ForwardMap,
): FoldResult {
  const out: FoldResult = { orphaned: [], unresolvedReferences: [], applied: 0 };
  if (!overrides) return out;

  const orphan = (key: string, patch: ComponentPatch): void => {
    out.orphaned.push({ addressing: 'address', key, occurrence: placementId, assetId, componentTypes: Object.keys(patch) });
  };

  // Keys: content-relative (`#x`, `<b>#x`) -> the new ids. Two keys that land on one node merge.
  const translated: Record<string, ComponentPatch> = {};
  const original = new Map<string, string>();
  for (const [key, patch] of Object.entries(overrides.byAddress ?? {})) {
    const mapped = fwd.contentRelative(key);
    if (mapped.unresolved) { orphan(key, patch); continue; }
    const values = rewriteValues(patch, fwd, out.unresolvedReferences);
    translated[mapped.address] = mergeValues(translated[mapped.address], values);
    if (!original.has(mapped.address)) original.set(mapped.address, key);
  }
  const legacy: Record<string, ComponentPatch> = {};
  for (const [path, patch] of Object.entries(overrides.legacyByPath ?? {})) {
    legacy[path] = rewriteValues(patch, fwd, out.unresolvedReferences);
  }

  const resolved = resolveAssetOverrides(
    { byAddress: translated, ...(Object.keys(legacy).length > 0 ? { legacyByPath: legacy } : {}) },
    makeSubtreeResolvers(placement, getNodeId),
    { occurrence: placementId, assetId },
  );
  for (const o of resolved.orphaned) out.orphaned.push({ ...o, key: original.get(o.key) ?? o.key });

  // Overrides aimed into an inner reference: onto that node, `<b'>#id` -> `#id`, merged (outer wins).
  const byId = new Map<string, Object3D>();
  placement.traverse((n) => { const id = getNodeId(n); if (id) byId.set(id, n); });
  const inner = new Map<Object3D, AssetOverrides>();
  for (const nested of resolved.nested) {
    const target = nested.segments.length > 0 ? byId.get(nested.segments[0]!) : undefined;
    if (!target) { orphan(original.get(nested.key) ?? nested.key, nested.patch); continue; }
    const into = inner.get(target) ?? getAssetOverrides(target) ?? { byAddress: {} };
    inner.set(target, into);
    if (nested.address !== undefined) {
      const key = `${nested.segments.slice(1).join('/')}${nested.address}`;
      into.byAddress[key] = mergeValues(into.byAddress[key], nested.patch);
    } else if (nested.path !== undefined && nested.segments.length === 1) {
      const legacyInto = (into.legacyByPath ??= {});
      legacyInto[nested.path] = mergeValues(legacyInto[nested.path], nested.patch);
    } else {
      orphan(original.get(nested.key) ?? nested.key, nested.patch);
    }
  }
  for (const [node, merged] of inner) setAssetOverrides(node, merged);

  const hits: OverrideHit[] = resolved.hits.map(replacementHit);
  out.applied = (applyResolvedOverrideSets([{ hits, depth: 0 }])[0] ?? 0);
  // The asset's own value under an override is a runtime stamp for a Revert of PLACED content;
  // this content is owned now.
  placement.traverse((n) => { delete (n.userData as Record<string, unknown>)[RV_OVERRIDE_BASE_KEY]; });
  return out;
}
