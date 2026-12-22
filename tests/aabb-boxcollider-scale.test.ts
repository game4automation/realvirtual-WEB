// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2279 Phase 5 — the loader's meshless BoxCollider AABB (Sink, collider-only
 * surfaces) follows the node's full world matrix: world extents = |M3x3| · local
 * half size, centre transformed once by M, recomputed when the node moves.
 * Before, a Sink pad on a node scaled to (0.2, 0.1, 0.1) kept a 1 m box.
 */

import { describe, expect, it } from 'vitest';
import { MathUtils, Object3D } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';

function node(pos: [number, number, number], scale: [number, number, number], rotYdeg = 0, parent?: Object3D): Object3D {
  const n = new Object3D();
  n.position.set(...pos);
  n.scale.set(...scale);
  n.rotation.y = MathUtils.degToRad(rotYdeg);
  parent?.add(n);
  n.updateMatrixWorld(true);
  return n;
}

describe('plan-2279 BoxCollider AABB in the collider frame', () => {
  it('scales the half size with the world scale (Sink pad 0.2 / 0.1 / 0.1)', () => {
    const n = node([0, 0, 0], [0.2, 0.1, 0.1]);
    const box = AABB.fromBoxCollider(n, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { worldFrame: true });
    expect(box.halfSize.x).toBeCloseTo(0.1, 6);
    expect(box.halfSize.y).toBeCloseTo(0.05, 6);
    expect(box.halfSize.z).toBeCloseTo(0.05, 6);
  });

  it('size (2,2,6) = half (1,1,3), scale (2,3,4), Y 90 deg -> world half (12,3,2)', () => {
    const n = node([0, 0, 0], [2, 3, 4], 90);
    const box = AABB.fromBoxCollider(n, { x: 0, y: 0, z: 0 }, { x: 2, y: 2, z: 6 }, { worldFrame: true });
    expect(box.halfSize.x).toBeCloseTo(12, 5);
    expect(box.halfSize.y).toBeCloseTo(3, 5);
    expect(box.halfSize.z).toBeCloseTo(2, 5);
  });

  it('transforms the centre offset exactly once (Unity X negated, scaled, rotated)', () => {
    // Unity centre (1, 0, 0) -> glTF (-1, 0, 0); scale 2 -> (-2, 0, 0); Y +90 deg -> (0, 0, 2); + position.
    const n = node([10, 0, 0], [2, 2, 2], 90);
    const box = AABB.fromBoxCollider(n, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { worldFrame: true });
    expect(box.center.x).toBeCloseTo(10, 5);
    expect(box.center.y).toBeCloseTo(0, 5);
    expect(box.center.z).toBeCloseTo(2, 5);
  });

  it('includes the parent scale and follows a later transform change', () => {
    const parent = node([0, 0, 0], [0.5, 0.5, 0.5]);
    const n = node([0, 0, 0], [2, 1, 1], 0, parent);
    const box = AABB.fromBoxCollider(n, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, { worldFrame: true });
    expect(box.halfSize.x).toBeCloseTo(0.5, 6);
    expect(box.halfSize.y).toBeCloseTo(0.25, 6);
    parent.scale.set(1, 1, 1);
    parent.position.set(0, 3, 0);
    parent.updateMatrixWorld(true);
    box.update();
    expect(box.halfSize.x).toBeCloseTo(1, 6);
    expect(box.center.y).toBeCloseTo(3, 6);
    expect(box.usesColliderFrame).toBe(true);
  });

  it('without the opt-in the historical box is unchanged (physics zones)', () => {
    const n = node([0, 0, 0], [0.2, 0.1, 0.1]);
    const box = AABB.fromBoxCollider(n, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
    expect(box.halfSize.x).toBeCloseTo(0.5, 6);
    expect(box.usesColliderFrame).toBe(false);
  });
});
