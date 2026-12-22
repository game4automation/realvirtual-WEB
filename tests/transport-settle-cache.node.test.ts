// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, MeshBasicMaterial, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { MUInstancePool, RVMovingUnit, type InstancedMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';

const DT = 1 / 120;
type MU = RVMovingUnit | InstancedMovingUnit;
interface SettleInternals {
  _canSettleOnSurface(surface: RVTransportSurface): boolean;
  _settleOnSurface(mu: MU, surface: RVTransportSurface, dt: number): void;
}
const internals = (manager: RVTransportManager) => manager as unknown as SettleInternals;

afterEach(() => vi.restoreAllMocks());

/** The original per-MU predicate, including its short circuit and operation order. */
function uncached(surface: RVTransportSurface): boolean {
  const e = surface.node.matrixWorld.elements;
  const eps = 1e-6;
  const upX = Math.abs(e[1]) / Math.hypot(e[0], e[1], e[2]);
  const upY = Math.abs(e[5]) / Math.hypot(e[4], e[5], e[6]);
  const upZ = Math.abs(e[9]) / Math.hypot(e[8], e[9], e[10]);
  return !(Math.max(upX, upY, upZ) < 1 - eps || Math.abs(surface.getWorldDirection(new Vector3()).y) > eps);
}

function fixture(instanced = false, rotation = 0, verticalTravel = false) {
  const manager = new RVTransportManager();
  const scene = manager.scene = new Scene();
  let parent: Object3D = scene;
  // Exercise the ancestor-chain work that the cache removes from each MU.
  for (let i = 0; i < 8; i++) { const next = new Object3D(); parent.add(next); parent = next; }
  const node = new Object3D();
  parent.add(node);
  node.position.y = 0.82;
  node.rotation.z = rotation;
  const surface = new RVTransportSurface(node, AABB.fromHalfSize(node, new Vector3(2, 0.04, 2)));
  surface.TransportDirection.set(0, verticalTravel ? 1 : 0, verticalTravel ? 0 : 1);
  surface.reapplyConfig();
  surface.initTransport();
  surface.drive = { currentSpeed: 300 } as never;
  manager.surfaces.push(surface);
  const geometry = new BoxGeometry(0.1, 0.1, 0.1);
  const material = new MeshBasicMaterial();
  const pool = instanced ? new MUInstancePool(geometry, material, 'box', new Vector3(0.05, 0.05, 0.05)) : null;
  const gaps = [0.08, 0.04, 0.0004, 0];
  for (let i = 0; i < gaps.length; i++) {
    const muNode = new Object3D();
    scene.add(muNode);
    muNode.position.set(i * 0.3, 0.86 + gaps[i] + 0.05, 0);
    const mu = pool ? pool.spawn(muNode.position, new Quaternion(), 'box', 'test')
      : new RVMovingUnit(muNode, 'test', new Vector3(0.05, 0.05, 0.05));
    mu.updateAABB();
    manager.mus.push(mu);
  }
  surface.updateAABB();
  return { manager, surface, parent, pool, dispose: () => { pool?.dispose(); geometry.dispose(); material.dispose(); } };
}

describe('transport settle surface cache (plan-2297)', () => {
  for (const instanced of [false, true]) {
    for (const [label, rotation, verticalTravel] of [
      ['horizontal', 0, false], ['CAD local X up', -Math.PI / 2, false],
      ['inclined', 0.01, false], ['vertical travel', 0, true],
    ] as const) {
      it(`matches uncached MU positions bit for bit: ${label}, instance=${instanced}`, () => {
        const cached = fixture(instanced, rotation, verticalTravel);
        const old = fixture(instanced, rotation, verticalTravel);
        vi.spyOn(internals(old.manager), '_canSettleOnSurface').mockImplementation(uncached);
        try {
          for (let tick = 0; tick < 90; tick++) {
            // Changing parent poses between ticks must also invalidate the cache.
            if (tick === 15 || tick === 35) {
              for (const f of [cached, old]) {
                f.parent.position.y += 0.005;
                f.parent.rotation.y += 0.2;
                f.parent.scale.set(1.2, 1, 0.8);
              }
            }
            cached.manager.update(DT);
            old.manager.update(DT);
            for (let i = 0; i < cached.manager.mus.length; i++) {
              const a = cached.manager.mus[i], b = old.manager.mus[i];
              expect(a.getPosition().toArray()).toEqual(b.getPosition().toArray());
              expect(a.getQuaternion().toArray()).toEqual(b.getQuaternion().toArray());
              expect(a.settleSpeed).toBe(b.settleSpeed);
              expect(a.settleSurface === cached.surface).toBe(b.settleSurface === old.surface);
            }
          }
        } finally { cached.dispose(); old.dispose(); }
      });
    }
  }

  it('queries the direction once per surface per step for many MUs', () => {
    const f = fixture();
    const direction = vi.spyOn(f.surface, 'getWorldDirection');
    const settle = internals(f.manager);
    const original = settle._settleOnSurface.bind(f.manager);
    let settleQueries = 0;
    vi.spyOn(settle, '_settleOnSurface').mockImplementation((mu, surface, dt) => {
      const before = direction.mock.calls.length;
      original(mu, surface, dt);
      settleQueries += direction.mock.calls.length - before;
    });
    try {
      f.manager.update(DT);
      expect(settleQueries).toBe(1);
      f.manager.update(DT);
      expect(settleQueries).toBe(2);
      const second = new RVTransportSurface(f.surface.node, f.surface.aabb);
      const otherDirection = vi.spyOn(second, 'getWorldDirection');
      settle._settleOnSurface(f.manager.mus[0], second, DT);
      settle._settleOnSurface(f.manager.mus[1], second, DT);
      expect(otherDirection).toHaveBeenCalledTimes(1);
    } finally { f.dispose(); }
  });

  for (const moveParent of [false, true]) {
    for (const refresh of [false, true]) {
      it(`invalidates when the ${moveParent ? 'parent' : 'surface'} moves within a tick, refreshed=${refresh}`, () => {
        const f = fixture();
        const direction = vi.spyOn(f.surface, 'getWorldDirection');
        const settle = internals(f.manager);
        try {
          settle._settleOnSurface(f.manager.mus[0], f.surface, DT);
          expect(direction).toHaveBeenCalledTimes(1);
          const moving = moveParent ? f.parent : f.surface.node;
          // A quarter turn retains a vertical local axis but makes travel vertical:
          // invalidation must repeat the direction gate, not just the up test.
          moving.rotation.x = Math.PI / 2;
          if (refresh) f.surface.updateAABB();
          const mu = f.manager.mus[1];
          const y = mu.getPosition().y;
          settle._settleOnSurface(mu, f.surface, DT);
          expect(mu.getPosition().y).toBe(y);
          expect(mu.settleSpeed).toBe(0);
          expect(direction).toHaveBeenCalledTimes(2);
          moving.rotation.x = 0;
          moving.position.y += 0.01;
          if (refresh) f.surface.updateAABB();
          settle._settleOnSurface(mu, f.surface, DT);
          expect(direction).toHaveBeenCalledTimes(3);
          expect(mu.getPosition().y).toBeLessThan(y);
        } finally { f.dispose(); }
      });
    }
  }

  for (const manualWorld of [false, true]) {
    it(`invalidates manual ${manualWorld ? 'world' : 'local'} ancestor matrix edits`, () => {
      const f = fixture();
      try {
        f.parent.matrixAutoUpdate = false;
        f.parent.matrixWorldAutoUpdate = !manualWorld;
        const settle = internals(f.manager);
        expect(settle._canSettleOnSurface(f.surface)).toBe(true);
        if (manualWorld) f.parent.matrixWorld.makeRotationX(Math.PI / 2);
        else {
          f.parent.matrix.makeRotationX(Math.PI / 2);
          f.parent.matrixWorldNeedsUpdate = true;
        }
        expect(settle._canSettleOnSurface(f.surface)).toBe(false);
      } finally { f.dispose(); }
    });
  }

  it('invalidates reparenting and reconfigured directions within the same tick', () => {
    const f = fixture();
    try {
      const settle = internals(f.manager);
      expect(settle._canSettleOnSurface(f.surface)).toBe(true);
      const rotated = new Object3D();
      rotated.rotation.x = Math.PI / 2;
      f.manager.scene!.add(rotated);
      rotated.add(f.surface.node);
      expect(settle._canSettleOnSurface(f.surface)).toBe(false);
      f.parent.add(f.surface.node);
      expect(settle._canSettleOnSurface(f.surface)).toBe(true);
      f.surface.TransportDirection.set(0, 1, 0);
      f.surface.reapplyConfig();
      expect(settle._canSettleOnSurface(f.surface)).toBe(false);
    } finally { f.dispose(); }
  });
});
