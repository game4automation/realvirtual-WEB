// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Matrix4, Triangle, Vector3, type BufferGeometry, type Object3D } from 'three';
import {
  checkPose, getMovingGapStats, MOVING_GAP_MAX_TRIANGLES, resetMovingGapStats, setMovingGapPreselection,
  setMovingGapMemo, setMovingGapMemoCap, setMovingGapMemoStart, setMovingGapPruning,
  type PoseAxis, type PoseCheckResult,
} from '../src/core/engine/rv-collision-pose-check';
import { __resetCollisionAlertStore } from '../src/core/hmi/collision-alert-store';
import { bakeCollisionScene, bodyNode, plainGroup, type BakedCollisionScene } from './collision-fixture';

const scenes: BakedCollisionScene[] = [];
const Y = new Vector3(0, 1, 0);
const DT = 1 / 60;

function axis(node: Object3D): PoseAxis {
  const base = node.position.clone();
  return { node, computePoseTransform(value, p, q) {
    p.copy(base); q.setFromAxisAngle(Y, value * Math.PI / 180); return true;
  } };
}

function ok(result: PoseCheckResult): Extract<PoseCheckResult, { status: 'ok' }> {
  expect(result.status).toBe('ok');
  if (result.status !== 'ok') throw new Error(result.hint);
  return result;
}

beforeEach(() => {
  __resetCollisionAlertStore(); resetMovingGapStats(); setMovingGapPreselection(true);
  setMovingGapMemo(true); setMovingGapMemoCap(null);
});
afterEach(() => {
  for (const s of scenes) s.manager.dispose();
  scenes.length = 0;
  setMovingGapPreselection(true);
  setMovingGapMemo(true);
  setMovingGapMemoCap(null); setMovingGapMemoStart(null);
  resetMovingGapStats();
});

/** Read authored fixture triangles, independently of collision parts and pick tables. */
function triangles(geometry: BufferGeometry, world = new Matrix4()): Triangle[] {
  const position = geometry.getAttribute('position'), index = geometry.index;
  const out: Triangle[] = [];
  for (let i = 0; i < (index?.count ?? position.count); i += 3) {
    const vertices = [0, 1, 2].map(k => new Vector3()
      .fromBufferAttribute(position, index ? index.getX(i + k) : i + k).applyMatrix4(world));
    out.push(new Triangle(vertices[0], vertices[1], vertices[2]));
  }
  return out;
}

/**
 * Exact for this fixture: the arm is wholly inside a convex rectangular shell.
 * Its closest point to any shell face is a vertex of the arm. Exhaustively test
 * those vertices against EVERY authored shell triangle (no product box helpers).
 */
function referenceDistanceMm(armGeometry: BufferGeometry, shellTriangles: readonly Triangle[], value: number): number {
  const world = new Matrix4().makeRotationY(value * Math.PI / 180)
    .multiply(new Matrix4().makeTranslation(1, 0, 0));
  const closest = new Vector3();
  let minimumSq = Infinity;
  for (const arm of triangles(armGeometry, world)) for (const vertex of [arm.a, arm.b, arm.c]) {
    for (const shell of shellTriangles) {
      shell.closestPointToPoint(vertex, closest);
      minimumSq = Math.min(minimumSq, vertex.distanceToSquared(closest));
    }
  }
  return Math.sqrt(minimumSq) * 1000;
}

async function hollowFixture(segments = 10) {
  const s = await bakeCollisionScene(plainGroup('Asset',
    bodyNode('Robot', { role: 'Robot', mover: true, size: [1, 0.75, 0.5], pos: [1, 0, 0] }),
    bodyNode('Shell', { role: 'Environment', size: [10, 8, 6], segments }),
  ));
  scenes.push(s);
  const robot = s.node('Robot'), drive = axis(robot);
  s.manager.register(robot, 'Robot'); s.manager.register(s.node('Shell'), 'Environment'); s.manager.update(DT);
  // Keep the reference independent: these geometries never go through the bake.
  const armGeometry = new BoxGeometry(1, 0.75, 0.5);
  const shellGeometry = new BoxGeometry(10, 8, 6, segments, segments, segments);
  const shellTriangles = triangles(shellGeometry);
  armGeometry.dispose(); shellGeometry.dispose();
  return { ...s, robot, drive, armGeometry, shellTriangles,
    probe: (value: number) => ok(checkPose(s.manager, robot, [drive], [value])) };
}

describe('collision.checkPose moving gap', () => {
  it('excludes the touching static base only from the moving gap', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', size: [1, 1, 1] },
        bodyNode('Arm', { mover: true, at: [0, 3, 0], size: [0.5, 0.5, 0.5] })),
      bodyNode('Table', { role: 'Environment', size: [4, 1, 4], pos: [0, -1, 0] }),
    )); scenes.push(s);
    const robot = s.node('Robot'), arm = s.node('Arm'), drive = axis(arm);
    s.manager.register(robot, 'Robot'); s.manager.register(s.node('Table'), 'Environment'); s.manager.update(DT);
    const parts = s.manager.bodies.find(b => b.root === robot)!.parts;
    const underArm = (node: Object3D) => {
      for (let n: Object3D | null = node; n; n = n.parent) if (n === arm) return true;
      return false;
    };
    expect(parts.some(p => !underArm(p.mesh))).toBe(true);
    expect(parts.some(p => underArm(p.mesh))).toBe(true);
    const result = ok(checkPose(s.manager, robot, [drive], [0]));
    expect(result).toMatchObject({ collided: false, minGapMm: 0, minGapKind: 'box-lower-bound',
      minGapMovingKind: 'triangle-box-lower-bound' });
    expect(result.minGapMovingMm).toBeGreaterThan(3000);
    // Classification refreshes for each call, also when values are null.
    expect(ok(checkPose(s.manager, robot, [], null))).toMatchObject({
      minGapMovingMm: null, minGapMovingKind: 'no-obstacles', minGapMm: 0,
    });
    expect(ok(checkPose(s.manager, robot, [drive], null)).minGapMovingMm).toBe(result.minGapMovingMm);
  });

  it('reports positive clearance inside a hollow shell despite overlapping part boxes', async () => {
    const s = await hollowFixture();
    const result = s.probe(37);
    expect(result).toMatchObject({ collided: false, minGapMm: 0, minGapMovingKind: 'triangle-box-lower-bound' });
    expect(result.minGapMovingMm).toBeGreaterThan(0);
    expect(result.minGapMovingMm!).toBeLessThanOrEqual(referenceDistanceMm(s.armGeometry, s.shellTriangles, 37) + 1e-6);
  });

  it('sets the moving gap to zero on penetration', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', mover: true }),
      bodyNode('Block', { role: 'Environment', at: [0.75, 0.125, 0.125] }),
    )); scenes.push(s);
    const robot = s.node('Robot');
    s.manager.register(robot, 'Robot'); s.manager.register(s.node('Block'), 'Environment'); s.manager.update(DT);
    expect(ok(checkPose(s.manager, robot, [axis(robot)], [0]))).toMatchObject({
      collided: true, minGapMovingMm: 0, minGapMovingKind: 'triangle-box-lower-bound',
    });
    expect(ok(checkPose(s.manager, robot, [], null))).toMatchObject({
      collided: true, minGapMovingMm: 0, minGapMovingKind: 'box-lower-bound',
    });
  });

  it('reports null/no-obstacles without counter parts, including filtered counters', async () => {
    const s = await hollowFixture();
    const check = (otherRobots: readonly Object3D[] = []) => ok(checkPose(s.manager, s.robot, [s.drive], [0], otherRobots));
    expect(check([s.node('Shell')])).toMatchObject({ minGapMovingMm: null, minGapMovingKind: 'no-obstacles', skippedOtherRobots: 1 });
    s.manager.ignoreType('Robot', 'Environment');
    expect(check()).toMatchObject({ minGapMovingMm: null, minGapMovingKind: 'no-obstacles' });
    s.manager.unregister(s.node('Shell')); s.manager.update(DT);
    expect(check()).toMatchObject({ collided: false, minGapMovingMm: null, minGapMovingKind: 'no-obstacles' });
  });

  it('never exceeds the independent triangle reference for 200 seeded poses', async () => {
    const s = await hollowFixture();
    let seed = 2514;
    for (let i = 0; i < 200; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const value = seed / 0x100000000 * 360;
      const result = s.probe(value);
      expect(result.collided, `pose ${i}`).toBe(false);
      expect(result.minGapMovingMm, `pose ${i}`).toBeGreaterThan(0);
      expect(result.minGapMovingMm!, `pose ${i}: ${value}`)
        .toBeLessThanOrEqual(referenceDistanceMm(s.armGeometry, s.shellTriangles, value) + 1e-6);
    }
  });

  it('skips real baked clusters and returns exactly the unselected value', async () => {
    const s = await hollowFixture();
    const parts = s.manager.bodies.find(b => b.root === s.node('Shell'))!.parts;
    expect(parts.some(p => p.pick && p.pick.clusterCount > 1)).toBe(true);
    // The bake fixture's inline pick port builds the actual shared ChunkPickData.
    const arrays = () => parts.map(p => ({
      index: p.index && Array.from(p.index), position: p.position && Array.from(p.position),
      pick: p.pick && Object.fromEntries(Object.entries(p.pick).filter(([, v]) => ArrayBuffer.isView(v))
        .map(([k, v]) => [k, Array.from(v as Uint32Array | Float32Array)])),
    }));
    const before = arrays();
    let skipped = 0, savedTriangleTests = 0;
    for (const value of [0, 13, 37, 91, 145, 237, 315]) {
      setMovingGapPreselection(false); resetMovingGapStats();
      const unselected = s.probe(value), all = getMovingGapStats();
      setMovingGapPreselection(true); resetMovingGapStats();
      const selected = s.probe(value), pruned = getMovingGapStats();
      expect(selected.minGapMovingMm).toBe(unselected.minGapMovingMm);
      expect(selected.minGapMovingKind).toBe(unselected.minGapMovingKind);
      expect(pruned.pairsRefined).toBeGreaterThan(0);
      expect(pruned.clustersVisited).toBeGreaterThan(0);
      expect(pruned.triBoxesTested).toBeLessThanOrEqual(all.triBoxesTested);
      skipped += pruned.clustersSkipped;
      savedTriangleTests += all.triBoxesTested - pruned.triBoxesTested;
    }
    expect(skipped).toBeGreaterThan(0);
    expect(savedTriangleTests).toBeGreaterThan(0);
    expect(arrays()).toEqual(before);
    resetMovingGapStats();
    expect(getMovingGapStats()).toEqual({ clustersVisited: 0, clustersSkipped: 0, triBoxesTested: 0, triBoxesComputed: 0, pairsRefined: 0 });
  });

  it('matches the original moving-gap search for 200 seeded poses', async () => {
    const s = await hollowFixture();
    let seed = 2514, prunedTriangleTests = 0, unprunedTriangleTests = 0;
    try {
      for (let i = 0; i < 200; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const value = seed / 0x100000000 * 360;
        setMovingGapPruning(false); resetMovingGapStats();
        const unpruned = s.probe(value);
        unprunedTriangleTests += getMovingGapStats().triBoxesTested;
        setMovingGapPruning(true); resetMovingGapStats();
        const pruned = s.probe(value);
        prunedTriangleTests += getMovingGapStats().triBoxesTested;
        // Exact moving distance, classification and original-order nearest pair,
        // plus the legacy distance/nearest and collision outputs; timing is excluded.
        expect({
          minGapMovingMm: pruned.minGapMovingMm, minGapMovingKind: pruned.minGapMovingKind,
          nearestMoving: pruned.nearestMoving, collided: pruned.collided, pair: pruned.pair,
          minGapMm: pruned.minGapMm, minGapKind: pruned.minGapKind, nearest: pruned.nearest,
        }, `pose ${i}: ${value}`).toEqual({
          minGapMovingMm: unpruned.minGapMovingMm, minGapMovingKind: unpruned.minGapMovingKind,
          nearestMoving: unpruned.nearestMoving, collided: unpruned.collided, pair: unpruned.pair,
          minGapMm: unpruned.minGapMm, minGapKind: unpruned.minGapKind, nearest: unpruned.nearest,
        });
      }
      expect(unprunedTriangleTests).toBeGreaterThan(0);
      // This small fixture need not expose substantial cross-pair pruning savings.
      expect(prunedTriangleTests).toBeLessThanOrEqual(unprunedTriangleTests);
    } finally { setMovingGapPruning(true); resetMovingGapStats(); }
  });

  it('matches uncached moving gaps and triangle tests for 200 seeded poses', async () => {
    const s = await hollowFixture();
    let seed = 2514, memoComputed = 0, uncachedComputed = 0;
    for (let i = 0; i < 200; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const value = seed / 0x100000000 * 360;
      setMovingGapMemo(false); resetMovingGapStats();
      const { ms: uncachedMs, ...uncached } = s.probe(value), all = getMovingGapStats();
      setMovingGapMemo(true); resetMovingGapStats();
      const { ms: memoMs, ...memo } = s.probe(value), cached = getMovingGapStats();
      expect(memo, `pose ${i}: ${value}`).toEqual(uncached);
      expect(cached.triBoxesTested, `pose ${i}`).toBe(all.triBoxesTested);
      expect(cached.triBoxesComputed, `pose ${i}`).toBeLessThanOrEqual(all.triBoxesComputed);
      expect(cached.clustersVisited).toBe(all.clustersVisited);
      expect(cached.clustersSkipped).toBe(all.clustersSkipped);
      memoComputed += cached.triBoxesComputed;
      uncachedComputed += all.triBoxesComputed;
    }
    expect(uncachedComputed).toBeGreaterThan(0);
    // This single-mover fixture need not revisit a counter run within one call.
    expect(memoComputed).toBeLessThanOrEqual(uncachedComputed);
  });

  it('reuses counter boxes across movers with either pruning and preselection setting', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', noMesh: true },
        bodyNode('ArmA', { mover: true, size: [1, 0.75, 0.5], pos: [1, 0, 0] }),
        bodyNode('ArmB', { mover: true, size: [1, 0.75, 0.5], pos: [1, 0, 0] })),
      bodyNode('Shell', { role: 'Environment', size: [10, 8, 6], segments: 10 }),
    )); scenes.push(s);
    const robot = s.node('Robot'), drive = axis(robot);
    s.manager.register(robot, 'Robot'); s.manager.register(s.node('Shell'), 'Environment'); s.manager.update(DT);
    try {
      for (const pruning of [false, true]) for (const preselection of [false, true]) {
        setMovingGapPruning(pruning); setMovingGapPreselection(preselection);
        setMovingGapMemo(false); resetMovingGapStats();
        const { ms: uncachedMs, ...uncached } = ok(checkPose(s.manager, robot, [drive], [37]));
        const all = getMovingGapStats();
        setMovingGapMemo(true); resetMovingGapStats();
        const { ms: memoMs, ...memo } = ok(checkPose(s.manager, robot, [drive], [37]));
        const cached = getMovingGapStats();
        expect(memo).toEqual(uncached);
        expect(cached.triBoxesTested).toBe(all.triBoxesTested);
        expect(cached.triBoxesComputed).toBeGreaterThan(0);
        expect(cached.triBoxesComputed).toBeLessThan(all.triBoxesComputed);
        expect(cached.clustersVisited).toBe(all.clustersVisited);
        expect(cached.clustersSkipped).toBe(all.clustersSkipped);
      }
    } finally { setMovingGapPruning(true); }
  });

  it('recomputes counter triangle boxes on a second call with the same pose', async () => {
    const s = await hollowFixture();
    resetMovingGapStats();
    const { ms: firstMs, ...first } = s.probe(37), firstStats = getMovingGapStats();
    resetMovingGapStats();
    const { ms: secondMs, ...second } = s.probe(37), secondStats = getMovingGapStats();
    expect(second).toEqual(first);
    expect(firstStats.triBoxesComputed).toBeGreaterThan(0);
    expect(secondStats.triBoxesComputed).toBe(firstStats.triBoxesComputed);
    expect(secondStats.triBoxesTested).toBe(firstStats.triBoxesTested);
  });

  it('falls back to uncached boxes when a run exceeds the memo cap', async () => {
    const s = await hollowFixture();
    setMovingGapMemo(false); resetMovingGapStats();
    const { ms: uncachedMs, ...uncached } = s.probe(37), all = getMovingGapStats();
    setMovingGapMemo(true); setMovingGapMemoCap(1); resetMovingGapStats();
    const { ms: fallbackMs, ...fallback } = s.probe(37), capped = getMovingGapStats();
    expect(fallback).toEqual(uncached);
    expect(all.triBoxesComputed).toBeGreaterThan(0);
    expect(capped).toEqual(all);
  });

  it('grows the memo buffer between calls and stays identical to the uncached result', async () => {
    setMovingGapMemoStart(6);
    const s = await hollowFixture();
    setMovingGapMemo(false); resetMovingGapStats();
    const { ms: uncachedMs, ...uncached } = s.probe(37), all = getMovingGapStats();
    setMovingGapMemo(true); resetMovingGapStats();
    const { ms: m1, ...first } = s.probe(37);       // too small: uncached path, remembers its need
    const { ms: m2, ...second } = s.probe(37), grown = getMovingGapStats();
    const { ms: m3, ...third } = s.probe(37);
    expect(first).toEqual(uncached);
    expect(second).toEqual(uncached);
    expect(third).toEqual(uncached);
    expect(all.triBoxesComputed).toBeGreaterThan(0);
    expect(grown.triBoxesComputed).toBeGreaterThan(0);
  });

  it('restores original-order nearest ties after sorting and retains refined kind', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', mover: true, size: [1, 0.75, 0.5], pos: [1, 0, 0] }),
      bodyNode('Block', { role: 'Environment', mover: true, at: [1, 3.625, 0], segments: 14 }),
      bodyNode('Shell', { role: 'Environment', size: [10, 8, 6], segments: 10 }),
    )); scenes.push(s);
    const robot = s.node('Robot'), drive = axis(robot);
    s.manager.register(robot, 'Robot'); s.manager.register(s.node('Block'), 'Environment');
    s.manager.register(s.node('Shell'), 'Environment'); s.manager.update(DT);
    try {
      setMovingGapPruning(false);
      const unpruned = ok(checkPose(s.manager, robot, [drive], [0]));
      setMovingGapPruning(true);
      const pruned = ok(checkPose(s.manager, robot, [drive], [0]));
      // Shell's overlapping part box sorts first; Block wins the equal 2750 mm
      // final distance by original order, while Shell supplies the refined kind.
      expect(unpruned.minGapMovingMm).toBe(2750);
      expect(unpruned.minGapMovingKind).toBe('triangle-box-lower-bound');
      const block = s.manager.bodies.find(b => b.root === s.node('Block'))!;
      expect(unpruned.nearestMoving?.b).toBe(block.label || block.key);
      expect(pruned.minGapMovingMm).toBe(unpruned.minGapMovingMm);
      expect(pruned.minGapMovingKind).toBe(unpruned.minGapMovingKind);
      expect(pruned.nearestMoving).toEqual(unpruned.nearestMoving);
    } finally { setMovingGapPruning(true); }
  });

  it('does not turn a pruned refined pair into a false zero tie', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', mover: true, size: [1, 0.75, 0.5], pos: [1, 0, 0] }),
      bodyNode('Large', { role: 'Environment', size: [12, 12, 12], segments: 14 }),
      bodyNode('Shell', { role: 'Environment', size: [10, 8, 6], segments: 10 }),
    )); scenes.push(s);
    const robot = s.node('Robot'), drive = axis(robot);
    s.manager.register(robot, 'Robot'); s.manager.register(s.node('Large'), 'Environment');
    s.manager.register(s.node('Shell'), 'Environment'); s.manager.update(DT);
    try {
      setMovingGapPruning(false);
      const unpruned = ok(checkPose(s.manager, robot, [drive], [0]));
      setMovingGapPruning(true); resetMovingGapStats();
      const pruned = ok(checkPose(s.manager, robot, [drive], [0]));
      // Large supplies G = 0 without refinement. Shell's triangles are all farther
      // away, so its seeded bound must not count as a refined minimizing distance.
      expect(unpruned).toMatchObject({ collided: false, minGapMovingMm: 0, minGapMovingKind: 'box-lower-bound' });
      expect(pruned.minGapMovingMm).toBe(unpruned.minGapMovingMm);
      expect(pruned.minGapMovingKind).toBe(unpruned.minGapMovingKind);
      expect(pruned.nearestMoving).toEqual(unpruned.nearestMoving);
      expect(getMovingGapStats().pairsRefined).toBeGreaterThan(0);
      expect(getMovingGapStats().clustersSkipped).toBeGreaterThan(0);
    } finally { setMovingGapPruning(true); }
  });

  it('keeps the part-box bound for counters above the triangle limit', async () => {
    const s = await hollowFixture(14);
    const parts = s.manager.bodies.find(b => b.root === s.node('Shell'))!.parts;
    expect(parts.every(p => p.triangles > MOVING_GAP_MAX_TRIANGLES)).toBe(true);
    expect(s.probe(37)).toMatchObject({ collided: false, minGapMm: 0, minGapMovingMm: 0, minGapMovingKind: 'box-lower-bound' });
    expect(getMovingGapStats().pairsRefined).toBe(0);
  });

  it('uses the kind of minimizing pairs, including refined ties in either order', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', mover: true }),
      bodyNode('Large', { role: 'Environment', mover: true, at: [3, 0, 0], segments: 14 }),
      bodyNode('Small', { role: 'Environment', mover: true, at: [-3, 0, 0] }),
    )); scenes.push(s);
    const robot = s.node('Robot'), drive = axis(robot);
    const large = s.node('Large'), small = s.node('Small');
    s.manager.register(robot, 'Robot');
    for (const order of [[large, small], [small, large]]) {
      for (const node of order) s.manager.register(node, 'Environment');
      s.manager.update(DT);
      expect(ok(checkPose(s.manager, robot, [drive], [0]))).toMatchObject({
        collided: false, minGapMovingMm: 2000, minGapMovingKind: 'triangle-box-lower-bound',
      });
      for (const node of order) s.manager.unregister(node);
    }
    s.manager.register(large, 'Environment'); s.manager.register(small, 'Environment'); s.manager.update(DT);
    small.position.x = -4;
    // Refining a farther pair must not label the unrefined minimum as refined.
    expect(ok(checkPose(s.manager, robot, [drive], [0]))).toMatchObject({
      minGapMovingMm: 2000, minGapMovingKind: 'box-lower-bound',
    });
  });
});
