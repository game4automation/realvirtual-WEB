// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Exact authored spelling in the LIVE hierarchy after rename/move (plan-2648).
 * The decode identity describes the original file; a rewritten path describes
 * the current tree. Prove every segment, including loader-renamed ancestors,
 * without adding aliases, changing identity, or accepting suffix/name guesses.
 */
import type { Object3D } from 'three';
import type { ReferenceScope } from './rv-reference-resolver';
import { resolveReferencePath } from './rv-reference-resolver';
import { RV_ORIG_NAME_KEY } from './rv-authored-keys';
import { RV_SYNTHETIC_KEY } from './rv-bake-chunk';

export function authoredReferenceTarget(
  path: string,
  scope: ReferenceScope,
  isRegistered: (node: Object3D) => boolean,
): Object3D | null {
  let ambiguous = false;
  const getNode = (relative: string): Object3D | null => {
    let candidates: Object3D[] = [scope.root];
    for (const segment of relative === '' ? [] : relative.split('/')) {
      const next: Object3D[] = [];
      for (const parent of candidates) for (const child of parent.children) {
        if (child.userData?.[RV_SYNTHETIC_KEY] === true || !isRegistered(child)) continue;
        const orig = child.userData?.[RV_ORIG_NAME_KEY];
        const name = typeof orig === 'string' && orig.length > 0 ? orig : child.name;
        if (name === segment) next.push(child);
      }
      if (next.length === 0) return null;
      candidates = next;
    }
    if (candidates.length > 1) { ambiguous = true; return null; }
    return candidates[0] ?? null;
  };
  // Use the ordinary scope/root-prefix rule, with an exact authored lookup.
  const resolved = resolveReferencePath({ getNode }, path, { ...scope, rootPath: '' });
  // An ambiguous as-written path cannot be retried as a root-prefixed path.
  return ambiguous ? null : resolved.node;
}
