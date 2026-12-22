// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Read-only target admission for rename/move (plan-2648 P2). */
import type { Object3D } from 'three';
import type { NodeRegistry, StagedReferenceResolution } from '../engine/rv-node-registry';
import type { ResolveOldHit, ResolveOldQuery } from '../engine/rv-node-path-rewrite.mjs';
import { resolveReferencePath } from '../engine/rv-reference-resolver';
import { RV_ORIG_NAME_KEY } from '../engine/rv-authored-keys';

const EXACT_STAGES: ReadonlySet<string> = new Set(['exact', 'alias', 'space']);

/** One snapshot per structural plan; aliases never count as additional nodes. */
export function referenceRewriteResolver(
  registry: NodeRegistry,
  referrers: ReadonlyMap<string, Object3D>,
  authoredPath: (node: Object3D) => string,
): (query: ResolveOldQuery) => ResolveOldHit | null {
  const authoredIndexes = new WeakMap<Object3D, Map<string, Object3D | null>>();
  const provenAuthored = (path: string, referrer: Object3D, hit: StagedReferenceResolution): ResolveOldHit | null => {
    if (hit.stage === 'name-in-scope') return null;
    const scope = registry.enclosingScope(referrer);
    let authoredIndex = authoredIndexes.get(scope.root);
    if (!authoredIndex) {
      authoredIndex = new Map();
      scope.root.traverse(node => {
        if (registry.getPathForNode(node) === null) return;
        const authored = authoredPath(node);
        authoredIndex!.set(authored, authoredIndex!.has(authored) ? null : node);
      });
      authoredIndexes.set(scope.root, authoredIndex);
    }
    const authoredScopeRootPath = authoredPath(scope.root);
    const rootNames = new Set(scope.rootNames);
    const orig = scope.root.userData?.[RV_ORIG_NAME_KEY];
    if (typeof orig === 'string') rootNames.add(orig);
    const proof = resolveReferencePath({ getNode: p => authoredIndex!.get(p) ?? null }, path,
      { ...scope, rootPath: authoredScopeRootPath, rootNames });
    if (proof.node !== hit.node) return null;
    const canonical = registry.getPathForNode(hit.node);
    if (canonical === null) return null;
    return { canonical, stage: hit.stage,
      spelling: proof.step === 'root-stripped' ? 'root-prefixed' : 'relative',
      scopeRootPath: scope.rootPath, authoredCanonical: authoredPath(hit.node), authoredScopeRootPath };
  };
  const admitted = (path: string, referrer: Object3D, hit: StagedReferenceResolution): ResolveOldHit | null => {
    // Prefer a complete authored spelling, even when the loader published an alias.
    const authored = hit.stage === 'exact' ? null : provenAuthored(path, referrer, hit);
    if (authored) return authored;
    if (!EXACT_STAGES.has(hit.stage)) return null;
    const canonical = registry.getPathForNode(hit.node);
    return canonical === null ? null : { canonical, stage: hit.stage, spelling: hit.spelling, scopeRootPath: hit.scopeRootPath };
  };
  return ({ path, componentType, referrerPath }) => {
    const referrer = referrers.get(referrerPath);
    if (!referrer) return null;
    const hit = registry.resolveWithStage({ path }, componentType ?? '', referrer, { skipNameStages: true });
    if (hit) return admitted(path, referrer, hit);
    // Late component types may follow their node, with the same admission check.
    if (!componentType || isEagerRefType(componentType)) return null;
    const asNode = registry.resolveWithStage({ path }, '', referrer, { skipNameStages: true });
    return asNode ? admitted(path, referrer, asNode) : null;
  };
}

function isEagerRefType(componentType: string): boolean {
  const ct = componentType.slice(componentType.lastIndexOf('.') + 1);
  return componentType === 'UnityEngine.Transform'
    || ct.includes('Drive') || ct.includes('Sensor') || ct.includes('Signal') || ct.includes('PLC');
}

/** Spell a move's final hierarchy in authored names, including moved destinations
 * and collision renames. No live names or stamps are changed while planning.
 */
export function authoredRewriteMoves(
  registry: NodeRegistry,
  moves: ReadonlyMap<string, string>,
  authoredPath: (node: Object3D) => string,
): ReadonlyMap<string, string> {
  const finalEntries = [...moves].sort((a, b) => b[1].length - a[1].length);
  const cache = new Map<string, string>([['', '']]);
  const finalAuthored = (path: string): string => {
    const cached = cache.get(path);
    if (cached !== undefined) return cached;
    let old = path;
    for (const [from, to] of finalEntries) {
      if (path === to || path.startsWith(to + '/')) { old = from + path.slice(to.length); break; }
    }
    const node = registry.getNodeExact(old);
    const split = path.lastIndexOf('/');
    const parent = split < 0 ? '' : finalAuthored(path.slice(0, split));
    const leaf = path.slice(split + 1);
    // A changed leaf is an explicit rename, which removes its authored stamp.
    const orig = node?.name === leaf ? node.userData?.[RV_ORIG_NAME_KEY] : undefined;
    const name = typeof orig === 'string' && orig.length > 0 ? orig : leaf;
    const result = parent ? `${parent}/${name}` : name;
    cache.set(path, result);
    return result;
  };
  const out = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const [from, to] of moves) {
    const node = registry.getNodeExact(from);
    if (!node) continue;
    const old = authoredPath(node);
    const next = finalAuthored(to);
    if (out.has(old) && out.get(old) !== next) { out.delete(old); ambiguous.add(old); }
    if (!ambiguous.has(old)) out.set(old, next);
  }
  return out;
}
