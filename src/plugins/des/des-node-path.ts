// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Node-path resolution of the DES runner and the Problems entry for an unresolved axis
 * drive reference (LOP #349, node-identity rule 4). Moved out of des-runner.ts unchanged.
 */
import type { Object3D } from 'three';
import { reportProblem } from '../../core/hmi/problems-store';

/** Problems code of an unresolved axis tween drive reference; retired on reset/dispose. */
export const AXIS_DRIVE_UNRESOLVED_PROBLEM_CODE = 'des-axis-drive-unresolved';

/** Resolve a node by its hierarchy path under `root` (segments = node names).
 *  Tolerates a leading `root.name` segment. When the strict walk misses, falls
 *  back to a deep search for a UNIQUE node named like the last segment — so a
 *  bare node name ('Src', 'EuropalletLoaded') works for param overrides and
 *  `setField` scripts regardless of hierarchy depth. Ambiguity returns null. */
export function findNodeByPath(root: Object3D, path: string): Object3D | null {
  const exact = findNodeByExactPath(root, path);
  if (exact) return exact;
  const parts = path ? path.split('/').filter(Boolean) : [];
  if (parts.length === 0) return null;
  const leaf = parts[parts.length - 1];
  const hits: Object3D[] = [];
  root.traverse((o) => { if (o.name === leaf) hits.push(o); });
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    console.warn(`[des] node name '${leaf}' is ambiguous (${hits.length}×) — use the full hierarchy path.`);
  }
  return null;
}

/** Strict hierarchy walk under `root` (segments = node names, optional leading `root.name`),
 *  WITHOUT the leaf-name search of {@link findNodeByPath}. For STORED references, which are
 *  never guessed (node-identity rule 4, LOP #349); the leaf search stays for typed input. */
export function findNodeByExactPath(root: Object3D, path: string): Object3D | null {
  if (!path) return null;
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  let cur: Object3D = root;
  const start = parts[0] === root.name ? 1 : 0;
  for (let i = start; i < parts.length; i++) {
    const next: Object3D | undefined = cur.children.find((c) => c.name === parts[i]);
    if (!next) return null;
    cur = next;
  }
  return cur;
}

/** Problems warning for an axis tween whose stored driveRef resolves neither as an address
 *  nor as an exact path; the axis is skipped, the other axes continue. */
export function reportUnresolvedAxisDrive(runnerId: number, driveRef: string): void {
  reportProblem({
    id: `${AXIS_DRIVE_UNRESOLVED_PROBLEM_CODE}:${runnerId}:${driveRef}`,
    severity: 'warning',
    code: AXIS_DRIVE_UNRESOLVED_PROBLEM_CODE,
    title: `DES axis tween: drive '${driveRef}' not found`,
    detail: `Stored reference '${driveRef}' resolves neither as an address nor as an exact path. `
      + 'This axis is skipped; other axes continue. Set the reference again; '
      + 'names are never guessed (node-identity rule 4).',
    nodePath: driveRef,
  });
}
