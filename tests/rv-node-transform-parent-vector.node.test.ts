// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2572 F7: `worldVectorToParentLocal` turns a world displacement into the local
 * offset of a child of `parent`, scale-correct (inverse world 3x3, never the
 * normalising `transformDirection`), and refuses what has no answer (null).
 */
import { describe, it, expect } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { worldVectorToParentLocal } from '../src/core/engine/rv-node-transform';

/** Apply `local` to a child of `parent` and return the child's world displacement. */
function worldMove(parent: Object3D, local: Vector3): Vector3 {
  const child = new Object3D();
  parent.add(child);
  parent.updateMatrixWorld(true);
  const before = child.getWorldPosition(new Vector3());
  child.position.add(local);
  child.updateMatrixWorld(true);
  const after = child.getWorldPosition(new Vector3());
  parent.remove(child);
  return after.sub(before);
}

describe('worldVectorToParentLocal (plan-2572 F7)', () => {
  it('maps world +Z to local +Y under a +90 deg X parent', () => {
    const p = new Object3D(); p.rotation.x = Math.PI / 2; p.updateMatrixWorld(true);
    const v = worldVectorToParentLocal(p, new Vector3(0, 0, 0.6))!;
    expect(v.x).toBeCloseTo(0); expect(v.y).toBeCloseTo(0.6); expect(v.z).toBeCloseTo(0);
    const moved = worldMove(p, v);
    expect(moved.x).toBeCloseTo(0); expect(moved.y).toBeCloseTo(0); expect(moved.z).toBeCloseTo(0.6);
  });

  it('keeps the world distance under a non-uniform scale', () => {
    const p = new Object3D(); p.scale.set(2, 1, 1); p.updateMatrixWorld(true);
    expect(worldVectorToParentLocal(p, new Vector3(1, 0, 0))!.x).toBeCloseTo(0.5);
    // A rotated, non-uniformly scaled chain: the child moves exactly the requested world vector.
    const root = new Object3D(); root.scale.set(1, 3, 0.5); root.rotation.set(0.3, -1.1, 0.7);
    const mid = new Object3D(); mid.scale.set(0.25, 2, 4); mid.rotation.set(Math.PI / 2, 0, 0.2); mid.position.set(1, 2, 3);
    root.add(mid);
    const want = new Vector3(0.1, -0.4, 0.25);
    const local = worldVectorToParentLocal(mid, want)!;
    const moved = worldMove(mid, local);
    expect(moved.distanceTo(want)).toBeLessThan(1e-9);
    expect(moved.length()).toBeCloseTo(want.length(), 9);
  });

  it('recomposes a frozen (matrixWorldAutoUpdate = false) ancestor chain first', () => {
    const root = new Object3D(); const p = new Object3D(); root.add(p);
    root.matrixWorldAutoUpdate = false; p.matrixWorldAutoUpdate = false;
    root.rotation.x = Math.PI / 2; // local TRS changed, world matrix stale until recomposed
    const v = worldVectorToParentLocal(p, new Vector3(0, 0, 1))!;
    expect(v.y).toBeCloseTo(1);
    expect(root.matrixWorldAutoUpdate).toBe(false); // the freeze flags stay as they are
  });

  it('refuses a singular parent, a zero vector and a non-finite vector', () => {
    const flat = new Object3D(); flat.scale.set(1, 0, 1); flat.updateMatrixWorld(true);
    expect(worldVectorToParentLocal(flat, new Vector3(0, 1, 0))).toBeNull();
    const p = new Object3D(); p.updateMatrixWorld(true);
    expect(worldVectorToParentLocal(p, new Vector3(0, 0, 0))).toBeNull();
    expect(worldVectorToParentLocal(p, new Vector3(Number.NaN, 0, 1))).toBeNull();
    expect(worldVectorToParentLocal(p, new Vector3(Infinity, 0, 0))).toBeNull();
  });

  it('never mutates the input vector', () => {
    const p = new Object3D(); p.scale.set(2, 2, 2); p.updateMatrixWorld(true);
    const w = new Vector3(1, 2, 3);
    worldVectorToParentLocal(p, w);
    expect(w.toArray()).toEqual([1, 2, 3]);
  });
});
