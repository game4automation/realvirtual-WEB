// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Snap selection shared by lazy commands and queries. No plugin implementation edge. */
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { SnapPoint, SnapPointRegistry } from '../engine/rv-snap-point-registry';
import { isAssetSocket } from '../engine/rv-asset-socket';
import { getAssetReference } from '../engine/rv-asset-reference';

/** Free, live snaps of a placed root (the UI's own "open ports" derivation). */
export function freeSnapsOf(ctx: { viewer: Pick<RVViewer, 'getPlugin'> }, root: Object3D): readonly SnapPoint[] {
  const reg = ctx.viewer.getPlugin?.<{ id: string; getRegistry(): SnapPointRegistry }>('snap-point')?.getRegistry();
  if (!reg) return [];
  return reg.getByOwnerRoot(root).filter((s) => s.object3D.parent &&
    (isAssetSocket(s.object3D) ? !getAssetReference(s.object3D) : !s.occupied));
}

/** Resolve a target snap by name, or auto-pick the only free one. */
export function pickSnap(free: readonly SnapPoint[], name?: string | null):
  { snap: SnapPoint } | { error: string; available: string[] } {
  const available = free.map((s) => s.object3D.name);
  if (name) {
    const s = free.find((sp) => sp.object3D.name === name);
    return s ? { snap: s } : { error: `Snap "${name}" not free or not found`, available };
  }
  if (free.length === 1) return { snap: free[0] };
  if (free.length === 0) return { error: 'No free snap points on this component', available };
  return { error: 'Ambiguous — pass targetSnapName (multiple free snaps)', available };
}

