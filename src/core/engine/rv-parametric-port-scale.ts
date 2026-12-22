// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Matrix4, type Object3D } from 'three';
import { parseSnapName } from '../connect/snap-name-parser';
import { assertRigidPlacementFrame } from './rv-rigid-frame';

export interface ParametricPortFinding {
  code: 'parametric-port-not-leaf' | 'parametric-port-frame-invalid';
  node: string;
  message: string;
}

/** Assembly-local operation: no placement/outer frame, no position, rotation or identity writes. */
export function compensateParametricPorts(root: Object3D): ParametricPortFinding[] {
  const findings: ParametricPortFinding[] = [];
  root.traverse(port => {
    const socket = port.userData.realvirtual?.AssetSocket;
    if (!parseSnapName(port.name) && !(socket && typeof socket === 'object' && !Array.isArray(socket))) return;
    if (port.children.length) {
      findings.push({ code: 'parametric-port-not-leaf', node: port.name,
        message: `Port "${port.name}" has children; its scale was kept.` });
      return;
    }
    const ancestors: Object3D[] = [];
    for (let p = port.parent; p; p = p.parent) { ancestors.unshift(p); if (p === root) break; }
    const frame = new Matrix4();
    let invalid = false;
    for (const p of ancestors) {
      if (p.matrixAutoUpdate) p.updateMatrix();
      frame.multiply(p.matrix);
      const check = assertRigidPlacementFrame(p.matrix);
      if (p.scale.x <= 0 || p.scale.y <= 0 || p.scale.z <= 0 || (!check.ok && check.reason !== 'scaled')) invalid = true;
    }
    const check = assertRigidPlacementFrame(frame);
    if (invalid || (!check.ok && check.reason !== 'scaled')) {
      findings.push({ code: 'parametric-port-frame-invalid', node: port.name,
        message: `Port "${port.name}" has an invalid ancestor frame (scale ${!check.ok ? check.scale.join(', ') : '1, 1, 1'}); its scale was kept.` });
      return;
    }
    const scale = check.ok ? 1 : check.scale[0];
    // In the metre frame, avoid even a floating-point rewrite of native/blueprint ports.
    if (scale !== 1 || port.scale.x !== 1 || port.scale.y !== 1 || port.scale.z !== 1) port.scale.setScalar(1 / scale);
  });
  return findings;
}
