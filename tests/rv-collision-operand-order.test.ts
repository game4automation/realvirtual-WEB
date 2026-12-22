// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { bakeCollisionScene, bodyNode, plainGroup } from './collision-fixture';
import { makeRandom } from './helpers/seeded-random';
import { createNarrowCounters, createNarrowWitness, partsOverlap, partsOverlapBruteForce, type NarrowWitness } from '../src/core/engine/rv-collision-narrowphase';
import { type BodyPart, type CollisionBody } from '../src/core/engine/rv-collision-manager';
import { touchEpsFor } from '../src/core/engine/rv-collision-tri-tri';

// Exercise the internal query without the alarm latch hiding later poses.
interface RecordProbe {
  witness: NarrowWitness; witnessA: number; witnessB: number; witnessSwapped: boolean;
}
interface Probe {
  _test(p: RecordProbe, a: CollisionBody, b: CollisionBody): boolean;
  _partPair(a: BodyPart, b: BodyPart, w: NarrowWitness): boolean;
  _partSwapped: boolean;
}
async function fixture(shellSize = 4, armSize = 0.4, segmented = false) {
  const s = await bakeCollisionScene(plainGroup('Asset',
    bodyNode('Shell', { role: 'Environment', mover: true, segments: segmented ? 2 : 1, size: [shellSize, shellSize, shellSize] }),
    bodyNode('Arm', { role: 'Robot', mover: true, segments: segmented ? 5 : 1, size: [armSize, armSize, armSize], at: [10, 0, 0] }, ...(segmented ? [bodyNode('OtherArmSegment', { role: 'None', size: [0.4, 0.4, 0.4], at: [-0.6, 0, 0], segments: 3 })] : []))));
  s.manager.register(s.node('Shell'), 'Environment');
  s.manager.register(s.node('Arm'), 'Robot');
  s.manager.update(1 / 60);
  const a = s.manager.bodies[0], b = s.manager.bodies[1];
  const probe = s.manager as unknown as Probe;
  const record = s.manager.pairs[0] as unknown as RecordProbe;
  const refresh = () => { s.manager.updateBodyBounds(a); s.manager.updateBodyBounds(b); };
  return { ...s, a, b, probe, record, refresh };
}
function epsilon(a: BodyPart, b: BodyPart) {
  let max = 0;
  for (const p of [a, b]) for (const v of [p.worldBox.min, p.worldBox.max]) {
    max = Math.max(max, Math.abs(v.x), Math.abs(v.y), Math.abs(v.z));
  }
  return touchEpsFor(max);
}

it('matches the original order and oracle for 1000 seeded hollow-shell poses; keeps pair roles/order', async () => {
  const s = await fixture();
  const rnd = makeRandom(2511);
  const pair = s.manager.pairs[0];
  for (let i = 0; i < 1000; i++) {
    s.node('Arm').position.set((rnd() - 0.5) * 5, (rnd() - 0.5) * 5, (rnd() - 0.5) * 5);
    s.node('Arm').rotation.set(rnd() * 3, rnd() * 3, rnd() * 3);
    s.refresh();
    const a = s.a.parts[0], b = s.b.parts[0], eps = epsilon(a, b);
    const old = partsOverlap(a, b, 0, eps, createNarrowCounters());
    expect(s.probe._test(s.record, s.a, s.b), `pose ${i}`).toBe(old);
    expect(partsOverlapBruteForce(a, b, eps), `oracle ${i}`).toBe(old);
    expect(s.manager.pairs[0]).toBe(pair);
    expect([s.a.role, s.b.role]).toEqual(['Environment', 'Robot']);
  }
});

it('retains the anisotropic counterexample and rejects shear', async () => {
  const s = await fixture(1, 0.2);
  s.node('Shell').scale.set(10, 1, 1);
  s.node('Arm').position.set(5.09998, 0.13, 0.17);
  s.refresh();
  const a = s.a.parts[0], b = s.b.parts[0], eps = epsilon(a, b);
  expect(partsOverlap(a, b, 0, eps, createNarrowCounters())).toBe(false);
  expect(partsOverlap(b, a, 0, eps, createNarrowCounters())).toBe(true);
  expect(s.probe._test(s.record, s.a, s.b)).toBe(false);
  expect(s.probe._partSwapped).toBe(false);
  s.node('Shell').scale.setScalar(1);
  s.node('Arm').position.set(0.5, 0.13, 0.17);
  s.node('Arm').matrixAutoUpdate = false;
  s.node('Arm').updateMatrix();
  s.node('Arm').matrix.elements[4] = 0.2;
  s.refresh();
  s.probe._test(s.record, s.a, s.b);
  expect(s.probe._partSwapped).toBe(false);
});

it('preserves touch thresholds under isotropic relative scale and reflection', async () => {
  const s = await fixture(1, 0.2);
  for (const sign of [1, -1]) for (const scale of [0.5, 2]) for (const depth of [0.5e-5, 2e-5]) {
    s.node('Arm').scale.set(sign * scale, scale, scale);
    s.node('Arm').position.set(0.5 + 0.1 * scale - depth, 0.13, 0.17);
    s.refresh();
    const a = s.a.parts[0], b = s.b.parts[0], eps = epsilon(a, b);
    const old = partsOverlap(a, b, 0, eps, createNarrowCounters());
    expect(partsOverlap(b, a, 0, eps, createNarrowCounters(), null, 1)).toBe(old);
    expect(partsOverlapBruteForce(b, a, eps, 1)).toBe(old);
    expect(s.probe._test(s.record, s.a, s.b)).toBe(old);
  }
});

it('reorients unequal witness runs both ways during contact and rejects changed intervals', async () => {
  const s = await fixture(4, 0.4, true);
  const a = s.a.parts[0], b = s.b.parts[0];
  const check = (hit: boolean, swapped: boolean) => {
    expect(partsOverlapBruteForce(a, b, epsilon(a, b))).toBe(hit);
    expect(s.probe._test(s.record, s.a, s.b)).toBe(hit);
    if (hit) expect(s.record.witnessSwapped).toBe(swapped);
  };
  try {
    s.node('Arm').position.set(1.9, 0.13, 0.17);
    s.refresh(); check(true, true);
    expect(s.record.witness.aEnd - s.record.witness.aStart)
      .not.toBe(s.record.witness.bEnd - s.record.witness.bStart);
    check(true, true); // reuse the first witness
    s.node('Arm').scale.setScalar(20);
    s.node('Arm').position.x = 5.9;
    s.refresh(); check(true, false);
    s.node('Arm').scale.setScalar(1);
    s.node('Arm').position.x = 1.9;
    s.refresh(); check(true, true);
    // Select a real nonempty segment subset, retaining visibility and broad bounds.
    const saved = b.intervals;
    const outcomes: boolean[] = [];
    for (let segment = saved[0]; segment <= saved[saved.length - 1]; segment++) {
      b.intervals = Uint32Array.of(segment, segment); b.intervalCount = 1;
      const hit = partsOverlapBruteForce(a, b, epsilon(a, b));
      outcomes.push(hit);
      s.record.witness.valid = false; // interval sets never change in production; a rebuild drops the witness
      check(hit, true);
    }
    expect(outcomes).toContain(false);
    expect(outcomes).toContain(true);
    b.intervals = saved; b.intervalCount = saved.length / 2;
    s.record.witness.valid = false;
    check(true, true);
  } finally { s.manager.dispose(); }
});

it('publishes the original body order and highlight roots after an internal swap', async () => {
  const s = await fixture();
  s.node('Arm').position.set(1.9, 0.13, 0.17);
  s.manager.update(1 / 60);
  expect(s.record.witnessSwapped).toBe(true);
  expect(s.manager.activePairs).toHaveLength(1);
  expect(s.manager.activePairs[0]).toMatchObject({
    aPath: s.a.label, bPath: s.b.label, aRole: 'Environment', bRole: 'Robot',
  });
  expect(s.highlight.current).toEqual([s.node('Shell'), s.node('Arm')]);
});

it('keeps the original metric for tiny anisotropic relative scales', async () => {
  const s = await fixture(0.004, 800);
  s.node('Shell').scale.setScalar(1000);
  s.node('Arm').scale.set(0.0005, 0.001, 0.0005);
  s.node('Arm').position.set(0.13, 2.4 - 15e-6, 0.17);
  s.refresh();
  const a = s.a.parts[0], b = s.b.parts[0], eps = epsilon(a, b);
  expect(partsOverlap(a, b, 0, eps, createNarrowCounters())).toBe(true);
  expect(partsOverlapBruteForce(a, b, eps)).toBe(true);
  expect(s.probe._test(s.record, s.a, s.b)).toBe(true);
  expect(s.probe._partSwapped).toBe(false);
});
