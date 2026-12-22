// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { lastPathSegment } from './rv-constants';

/** Legacy name fallback: one matching registered target in the existing scope.
 * A refusal is distinct from a miss so callers cannot retry it as an untyped hit.
 * `match` supplies the registry/type filter; the scope root participates as before.
 */
export function findUniqueScopeName<T>(
  refPath: string,
  scope: Object3D,
  match: (node: Object3D) => T | null,
  onAmbiguous?: () => void,
): T | null {
  const name = lastPathSegment(refPath);
  if (!name) return null;
  let found: T | null = null;
  let ambiguous = false;
  scope.traverse((node: Object3D) => {
    if (ambiguous || node.name !== name) return;
    const candidate = match(node);
    if (candidate === null) return;
    if (found !== null) { ambiguous = true; found = null; }
    else found = candidate;
  });
  if (ambiguous) onAmbiguous?.();
  return found;
}
