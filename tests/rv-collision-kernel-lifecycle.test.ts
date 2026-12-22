// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2517 P1: real baked callers release scopes without changing TS ordering. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Vector3 } from 'three';
import { bakeCollisionScene, bodyNode, boxMesh, FakeMU } from './collision-fixture';
import { RVCollisionManager, type BodyPart, type CollisionMU } from '../src/core/engine/rv-collision-manager';
import { checkPose, resetPoseProbePool } from '../src/core/engine/rv-collision-pose-check';
import { collisionKernelRegistry, type CollisionKernelProvider } from '../src/core/engine/rv-collision-kernel-port';
import type { NarrowPart } from '../src/core/engine/rv-collision-narrowphase';

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  collisionKernelRegistry.reset();
  vi.restoreAllMocks();
});

function provider() {
  let next = 0;
  const handles = new WeakMap<NarrowPart, number>();
  return {
    abiVersion: 2,
    acquirePart: vi.fn((_scope, part: NarrowPart) => {
      let h = handles.get(part);
      if (h === undefined) { h = ++next; handles.set(part, h); }
      return h;
    }),
    releaseHandle: vi.fn((_handle: number) => {}),
    overlap: vi.fn(() => 0),
    stats: () => ({ parts: next, bytes: 0, buildMs: 0, cachedParts: 0, cachedBytes: 0, evictions: 0 }),
  } satisfies CollisionKernelProvider;
}

async function fixture(features?: ConstructorParameters<typeof RVCollisionManager>[1]) {
  const root = new Group(); root.name = 'Cell';
  root.add(bodyNode('Robot', { role: 'Robot', mover: true }),
    bodyNode('Environment', { role: 'Environment', at: [0.2, 0.1, 0.1] }));
  const f = await bakeCollisionScene(root);
  f.manager.dispose();
  const manager = new RVCollisionManager(null, features);
  manager.setGeometrySource(f.bakeRegistry);
  const robot = f.node('Robot');
  manager.register(robot, 'Robot'); manager.register(f.node('Environment'), 'Environment');
  const baked = f.bakeRegistry.instanceOf(f.template)!.baked;
  disposers.push(() => { manager.dispose(); baked.retired = true; f.bakeRegistry.releaseAll(); });
  return { manager, robot, scene: f.scene };
}

describe('collision kernel caller lifetime', () => {
  it('requests on an active tick, fixes the first tick to TS, and releases manager handles on rebuild / clear', async () => {
    const p = provider();
    const viewer = { features: { isDeclared: () => true, isActive: () => false,
      ensure: vi.fn(async () => { collisionKernelRegistry.register(p); }) } };
    const empty = new RVCollisionManager(null, viewer); empty.update(0); empty.dispose();
    expect(viewer.features.ensure).not.toHaveBeenCalled();
    const { manager } = await fixture(viewer);
    manager.rebuild(); expect(viewer.features.ensure).not.toHaveBeenCalled();
    manager.update(0);
    expect(viewer.features.ensure).toHaveBeenCalledExactlyOnceWith('collision-kernel', 'command:collision.overlap');
    expect(p.overlap).not.toHaveBeenCalled(); // activation inside this TS snapshot
    manager.resetBaseline(); manager.update(0);
    expect(p.overlap).toHaveBeenCalled(); expect(p.acquirePart).toHaveBeenCalledTimes(2);
    expect(manager.kernelStatus()).toMatchObject({ mode: 'rust', parts: 2 });
    manager.rebuild(); expect(p.releaseHandle).toHaveBeenCalledTimes(2);
    manager.update(0); expect(p.acquirePart).toHaveBeenCalledTimes(4);
    manager.clear(); expect(p.releaseHandle).toHaveBeenCalledTimes(4);
    manager.dispose(); expect(p.releaseHandle).toHaveBeenCalledTimes(4);
  });

  it('probe reset, generation change, and manager teardown release probe handles immediately', async () => {
    const { manager, robot } = await fixture(); manager.update(0);
    const p = provider(); collisionKernelRegistry.register(p);
    expect(checkPose(manager, robot, [], null)).toMatchObject({ status: 'ok', collided: false });
    expect(p.acquirePart).toHaveBeenCalledTimes(2);
    expect(p.acquirePart.mock.calls.every(([scope]) => scope.label === 'pose-probe-pool')).toBe(true);
    resetPoseProbePool(manager); expect(p.releaseHandle).toHaveBeenCalledTimes(2);
    checkPose(manager, robot, [], null); expect(p.acquirePart).toHaveBeenCalledTimes(4);
    manager.rebuild(); expect(p.releaseHandle).toHaveBeenCalledTimes(4);
    checkPose(manager, robot, [], null); expect(p.acquirePart).toHaveBeenCalledTimes(6);
    manager.dispose(); expect(p.releaseHandle).toHaveBeenCalledTimes(6);
    resetPoseProbePool(manager); expect(p.releaseHandle).toHaveBeenCalledTimes(6);
  });

  it('a first checkPose activates lazily but stays TS through synchronous registration', async () => {
    const p = provider();
    const viewer = { features: { isDeclared: () => true, isActive: () => false,
      ensure: vi.fn(async () => { collisionKernelRegistry.register(p); }) } };
    const { manager, robot } = await fixture(viewer); manager.rebuild();
    const result = checkPose(manager, robot, [], null);
    expect(result).toMatchObject({ status: 'ok', collided: true });
    expect(viewer.features.ensure).toHaveBeenCalledExactlyOnceWith('collision-kernel', 'command:collision.checkPose');
    expect(p.overlap).not.toHaveBeenCalled();
    checkPose(manager, robot, [], null); expect(p.overlap).toHaveBeenCalled();
  });

  it('MU spawn keeps warm handles, removal frees only that body in both scopes, rebuild frees the rest', async () => {
    const { manager, robot, scene } = await fixture();
    const p = provider(); collisionKernelRegistry.register(p);
    manager.update(0); checkPose(manager, robot, [], null);
    const warm = p.acquirePart.mock.calls.length;
    expect(warm).toBe(4); // robot + environment, manager + probe views
    const mesh = boxMesh(); scene.add(mesh);
    disposers.push(() => { mesh.removeFromParent(); mesh.geometry.dispose(); });
    const mu = new FakeMU(2517, mesh, new Vector3(0.5, 0.5, 0.5), false);
    mu.moveTo(0.15, 0.05, 0.03);
    manager.onMUSpawned(mu as unknown as CollisionMU, 'Workpiece');
    manager.update(0); checkPose(manager, robot, [], null);
    expect(p.releaseHandle).not.toHaveBeenCalled();
    const acquired = p.acquirePart.mock.calls.slice(warm);
    expect(acquired).toHaveLength(2); // only the new MU, once per scope
    expect(acquired.every(([, part]) => (part as BodyPart).mesh === mesh)).toBe(true);
    expect(acquired.map(([scope]) => scope.label).sort()).toEqual(['collision-manager', 'pose-probe-pool']);
    const muHandles = p.acquirePart.mock.results.slice(warm).map(result => result.value as number);
    manager.onMURemoved(mu as unknown as CollisionMU); manager.update(0);
    expect(p.releaseHandle.mock.calls.map(([handle]) => handle)).toEqual(muHandles);
    manager.resetBaseline(); manager.update(0); checkPose(manager, robot, [], null);
    expect(p.acquirePart).toHaveBeenCalledTimes(warm + 2); // every unrelated handle stayed cached
    manager.rebuild();
    expect(p.releaseHandle).toHaveBeenCalledTimes(warm + 2);
    expect(new Set(p.releaseHandle.mock.calls.map(([handle]) => handle)).size).toBe(warm + 2);
  });
});
