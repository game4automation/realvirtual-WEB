// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { bakeCollisionScene, bodyNode, plainGroup } from './collision-fixture';
import { collisionKernelRegistry, collisionKernelStatus, type CollisionKernelProvider } from '../src/core/engine/rv-collision-kernel-port';
import { createNarrowCounters, partsOverlap, type NarrowPart } from '../src/core/engine/rv-collision-narrowphase';
import { checkPose } from '../src/core/engine/rv-collision-pose-check';
import { sampleSegment } from '../src/core/engine/rv-collision-path-sampling';
import { snapshotCollisionArrays, expectCollisionArraysUnchanged } from './helpers/collision-pick-array-snapshot';

afterEach(() => collisionKernelRegistry.reset());

function hash(view: ArrayBufferView): number {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let value = 2166136261;
  for (const byte of bytes) value = Math.imul(value ^ byte, 16777619);
  return value >>> 0;
}

it('leaves chunk indices, segments, clusters and trees unchanged after 1000 collision ticks (rules 10/15)', async () => {
  const root = plainGroup('Asset');
  for (let i = 0; i < 24; i++) root.add(bodyNode(`part${i}`, {
    role: 'Environment', at: [i * 1.5, (i % 3) * 0.7, 0], segments: 3,
  }));
  root.add(bodyNode('Slide', { role: 'Robot', mover: true, at: [0, 3, 0] }));
  const s = await bakeCollisionScene(root);
  const instance = [...s.bakeRegistry.instances][0];
  const arrays = () => instance.chunks.flatMap(mesh => {
    const pick = instance.chunkOf.get(mesh)!.pick;
    return [mesh.geometry.index!.array, ...Object.values(pick).filter(ArrayBuffer.isView)];
  });
  const before = arrays().map(hash);
  expect(before.length).toBeGreaterThan(instance.chunks.length * 10);
  for (let i = 0; i < 24; i++) s.manager.register(s.node(`part${i}`), 'Environment');
  s.manager.register(s.node('Slide'), 'Robot');
  s.manager.update(1 / 60);
  let collisions = 0;
  for (let i = 0; i < 1000; i++) {
    s.node('Slide').position.set(i % 2 ? 0.3 : 0.2, 0.1, 0.1);
    s.manager.reset(); // force narrowphase again rather than skip the latch
    s.manager.markDue();
    if (s.manager.flushDue()) collisions++;
  }
  expect(collisions).toBe(1000);
  expect(arrays().map(hash)).toEqual(before);
  s.manager.dispose();
});

it('registered provider: positions, index and every pick array remain byte-identical after adaptive path sampling and a tick', async () => {
  // Community test uses the public provider seam with the real TS predicate.
  // Private collision-kernel-parity runs the same byte snapshot with the actual
  // release WASM provider and seven-move checkMotionPath (no Private import here).
  const parts = new Map<number, NarrowPart>(); let next = 0, calls = 0;
  const posed = (part: NarrowPart, world: Float64Array): NarrowPart => {
    // ProbePool views inherit their geometry fields. Spreading a view would
    // keep only its own world and make the provider throw on missing localBox.
    const view = Object.create(part) as NarrowPart;
    Object.defineProperty(view, 'world', { value: world }); return view;
  };
  const provider: CollisionKernelProvider = {
    abiVersion: 2,
    acquirePart: (_scope, p) => { const h = ++next; parts.set(h, p); return h; },
    releaseHandle: h => { parts.delete(h); },
    overlap: (a, b, worldA, worldB, margin, eps, ref) => {
      calls++;
      return partsOverlap(posed(parts.get(a)!, worldA), posed(parts.get(b)!, worldB),
        margin, eps, createNarrowCounters(), null, ref) ? 1 : 0;
    },
    stats: () => ({ parts: parts.size, bytes: 0, buildMs: 0, cachedParts: 0, cachedBytes: 0, evictions: 0 }),
  };
  const s = await bakeCollisionScene(plainGroup('Asset',
    bodyNode('Robot', { role: 'Robot', mover: true }),
    bodyNode('Environment', { role: 'Environment', mover: true, at: [3, 0, 0] })));
  try {
    s.manager.register(s.node('Robot'), 'Robot'); s.manager.register(s.node('Environment'), 'Environment'); s.manager.rebuild();
    s.manager.update(0); // arm the pair apart, before registering the provider
    const before = snapshotCollisionArrays(s.bakeRegistry); collisionKernelRegistry.register(provider);
    s.node('Environment').position.set(0.2, 0.1, 0.1); // fresh mover pose: overlapping boxes for path AND next tick
    const path = sampleSegment(8, t => t, () => {
      const r = checkPose(s.manager, s.node('Robot'), [], null); expect(r.status).toBe('ok');
      if (r.status !== 'ok') throw new Error(r.hint); return r;
    });
    expect(path.samples).toBeGreaterThan(0); const afterPath = calls; expect(afterPath).toBeGreaterThan(0);
    expect(collisionKernelStatus()).toMatchObject({ mode: 'rust', fallbacks: 0 });
    s.manager.update(1 / 60);
    const robot = s.manager.bodies.find(b => b.root === s.node('Robot'))!;
    const environment = s.manager.bodies.find(b => b.root === s.node('Environment'))!;
    expect(robot.worldBox.intersectsBox(environment.worldBox)).toBe(true);
    expect(calls).toBeGreaterThan(afterPath);
    expectCollisionArraysUnchanged(before, s.bakeRegistry);
    expect(collisionKernelStatus()).toMatchObject({ mode: 'rust', fallbacks: 0 });
  } finally {
    s.manager.dispose(); collisionKernelRegistry.reset(); expect(parts.size).toBe(0);
    for (const i of s.bakeRegistry.instances) i.baked.retired = true;
    s.bakeRegistry.releaseAll();
  }
});
