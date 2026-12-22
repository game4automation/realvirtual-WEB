// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { bakeCollisionScene, bodyNode, plainGroup, type BakedCollisionScene } from './collision-fixture';
import { checkPath } from '../src/plugins/mcp-bridge/rv-mcp-robot-check';
import { sampleSegment, type PathSamplingParams } from '../src/core/engine/rv-collision-path-sampling';
import { capturePoseRadii, checkPose, readWorldMatrix } from '../src/core/engine/rv-collision-pose-check';
import { currentDriveAngles } from '../src/core/engine/rv-ik-authoring';
import { solveRobotToWorldPoseProbe } from '../src/core/engine/rv-ik-probe';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { ikSolverRegistry, type IKSolverProvider } from '../src/core/engine/rv-ik-solver';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerRobotDocument, registerRobotNode, robotRef } from './helpers/robot-document';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { createIkCommandDescriptors, McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { queryValue } from './helpers/query-value';
import { __resetCollisionAlertStore } from '../src/core/hmi/collision-alert-store';

vi.mock('../src/core/engine/rv-collision-pose-check', { spy: true });
vi.mock('../src/core/engine/rv-collision-path-sampling', { spy: true });
vi.mock('../src/core/engine/rv-ik-authoring', { spy: true });
vi.mock('../src/core/engine/rv-ik-probe', { spy: true });

const DT = 0.02, RAD = Math.PI / 180;
/** Slerp/compose/decompose and angleTo (2*acos near 1) lose up to ~3e-8 rad in double precision; 1e-6 is 4 orders below any real deviation. */
const ANGLE_TOL = 1e-6;
const disposers: (() => void)[] = [];

/** Exact inverse of the fixture's two planar links, with optional vertical travel. */
function fixtureSolver(): IKSolverProvider {
  const solve = (pos: number[], quat: number[], serial: boolean) => {
    const cos = (pos[0] ** 2 + pos[2] ** 2 - 2) / 2;
    if (Math.abs(cos) > 1 + 1e-10 || (!serial && Math.abs(pos[1]) > 1e-8)) return [];
    const b = Math.acos(Math.max(-1, Math.min(1, cos)));
    const a = Math.atan2(-pos[2], pos[0]) - Math.atan2(Math.sin(b), 1 + Math.cos(b));
    const yaw = 2 * Math.atan2(quat[1], quat[3]);
    // The fixture TCP sits on the last axis, so a nonzero last joint would move it: the 6-axis inverse
    // keeps that joint at zero and is exact in position (orientation is not controlled).
    return [{ reachable: true, angles: serial
      ? [a / RAD, b / RAD, pos[1] * 1000, (yaw - a - b) / RAD]
      : [a / RAD, b / RAD, 0, 0, 0, 0] }];
  };
  return { tier: 'pro', maxRobots: 8, canBlend: true, solvePieper: () => [],
    solveCobot: (_chain, pos, quat) => solve(pos, quat, false),
    solveChain: (_chain, pos, quat) => solve(pos, quat, true) };
}

function placeAtWorld(node: Object3D, world: Matrix4): void {
  if (!node.matrixWorldAutoUpdate) { node.matrixWorld.copy(world); return; }
  const local = node.parent ? readWorldMatrix(node.parent).invert().multiply(world) : world;
  local.decompose(node.position, node.quaternion, node.scale);
  node.matrix.copy(local); node.matrixWorld.copy(world);
}

/** Baked geometry plus real drive/robot/path components; no private library asset. */
async function fixture(opts: { near?: boolean; obstacleDeg?: number; serial?: boolean; poses?: number[][] } = {}) {
  const count = opts.serial ? 4 : 6;
  const obstacleAngle = (opts.obstacleDeg ?? 1) * RAD;
  let arm = bodyNode('TCP', { noMesh: true, mover: true, at: [1, 0, 0] });
  for (let i = count - 1; i >= 0; i--) arm = bodyNode(`A${i}`, {
    mover: true, noMesh: i !== 0, at: [i === 1 ? 1 : 0, 0, 0],
    pos: [1, 0, 0], size: [0.012, 0.02, 0.012],
  }, arm);
  const s = await bakeCollisionScene(plainGroup('Asset',
    bodyNode('Robot', { mover: true, noMesh: true, role: 'Robot' }, arm),
    bodyNode('Block', { mover: true, role: 'Environment', size: [0.012, 0.02, 0.012],
      at: opts.near || opts.obstacleDeg !== undefined ? [Math.cos(obstacleAngle), 0.003, -Math.sin(obstacleAngle)] : [4, 0, 0] }),
  ));
  const registry = new NodeRegistry(), store = new SignalStore(), root = s.node('Robot');
  const pathNode = new Object3D(); pathNode.name = 'Path'; root.add(pathNode);
  registerRobotDocument(registry, s.scene);
  const pathOf = (node: Object3D) => registry.getPathForNode(node)!;
  const drives = Array.from({ length: count }, (_, i) => {
    const drive = new RVDrive(s.node(`A${i}`));
    drive.Direction = opts.serial && i === 2 ? DriveDirection.LinearY : DriveDirection.RotationY;
    drive.ReverseDirection = drive.Direction === DriveDirection.RotationY;
    drive.UseLimits = false; drive.initDrive(); registry.register('Drive', pathOf(drive.node), drive);
    return drive;
  });
  root.userData.realvirtual.RobotIK = { Axis: drives.map(d => robotRef(registry, d.node, 'realvirtual.Drive')),
    TCP: { address: registry.getAddressForNode(s.node('TCP'))! },
    a1: 0, a2: 0, b: 0, c1: 0, c2: 1, c3: 1, c4: 0 };
  const context = { registry, signalStore: store, scene: s.scene, root: s.template, expectSceneReady: true } as ComponentContext;
  const robot = new RVRobotIK(root); robot.WristType = 'NonSpherical';
  registry.register('RobotIK', pathOf(root), robot); robot.init(context);
  const path = new RVIKPath(pathNode); registry.register('IKPath', pathOf(pathNode), path);
  pathNode.userData.realvirtual.IKPath = {}; path.init(context);
  const poses = opts.poses ?? [0, 8].map(a => opts.serial ? [a, 60, 0, 0] : [a, 60, 0, 0, 0, 0]);
  poses.forEach((axes, i) => {
    const node = new Object3D(); node.name = `T${i}`; pathNode.add(node);
    registerRobotNode(registry, node, `collision-target-${i}`);
    const target = new RVIKTarget(node); target.AxisPos = [...axes]; target.InterpolationToTarget = 'PointToPoint';
    target.LinearSpeedToTarget = 1000; target.LinearAcceleration = 1000000;
    const fk = chainFk(robot.getJointChain()!, axes).tcp;
    placeAtWorld(node, new Matrix4().compose(new Vector3(...fk.pos), new Quaternion(...fk.quat), new Vector3(1, 1, 1))
      .premultiply(readWorldMatrix(root)));
    registry.register('IKTarget', pathOf(node), target); path.insertTarget(i, target);
  });
  s.manager.register(root, 'Robot'); s.manager.register(s.node('Block'), 'Environment'); s.manager.update(DT);
  ikSolverRegistry.register(fixtureSolver()); ikSolverRegistry.resetLiveSolveClaims();
  const viewer = { registry, scene: s.scene, currentModelRoot: s.scene, loop: { fixedTimeStep: DT }, collisionManager: s.manager } as unknown as RVViewer;
  const tools = new McpRobotTools(() => viewer);
  disposers.push(() => { path.dispose(); robot.dispose(); s.manager.dispose(); });
  const run = (params: PathSamplingParams = {}) => checkPath(path, DT, { manager: s.manager, otherRobotNodes: [], ...params }).collision!;
  return { ...s, robot, drives, path, run, registry, viewer, tools };
}

function nodeSnapshot(root: Object3D) {
  const rows: unknown[] = [];
  root.traverse(node => rows.push({ uuid: node.uuid, parent: node.parent?.uuid,
    matrix: [...node.matrix.elements], world: [...node.matrixWorld.elements],
    position: node.position.toArray(), quaternion: node.quaternion.toArray(), scale: node.scale.toArray(),
    needsUpdate: node.matrixWorldNeedsUpdate, localAuto: node.matrixAutoUpdate, worldAuto: node.matrixWorldAutoUpdate }));
  return rows;
}

function managerSnapshot(s: BakedCollisionScene) {
  const m = s.manager;
  return { generation: m.generation, dirty: m.isDirty, counters: { ...m.counters },
    active: [...m.activePairs], highlights: [...s.highlight.calls],
    pairs: m.pairs.map(p => m.pairStateOf(m.bodies[p.i].key, m.bodies[p.j].key)),
    parts: m.bodies.map(b => b.parts.map(p => ({ world: [...p.world], last: [...p.lastMatrix],
      box: [p.worldBox.min.toArray(), p.worldBox.max.toArray()], moved: p.moved, visible: p.visible }))) };
}

beforeEach(() => { vi.clearAllMocks(); __resetCollisionAlertStore(); });
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});

describe('pure adaptive segment schedule', () => {
  it('counts double-step coarse samples and changes counts with the fine step', () => {
    const evaluate = () => ({ collided: false, minGapMm: 0, minGapMovingMm: 60 });
    const a = sampleSegment(Math.ceil(8 / 2), t => t, evaluate, 200, () => 100);
    const b = sampleSegment(Math.ceil(8 / 1), t => t, evaluate, 200, () => 100);
    // n=4: coarse 0,2,4; n=8: coarse 0,2,4,6,8. In every interval 60+60=120>100: no refinement.
    expect(a).toMatchObject({ samples: 3, samplesCoarse: 3, samplesRefined: 0 });
    expect(b).toMatchObject({ samples: 5, samplesCoarse: 5, samplesRefined: 0 });
    expect(a.entries.map(e => e.t)).toEqual([0, 0.5, 1]);
  });

  it('caps poses, includes both endpoints and refines only reachable intervals', () => {
    const capped = sampleSegment(100, t => t, () => ({ collided: false, minGapMm: 0, minGapMovingMm: 0 }), 4, () => 100);
    // Cap gives n=3: coarse 0,2,3 and only interval i=1; 0+0<=100 adds one fine sample.
    expect(capped).toMatchObject({ n: 3, capped: true, samples: 4, samplesCoarse: 3, samplesRefined: 1 });
    expect(capped.entries.map(e => e.t)).toEqual([0, 1 / 3, 2 / 3, 1]);
    const local = sampleSegment(8, t => t, t => ({ collided: false, minGapMm: 0, minGapMovingMm: t === 0.5 ? 40 : 60 }), 200, () => 100);
    // n=8: only intervals i=3,5 have 40+60=100; i=1,7 have 60+60=120>100.
    expect(local.entries.map(e => e.index)).toEqual([0, 2, 3, 4, 5, 6, 8]);
    expect(local.samplesRefined).toBe(2);
  });

  it('refines equality, but skips intervals whose endpoint gaps sum to more than travel', () => {
    const evaluate = () => ({ collided: false, minGapMm: 0, minGapMovingMm: 60 });
    // n=2: coarse 0,2; the single fine index is 1. Equality must refine.
    expect(sampleSegment(2, t => t, evaluate, 200, () => 119).samplesRefined).toBe(0);
    expect(sampleSegment(2, t => t, evaluate, 200, () => 120).samplesRefined).toBe(1);
  });

  it('finds a hit between coarse poses with both end gaps greater than the old threshold', () => {
    const evaluate = (t: number) => ({ collided: t === 0.5, minGapMm: t === 0.5 ? 0 : 60,
      minGapMovingMm: t === 0.5 ? 0 : 60 });
    const sampled = sampleSegment(2, t => t, evaluate, 200, () => 130);
    // n=2: 60+60=120<=130 adds index 1, the only collided pose.
    expect(sampled).toMatchObject({ samplesCoarse: 2, samplesRefined: 1 });
    expect(sampled.entries.filter(e => e.result.collided).map(e => e.index)).toEqual([1]);
    // The old gap<50 condition is false at BOTH coarse ends, so it misses this hit.
    expect([evaluate(0), evaluate(1)].every(p => !(p.minGapMm < 50))).toBe(true);
  });

  it('refines every interval without travel, even with null gaps', () => {
    const sampled = sampleSegment(8, t => t, () => ({ collided: false, minGapMm: 1000, minGapMovingMm: null }));
    // n=8: five coarse poses plus every odd index 1,3,5,7 = nine samples.
    expect(sampled).toMatchObject({ samples: 9, samplesCoarse: 5, samplesRefined: 4 });
  });

  it('skips a null gap on either side with travel, unless either endpoint collided', () => {
    for (const nullAt of [0, 1]) for (const collidedAt of [undefined, 0, 1]) {
      const sampled = sampleSegment(2, t => t, t => ({ collided: t === collidedAt, minGapMm: 0,
        minGapMovingMm: t === nullAt ? null : 0 }), 200, () => Infinity);
      // n=2: one interval; null cannot flag it even against Infinity, but either hit does.
      expect(sampled.samplesRefined).toBe(collidedAt === undefined ? 0 : 1);
    }
  });

  it('hands travel the stored pose objects: one radii lookup per coarse pose for a fresh-array-per-call caller', () => {
    const radii = new WeakMap<number[], number>();
    let lookups = 0;
    const radiiOf = (pose: number[]) => { if (!radii.has(pose)) { lookups++; radii.set(pose, 1); } return radii.get(pose)!; };
    // poseAt builds a NEW array on every call, like the motion probe's axesAt.
    const sampled = sampleSegment(8, t => [t * 10], () => ({ collided: false, minGapMm: 0, minGapMovingMm: 1 }), 200,
      (a, b) => radiiOf(a) + radiiOf(b) + 1000);
    // n=8: coarse 0,2,4,6,8 = 5 poses; the 4 intervals reuse each shared coarse pose, so 5 lookups (not 8),
    // and the 4 refined poses are never looked up. In general floor(n/2)+1 (+1 when n is odd).
    expect(sampled).toMatchObject({ samplesCoarse: 5, samplesRefined: 4 });
    expect(lookups).toBe(5);
  });

  it('never passes a missing pose to travel and marks the failure as before', () => {
    const travel = vi.fn((a: number, b: number) => {
      if (a === null || b === null || a === undefined || b === undefined) throw new Error('travel saw a missing pose');
      return 1000;
    });
    // n=4: coarse 0,2,4 (t=0, .5, 1); the pose at t=0.5 is missing, so the schedule stops there
    // with failedIndex 2 before any interval is judged: travel is never called.
    const failed = sampleSegment(4, t => t === 0.5 ? null : t, () => ({ collided: false, minGapMm: 0, minGapMovingMm: 10 }), 200, travel);
    expect(failed.failedIndex).toBe(2);
    expect(failed).toMatchObject({ samples: 1, samplesCoarse: 1, samplesRefined: 0 });
    expect(travel).not.toHaveBeenCalled();
    // A missing FINE pose (t=0.25) stops the refinement: travel only saw the two real coarse poses.
    const fine = sampleSegment(4, t => t === 0.25 ? null : t, () => ({ collided: false, minGapMm: 0, minGapMovingMm: 10 }), 200, travel);
    expect(fine.failedIndex).toBe(1);
    for (const call of travel.mock.calls) expect(call.every(p => typeof p === 'number')).toBe(true);
  });

  it('uses the nearest sampled neighbour with deterministic ties', () => {
    const neighbours: [number, number | undefined][] = [];
    sampleSegment(4, (t, neighbour?: number) => { neighbours.push([t, neighbour]); return t; },
      () => ({ collided: false, minGapMm: 0, minGapMovingMm: 0 }));
    expect(neighbours).toEqual([[0, undefined], [0.5, 0], [1, 0.5], [0.25, 0], [0.75, 0.5]]);
  });
});

describe('ik.path.check adaptive collision sampling', () => {
  it('captures candidate-pose corner radii in metres, with zero for empty and linear axes', async () => {
    const s = await fixture({ serial: true });
    const zero = capturePoseRadii(s.manager, s.robot.node, s.drives, [0, 60, 0, 0]);
    // Only A0 carries a 12 mm-wide box at x=1 m: its far corner is (1.006, y, 0.006).
    expect(zero![0]).toBeCloseTo(Math.hypot(1.006, 0.006), 6);
    expect(zero!.slice(1)).toEqual([0, 0, 0]);
    // At 45 degrees the world AABB's far corner has |x|=|z|=(1+0.012)/sqrt(2).
    const rotated = capturePoseRadii(s.manager, s.robot.node, s.drives, [45, 60, 0, 0]);
    expect(rotated![0]).toBeCloseTo(1.012, 6);
    // Rotate the entire rig: the axis line must rotate too; stale scene matrices stay untouched.
    s.robot.node.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
    const nodes = nodeSnapshot(s.scene), manager = managerSnapshot(s);
    expect(capturePoseRadii(s.manager, s.robot.node, s.drives, [0, 60, 0, 0])![0]).toBeCloseTo(zero![0], 6);
    expect(nodeSnapshot(s.scene)).toEqual(nodes); expect(managerSnapshot(s)).toEqual(manager);
  });

  it('returns null radii for a dirty manager or missing role and names axes with missing metadata', async () => {
    const s = await fixture();
    const axis = s.drives[0];
    const incomplete = { node: axis.node, computePoseTransform: axis.computePoseTransform.bind(axis) };
    expect(() => capturePoseRadii(s.manager, s.robot.node, [incomplete], [0])).toThrow(axis.node.name);
    s.manager.unregister(s.robot.node); s.manager.update(DT);
    expect(capturePoseRadii(s.manager, s.robot.node, s.drives, s.path.targets[0].AxisPos)).toBeNull();
    s.manager.invalidate();
    expect(capturePoseRadii(s.manager, s.robot.node, s.drives, s.path.targets[0].AxisPos)).toBeNull();
  });

  it('checks a free path with exact counts, positive clearance and a closest sample', async () => {
    const s = await fixture(), result = s.run();
    // n=ceil(8/2)=4: coarse 0,2,4. Each 4-degree interval travels about 71 mm;
    // both endpoint gaps exceed 2.9 m, so no fine sample is needed (3 total).
    expect(result).toMatchObject({ checked: true, approximate: true,
      approximateReason: 'PTP ramps and LIN fallback are not reproduced; LIN refinement bounds use the solved coarse poses (approximation)',
      samples: 3, samplesCoarse: 3, samplesRefined: 0, hits: [],
      params: { sampleDeg: 2, sampleMm: 10, maxSamples: 200 }, minGapKind: 'box-lower-bound',
      segments: [{ index: 1, mode: 'ptp', checked: true, samples: 3 }] });
    expect(result.minGapMm).toBeGreaterThan(0); expect(result.ms).toBeGreaterThanOrEqual(0);
    expect(result.closest).toMatchObject({ segment: 1, t: expect.any(Number), axes: expect.any(Array),
      nearest: { a: expect.any(String), b: expect.any(String) }, basis: 'moving' });
    expect(result.segments[0].minGapMm).toBe(result.minGapMm);
    expect(result.minGapMovingMm).toBeGreaterThan(0);
    expect(result.segments[0].minGapMovingMm).toBe(result.minGapMovingMm);
    // closest.nearest is the moving pair of the closest sample itself, and it names the obstacle body.
    const at = checkPose(s.manager, s.robot.node, s.drives, result.closest!.axes);
    if (at.status !== 'ok') throw new Error('closest pose unavailable');
    expect(at.nearestMoving).toBeDefined();
    expect(JSON.stringify(at.nearestMoving)).toContain('Block');
    expect(result.closest!.nearest).toEqual(at.nearestMoving);
    // sampleDeg=1 gives n=8 and five coarse poses; smaller travel still skips all four intervals.
    expect(s.run({ sampleDeg: 1 })).toMatchObject({ samples: 5, samplesCoarse: 5, samplesRefined: 0 });
  });

  it('caps a segment and evaluates its exact stored endpoints', async () => {
    const s = await fixture(), result = s.run({ sampleDeg: 0.01, maxSamples: 4 });
    expect(result.segments[0]).toMatchObject({ checked: true, capped: true, samples: 3 });
    expect(result.segments[0].samples).toBeLessThanOrEqual(4);
    const axes = vi.mocked(checkPose).mock.calls.map(c => c[3]).filter(v => v !== null);
    expect(axes[0]).toEqual(s.path.targets[0].AxisPos);
    expect(axes.at(-1)).toEqual(s.path.targets[1].AxisPos);
  });

  it('finds a narrow collision missed by every coarse pose and reports the earliest hit', async () => {
    const s = await fixture({ near: true });
    // The overlap spans about 1.4 degrees: wider than one fine step, narrower than two.
    const coarse = [0, 2, 4, 6, 8].map(a => checkPose(s.manager, s.robot.node, s.drives, [a, 60, 0, 0, 0, 0]));
    expect(coarse.every(p => p.status === 'ok' && !p.collided)).toBe(true);
    expect(coarse.some(p => p.status === 'ok' && p.minGapMm !== null && p.minGapMm < 50)).toBe(true);
    const result = s.run({ sampleDeg: 1 });
    expect(result.checked).toBe(true); expect(result.samplesRefined).toBeGreaterThan(0);
    expect(result.samples).toBe(result.samplesCoarse + result.samplesRefined);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ segment: 1, t: 1 / 8, axes: [1, 60, 0, 0, 0, 0],
      pair: { a: expect.any(String), b: expect.any(String), roles: ['Robot', 'Environment'] } });
    expect(result.minGapMm).toBe(0); expect(result.closest?.t).toBe(1 / 8);
  });

  it('finds a scene collision between coarse poses whose moving gaps both exceed 50 mm', async () => {
    const s = await fixture({ obstacleDeg: 5, poses: [0, 10].map(a => [a, 60, 0, 0, 0, 0]) });
    const ends = s.path.targets.map(t => checkPose(s.manager, s.robot.node, s.drives, t.AxisPos));
    for (const end of ends) {
      expect(end).toMatchObject({ status: 'ok', collided: false });
      if (end.status !== 'ok') throw new Error('Fixture endpoint unavailable');
      expect(end.minGapMovingMm).toBeGreaterThan(50);
      // The old rule used minGapMm<50; neither coarse endpoint satisfies it.
      expect(end.minGapMm).toBeGreaterThan(50);
    }
    // n=ceil(10/5)=2: coarse at 0/10 degrees, travel about 176 mm, end gaps about 75+74 mm.
    // Their sum is below travel, so refine at 5 degrees and hit the 12 mm obstacle.
    const result = s.run({ sampleDeg: 5 });
    expect(result).toMatchObject({ checked: true, samples: 3, samplesCoarse: 2, samplesRefined: 1,
      minGapMovingMm: 0, closest: { t: 0.5, basis: 'moving' } });
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ t: 0.5, axes: [5, 60, 0, 0, 0, 0] });
  });

  it('finds as many segment hits as the same fixture path with full refinement and no travel callback', async () => {
    const actual = await vi.importActual<typeof import('../src/core/engine/rv-collision-path-sampling')>(
      '../src/core/engine/rv-collision-path-sampling');
    for (const near of [false, true]) {
      const s = await fixture({ near }), adaptive = s.run({ sampleDeg: 1 });
      // Keep checkPath's poses and evaluator, omitting only travel to force every fine sample.
      vi.mocked(sampleSegment).mockImplementationOnce((steps, poseAt, evaluate, maxSamples) =>
        actual.sampleSegment(steps, poseAt, evaluate, maxSamples));
      const full = s.run({ sampleDeg: 1 });
      // n=8: full refinement has coarse 0,2,4,6,8 and fine 1,3,5,7.
      expect(full).toMatchObject({ samples: 9, samplesCoarse: 5, samplesRefined: 4 });
      expect(adaptive.hits.length).toBeGreaterThanOrEqual(full.hits.length);
      expect(adaptive.hits).toEqual(full.hits);
    }
  });

  it('captures radii once per coarse pose array and never for fine poses', async () => {
    const s = await fixture({ near: true });
    vi.mocked(capturePoseRadii).mockClear(); vi.mocked(checkPose).mockClear();
    const result = s.run({ sampleDeg: 1 });
    const poses = vi.mocked(checkPose).mock.calls.map(call => call[3]).filter(p => p !== null);
    const coarse = new Set(poses.slice(0, result.samplesCoarse));
    const captured = vi.mocked(capturePoseRadii).mock.calls.map(call => call[3]);
    expect(result.samplesRefined).toBeGreaterThan(0);
    expect(captured).toHaveLength(result.samplesCoarse);
    expect(new Set(captured).size).toBe(captured.length);
    expect(captured.every(pose => coarse.has(pose))).toBe(true);
  });

  it('uses Infinity to refine when pose radii are unavailable', async () => {
    const s = await fixture();
    // n=4: coarse 0,2,4 and fine 1,3 since finite gaps <= Infinity.
    vi.mocked(capturePoseRadii).withImplementation(() => null, () => {
      expect(s.run()).toMatchObject({ samples: 5, samplesCoarse: 3, samplesRefined: 2 });
    });
  });

  it('aggregates moving gaps and chooses closest by them while preserving the legacy gap', async () => {
    const s = await fixture({ poses: [0, 4, 8].map(a => [a, 60, 0, 0, 0, 0]) });
    const actual = await vi.importActual<typeof import('../src/core/engine/rv-collision-pose-check')>(
      '../src/core/engine/rv-collision-pose-check');
    vi.mocked(checkPose).withImplementation((manager, robot, axes, values, others) => {
      const pose = actual.checkPose(manager, robot, axes, values, others);
      if (pose.status !== 'ok' || !values) return pose;
      // Legacy distance ties at 2 mm; moving distance first reaches its 60 mm minimum at axis0=4.
      return { ...pose, minGapMm: 2, minGapMovingMm: values[0] < 4 ? 100 : 60 };
    }, () => {
      const result = s.run();
      expect(result.minGapMm).toBe(2);
      expect(result.segments.map(seg => seg.minGapMm)).toEqual([2, 2]);
      expect(result.segments.map(seg => seg.minGapMovingMm)).toEqual([60, 60]);
      expect(result.minGapMovingMm).toBe(Math.min(...result.segments.map(seg => seg.minGapMovingMm!)));
      expect(result.closest).toMatchObject({ segment: 1, t: 1, axes: [4, 60, 0, 0, 0, 0], basis: 'moving' });
    });
  });

  for (const serial of [false, true]) it(`preserves stale transforms, drive state, manager state and solve claims (serial=${serial})`, async () => {
    const s = await fixture({ serial });
    s.robot.node.position.x += 0.123;
    const nodes = nodeSnapshot(s.scene), manager = managerSnapshot(s), angles = currentDriveAngles(s.robot);
    const driveState = s.drives.map(d => ({ position: d.currentPosition, overwrite: d.positionOverwrite }));
    expect(ikSolverRegistry.claimLiveSolve('another-robot')).toBe(true);
    const claim = ikSolverRegistry.hasLiveSolveClaim(s.robot.node.uuid);
    const sampled = s.run();
    expect(sampled.checked).toBe(true); expect(sampled.samples).toBeGreaterThan(0);
    expect(nodeSnapshot(s.scene)).toEqual(nodes); expect(managerSnapshot(s)).toEqual(manager);
    expect(currentDriveAngles(s.robot)).toEqual(angles);
    expect(s.drives.map(d => ({ position: d.currentPosition, overwrite: d.positionOverwrite }))).toEqual(driveState);
    expect(ikSolverRegistry.hasLiveSolveClaim(s.robot.node.uuid)).toBe(claim);
    expect(ikSolverRegistry.hasLiveSolveClaim('another-robot')).toBe(true);
  });

  it('is deterministic apart from timing', async () => {
    const s = await fixture({ near: true });
    const { ms: _a, ...a } = s.run({ sampleDeg: 1 });
    const { ms: _b, ...b } = s.run({ sampleDeg: 1 });
    expect(a).toEqual(b);
  });

  it('explains missing roles or a manager without sampling', async () => {
    const s = await fixture(); expect(s.run().checked).toBe(true);
    s.manager.unregister(s.robot.node); s.manager.update(DT); vi.mocked(checkPose).mockClear();
    expect(s.run()).toMatchObject({ checked: false, kind: 'no-role', reason: expect.stringContaining('collision.watch'),
      samples: 0, segments: [] });
    expect(vi.mocked(checkPose).mock.calls.every(c => c[3] === null)).toBe(true);
    expect(checkPath(s.path, DT).collision).toMatchObject({ checked: false, reason: 'No collision manager available', samples: 0 });
  });

  it('reports a dirty manager as not ready without evaluating joint samples', async () => {
    const s = await fixture(); s.manager.invalidate(); vi.mocked(checkPose).mockClear();
    const expected = checkPose(s.manager, s.robot.node, s.drives, null);
    if (expected.status === 'ok') throw new Error('Dirty fixture manager unexpectedly ready');
    expect(s.run()).toMatchObject({ checked: false, kind: 'not-ready', reason: expected.hint, samples: 0, segments: [] });
    expect(vi.mocked(checkPose).mock.calls.every(c => c[3] === null)).toBe(true);
  });

  it('marks unresolved endpoints partial and still checks later segments', async () => {
    const s = await fixture({ poses: [0, 2, 4, 6].map(a => [a, 60, 0, 0, 0, 0]) });
    // Out of reach in WORLD terms: the check reads fresh worlds, so move the local pose (and the frozen copy).
    const far = s.path.targets[0].node;
    placeAtWorld(far, new Matrix4().makeTranslation(100, 100, 100));
    readWorldMatrix(far).elements.slice(12, 15).forEach(v => expect(v).toBeCloseTo(100, 6));
    const refused = solveRobotToWorldPoseProbe(s.robot, readWorldMatrix(s.robot.node), readWorldMatrix(far), s.path.targets[0].AxisPos);
    expect(refused.reachable).toBe(false);
    const result = s.run();
    expect(result.checked).toBe('partial');
    expect(result.segments.map(seg => seg.checked)).toEqual([false, true, true]);
    expect(result.segments[0]).toMatchObject({ index: 1, samples: 0, reason: expect.any(String) });
    s.path.targets[2].AxisPos = [];
    // No stored angles is still sampleable when the endpoint solver resolves it.
    expect(s.run().segments[1].checked).toBe(true);
    ikSolverRegistry.register(null);
    expect(s.run().segments[1]).toMatchObject({ checked: false, samples: 0, reason: expect.any(String) });
  });

  it('computes the fine step from the given sampleDeg and refuses invalid MCP arguments', async () => {
    const s = await fixture();
    expect(s.run({ sampleDeg: 5 })).toMatchObject({ params: { sampleDeg: 5 }, samples: 2, samplesCoarse: 2 });
    expect(s.run({ sampleDeg: 0.5 }).samplesCoarse).toBe(9);
    const pathPath = s.registry.getPathForNode(s.path.node) ?? undefined;
    for (const bad of [{ sampleDeg: 0 }, { sampleDeg: -1 }, { sampleMm: NaN }, { sampleMm: Infinity }, { maxSamples: 1 }, { maxSamples: 2.5 }, { sampleDeg: '2' }]) {
      const result = s.tools.queryCheckPath(pathPath, bad as never);
      expect(result.error, JSON.stringify(bad)).toEqual(expect.stringContaining(Object.keys(bad)[0]));
      expect(result.collision).toBeUndefined();
    }
    expect(s.tools.queryCheckPath(pathPath, { sampleDeg: 5, maxSamples: 2 }).error).toBeUndefined();
  });

  it('solves against fresh target worlds when the robot moved without a matrix update', async () => {
    const s = await fixture({ serial: true });
    s.robot.node.position.x += 0.123;
    const result = s.run();
    expect(result.checked).toBe(true);
    expect(result.segments.every(seg => seg.checked)).toBe(true);
  });

  it('uses defaults for invalid parameters and millimetres for a linear axis', async () => {
    const s = await fixture({ serial: true, poses: [[0, 60, 0, 0], [0, 60, 80, 0]] });
    const invalid = s.run({ sampleDeg: NaN, sampleMm: -1, maxSamples: 1.5 });
    expect(invalid.params).toEqual({ sampleDeg: 2, sampleMm: 10, maxSamples: 200 });
    expect(invalid.samplesCoarse).toBe(5);
    expect(s.run({ sampleMm: 20 }).samplesCoarse).toBe(3);
    for (const value of [0, -1, Infinity, NaN]) {
      expect(s.run({ sampleDeg: value, sampleMm: value, maxSamples: value }).params)
        .toEqual({ sampleDeg: 2, sampleMm: 10, maxSamples: 200 });
    }
  });

  it('checks one target as one pose and reports null clearance with no obstacles', async () => {
    const s = await fixture({ poses: [[0, 60, 0, 0, 0, 0]] });
    s.manager.unregister(s.node('Block')); s.manager.update(DT);
    expect(s.run()).toMatchObject({ checked: true, samples: 1, samplesCoarse: 1, samplesRefined: 0,
      hits: [], minGapMm: null, minGapKind: 'no-obstacles', minGapMovingMm: null,
      segments: [{ index: 0, mode: 'pose', checked: true, samples: 1, minGapMm: null, minGapMovingMm: null }] });
    expect(s.run().closest).toBeUndefined();
    const lone = checkPose(s.manager, s.robot.node, s.drives, [0, 60, 0, 0, 0, 0]);
    expect(lone).toMatchObject({ status: 'ok', minGapMovingMm: null });
    expect('nearestMoving' in lone).toBe(false);
  });

  it('samples LIN along the Cartesian chord with probe solves and nearest-neighbour seeds', async () => {
    const s = await fixture({ poses: [[0, 60, 0, 0, 0, 0], [20, 20, 0, 0, 0, 0]] });
    s.path.targets[1].InterpolationToTarget = 'Linear';
    const result = s.run({ sampleMm: 25, sampleDeg: 2 });
    expect(result.checked).toBe(true); expect(result.segments[0].mode).toBe('lin');
    const start = new Vector3().setFromMatrixPosition(s.path.targets[0].node.matrixWorld);
    const end = new Vector3().setFromMatrixPosition(s.path.targets[1].node.matrixWorld);
    const q0 = new Quaternion(), q1 = new Quaternion();
    s.path.targets[0].node.matrixWorld.decompose(new Vector3(), q0, new Vector3());
    s.path.targets[1].node.matrixWorld.decompose(new Vector3(), q1, new Vector3());
    const n = Math.max(Math.ceil(start.distanceTo(end) * 1000 / 25), Math.ceil(q0.angleTo(q1) / RAD / 2));
    expect(result.samplesCoarse).toBe(Math.floor(n / 2) + 1 + n % 2);
    expect(result.samplesRefined).toBe(0);
    const poses = vi.mocked(checkPose).mock.calls.map(c => c[3]).filter(v => v !== null);
    expect(poses.length).toBe(result.samples);
    // Chord positions are in the world frame; FK is in the robot frame.
    const base = readWorldMatrix(s.robot.node);
    poses.forEach((axes, i) => {
      const t = i === poses.length - 1 ? 1 : i * 2 / n;
      const fk = chainFk(s.robot.getJointChain()!, axes!).tcp;
      const world = new Vector3(...fk.pos).applyMatrix4(base);
      // The fixture inverse is analytic, so FK reproduces the requested position to rounding.
      expect(world.distanceTo(new Vector3().lerpVectors(start, end, t))).toBeLessThan(1e-9);
    });
    const probes = vi.mocked(solveRobotToWorldPoseProbe).mock.calls.slice(2);
    expect(probes).toHaveLength(result.samples - 2);
    probes.forEach((call, i) => {
      expect(call[3]).toEqual(poses[i]);
      // The product asks the solver for exactly the Cartesian chord pose (position and slerped orientation).
      const t = (i + 1) * 2 / n, p = new Vector3(), q = new Quaternion();
      call[2].decompose(p, q, new Vector3());
      expect(p.distanceTo(new Vector3().lerpVectors(start, end, t))).toBeLessThan(1e-9);
      expect(q.angleTo(q0.clone().slerp(q1, t))).toBeLessThan(ANGLE_TOL);
    });
    const midpoint = s.path.targets[0].AxisPos.map((a, i) => (a + s.path.targets[1].AxisPos[i]) / 2);
    expect(new Vector3(...chainFk(s.robot.getJointChain()!, midpoint).tcp.pos).distanceTo(start.clone().lerp(end, 0.5))).toBeGreaterThan(0.001);
  });

  it('marks an unreachable LIN interior partial without losing other segments', async () => {
    const s = await fixture({ poses: [[0, 60, 0, 0, 0, 0], [20, 20, 0, 0, 0, 0], [22, 20, 0, 0, 0, 0]] });
    s.path.targets[1].InterpolationToTarget = 'Linear';
    const provider = fixtureSolver(), solve = provider.solveCobot!;
    const ends = s.path.targets.map(t => new Vector3().setFromMatrixPosition(t.node.matrixWorld));
    provider.solveCobot = (chain, pos, quat, opts) => ends.some(p => p.distanceTo(new Vector3(...pos)) < 1e-8)
      ? solve(chain, pos, quat, opts) : [];
    ikSolverRegistry.register(provider);
    const result = s.run({ sampleMm: 25 });
    expect(result.checked).toBe('partial');
    expect(result.segments[0]).toMatchObject({ index: 1, mode: 'lin', checked: false, reason: expect.any(String) });
    expect(result.segments[1]).toMatchObject({ index: 2, mode: 'ptp', checked: true });
  });

  it('starts the following PTP segment at the predicted LIN arrival angles', async () => {
    const s = await fixture({ poses: [
      [0, 60, 0, 0, 0, 0], [20, 20, 10, 0, 0, -10], [22, 20, 0, 0, 0, 0],
    ] });
    s.path.targets[1].InterpolationToTarget = 'Linear';
    const checked = checkPath(s.path, DT, { manager: s.manager, otherRobotNodes: [], sampleMm: 25 });
    expect(checked.targets![1].linSegment!.runtimePrediction.mode).toBe('lin');
    expect(checked.collision!.checked).toBe(true);
    const poses = vi.mocked(checkPose).mock.calls.map(c => c[3]).filter(v => v !== null);
    const arrival = poses[checked.collision!.segments[0].samples]!;
    expect(arrival[0]).toBeCloseTo(20, 8); expect(arrival[1]).toBeCloseTo(20, 8);
    expect(arrival.slice(2, 5)).toEqual([0, 0, 0]); expect(arrival[5]).toBeCloseTo(0, 8);
    expect(arrival).not.toEqual(s.path.targets[1].AxisPos);
  });

  it('passes all sampling parameters through the read-only MCP descriptor', async () => {
    const s = await fixture();
    const descriptor = createIkCommandDescriptors().find(d => d.id === 'ik.path.check')!;
    expect(descriptor).toMatchObject({ readOnly: true, macro: false,
      argsSchema: { pathPath: 'string', sampleDeg: 'number', sampleMm: 'number', maxSamples: 'number' } });
    const result = JSON.parse(await queryValue(s.viewer, 'ik.path.check', {
      pathPath: s.registry.getPathForNode(s.path.node), sampleDeg: 1, sampleMm: 15, maxSamples: 4,
    }));
    expect(result.collision).toMatchObject({ checked: true, params: { sampleDeg: 1, sampleMm: 15, maxSamples: 4 },
      segments: [{ capped: true, samples: 3 }] });
    expect(ikSolverRegistry.hasLiveSolveClaim(s.robot.node.uuid)).toBe(false);
  });
});
