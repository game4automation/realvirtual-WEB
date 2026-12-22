// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Mesh, Object3D } from 'three';
import type { RVViewer } from '../../core/rv-viewer';
import { collectDropTargets } from './model-cache';

/** Collect scene meshes and transient transport planes for a planner drop. */
export function collectDropTargetsWithTransport(v: RVViewer | null, selfObj: Object3D): Mesh[] {
  if (!v) return [];
  const targets = collectDropTargets(v.scene, selfObj);
  const surfaces = v.transportManager?.surfaces ?? [];
  if (surfaces.length === 0) return targets;
  const selfNodes = new Set<Object3D>();
  selfObj.traverse((c) => selfNodes.add(c));
  for (const s of surfaces) {
    if (selfNodes.has(s.node)) continue; // don't target the dragged object's own surface
    const plane = s.createDropPlane();
    if (plane) targets.push(plane);
  }
  return targets;
}
