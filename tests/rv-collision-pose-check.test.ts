// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Box3, BoxGeometry, InstancedMesh, Matrix4, MeshBasicMaterial, Object3D, Quaternion, Vector3 } from 'three';
import { checkPose, readWorldMatrix, type PoseAxis, type PoseCheckResult } from '../src/core/engine/rv-collision-pose-check';
import { checkPose as legacyCheckPose } from './helpers/rv-collision-pose-check-legacy';
import { RVCollisionManager, type BodyPart, type CollisionMU } from '../src/core/engine/rv-collision-manager';
import { partsOverlapBruteForce } from '../src/core/engine/rv-collision-narrowphase';
import { touchEpsFor } from '../src/core/engine/rv-collision-tri-tri';
import { __resetCollisionAlertStore } from '../src/core/hmi/collision-alert-store';
import { bakeCollisionScene, bodyNode, FakeMU, plainGroup, type BakedCollisionScene } from './collision-fixture';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { applyAnglesToDrives, currentDriveAngles, solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { solveRobotToWorldPoseProbe } from '../src/core/engine/rv-ik-probe';
import { ikSolverRegistry, type IKSolverProvider } from '../src/core/engine/rv-ik-solver';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { devAssetAvailable } from './fixtures/dev-asset-available';

const Y = new Vector3(0, 1, 0);
const DT = 1 / 60;
const scenes: BakedCollisionScene[] = [];

function axis(node: Object3D): PoseAxis {
  const base = node.position.clone();
  return { node, computePoseTransform(value, p, q) { p.copy(base); q.setFromAxisAngle(Y, value * Math.PI / 180); return true; } };
}

/**
 * Put a target node at a WORLD pose. A baked scene freezes provably static nodes
 * (`matrixWorldAutoUpdate = false`, `matrixAutoUpdate = false`): there `matrixWorld` is the
 * authoritative pose and a local position edit changes nothing, exactly as in the render.
 */
function placeAtWorld(node: Object3D, world: Matrix4): void {
  if (node.matrixWorldAutoUpdate === false) { node.matrixWorld.copy(world); return; }
  const local = readWorldMatrix(node.parent!).invert().multiply(world);
  local.decompose(node.position, node.quaternion, node.scale);
}

function ok(result: PoseCheckResult): Extract<PoseCheckResult, { status: 'ok' }> {
  expect(result.status).toBe('ok');
  if (result.status !== 'ok') throw new Error(result.hint);
  return result;
}

async function fixture() {
  const s = await bakeCollisionScene(plainGroup('Asset',
    bodyNode('Robot', { role: 'Robot', mover: true, pos: [1, 0, 0], size: [1.2, 1, 0.8] }),
    bodyNode('Block', { role: 'Environment', mover: true, at: [1.8, 0.17, 0.13] }),
  ));
  scenes.push(s);
  const robot = s.node('Robot'), block = s.node('Block'), drive = axis(robot);
  s.manager.register(robot, 'Robot'); s.manager.register(block, 'Environment');
  robot.quaternion.setFromAxisAngle(Y, Math.PI);
  s.manager.update(DT);
  return { ...s, robot, block, drive, probe: (value: number | null) => ok(checkPose(s.manager, robot, [drive], value === null ? null : [value])) };
}

function nodeSnapshot(root: Object3D) {
  const rows: unknown[] = [];
  root.traverse(n => rows.push({ uuid: n.uuid, matrix: [...n.matrix.elements], world: [...n.matrixWorld.elements],
    position: n.position.toArray(), quaternion: n.quaternion.toArray(), scale: n.scale.toArray(),
    needsUpdate: n.matrixWorldNeedsUpdate }));
  return rows;
}

function managerSnapshot(manager: RVCollisionManager) {
  return {
    dirty: manager.isDirty, generation: manager.generation, active: manager.activePairs,
    pairs: manager.pairs.map(p => manager.pairStateOf(manager.bodies[p.i].key, manager.bodies[p.j].key)),
    counters: { ...manager.counters },
    parts: manager.bodies.map(b => b.parts.map(p => ({ world: [...p.world], last: [...p.lastMatrix],
      box: [p.worldBox.min.toArray(), p.worldBox.max.toArray()], moved: p.moved, visible: p.visible }))),
  };
}

beforeEach(() => __resetCollisionAlertStore());
afterEach(() => { for (const s of scenes) s.manager.dispose(); scenes.length = 0; vi.restoreAllMocks(); });

describe('collision.checkPose private pose buffers', () => {
  it('finds a penetration and a positive box lower bound beside the cell', async () => {
    const s = await fixture();
    const hit = s.probe(0);
    expect(hit).toMatchObject({ collided: true, minGapMm: 0, minGapKind: 'box-lower-bound',
      pair: { a: s.manager.bodies.find(b => b.root === s.robot)!.key,
        b: s.manager.bodies.find(b => b.root === s.block)!.key, roles: ['Robot', 'Environment'] } });
    const free = s.probe(180);
    expect(free.collided).toBe(false);
    expect(free.minGapMm).toBeGreaterThan(0);
    // Along X the two boxes have a 1.7 m separation in this pose.
    expect(free.minGapMm).toBeLessThanOrEqual(1700 + 1e-4);
    expect(free.ms).toBeGreaterThanOrEqual(0);
  });

  it('leaves stale scene transforms, parts, pair state, counters and highlights bit-identical', async () => {
    const s = await fixture(), control = await fixture();
    s.robot.parent!.position.y += 0.1;
    control.robot.parent!.position.y += 0.1;
    const nodes = nodeSnapshot(s.scene), manager = managerSnapshot(s.manager), calls = [...s.highlight.calls];
    for (const value of [0, 180, null]) {
      const result = s.probe(value);
      expect(result).toHaveProperty('minGapMovingMm');
      expect(result).toHaveProperty('minGapMovingKind');
      expect(typeof result.minGapMovingMm).toBe('number');
      expect(result.minGapMovingKind).toBe('triangle-box-lower-bound');
    }
    expect(nodeSnapshot(s.scene)).toEqual(nodes);
    expect(managerSnapshot(s.manager)).toEqual(manager);
    expect(s.highlight.calls).toEqual(calls);
    for (const f of [s, control]) { f.robot.quaternion.identity(); f.manager.update(DT); }
    const reported = (m: RVCollisionManager) => m.activePairs.map(({ since: _since, ...pair }) => pair);
    expect(reported(s.manager)).toEqual(reported(control.manager));
    expect(s.manager.counters).toEqual(control.manager.counters);
  });

  it('also leaves no writes behind when an axis throws mid-probe', async () => {
    const s = await fixture(), before = nodeSnapshot(s.scene), manager = managerSnapshot(s.manager);
    const bad: PoseAxis = { node: s.robot, computePoseTransform() { throw new Error('probe interrupted'); } };
    expect(() => checkPose(s.manager, s.robot, [bad], [0])).toThrow('probe interrupted');
    expect(nodeSnapshot(s.scene)).toEqual(before); expect(managerSnapshot(s.manager)).toEqual(manager);
    expect(s.probe(0).collided).toBe(true);
  });

  it('composes current locals, manual matrices and frozen worlds without refreshing nodes', async () => {
    const s = await fixture();
    const manual = new Object3D(), leaf = new Object3D();
    s.robot.add(manual); manual.add(leaf);
    manual.matrixAutoUpdate = false;
    manual.matrix.makeRotationY(0.3).setPosition(0.2, 0.3, 0.4);
    leaf.position.set(0.4, 0.5, 0.6);
    s.robot.parent!.position.x += 0.7;
    const nodes: Object3D[] = []; s.scene.traverse(n => nodes.push(n));
    const before = nodeSnapshot(s.scene), worlds = nodes.map(n => readWorldMatrix(n));
    s.probe(null);
    expect(nodeSnapshot(s.scene)).toEqual(before);
    s.scene.updateMatrixWorld(true);
    nodes.forEach((n, i) => expect(worlds[i].elements).toEqual(n.matrixWorld.elements));
    manual.matrixWorldAutoUpdate = false;
    manual.matrixWorld.makeTranslation(11, 12, 13);
    s.robot.position.x += 20;
    expect(readWorldMatrix(manual).elements).toEqual(manual.matrixWorld.elements);
    expect(readWorldMatrix(leaf).elements).toEqual(new Matrix4().multiplyMatrices(manual.matrixWorld,
      new Matrix4().compose(leaf.position, leaf.quaternion, leaf.scale)).elements);
    const frozenRoot = new Object3D(); frozenRoot.matrixWorldAutoUpdate = false;
    frozenRoot.matrixWorld.makeTranslation(3, 4, 5);
    expect(readWorldMatrix(frozenRoot).elements).toEqual(frozenRoot.matrixWorld.elements);
  });

  it('uses a role above the rig and keeps the assembly base at its current pose', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Assembly', { role: 'Robot', pos: [-4, 0, 0] },
        bodyNode('Arm', { mover: true, pos: [1, 0, 0] })),
      bodyNode('Block', { role: 'Environment', mover: true, at: [1.6, 0.17, 0.13] }),
    )); scenes.push(s);
    const robot = s.node('Arm'), assembly = s.node('Assembly');
    s.manager.register(assembly, 'Robot'); s.manager.register(s.node('Block'), 'Environment'); s.manager.update(DT);
    expect(ok(checkPose(s.manager, robot, [axis(robot)], [0])).collided).toBe(true);
    expect(ok(checkPose(s.manager, robot, [axis(robot)], [180])).collided).toBe(false);
    // A second obstacle at the unchanged base is found even at the rotated arm pose.
    s.node('Block').position.set(-3.4, 0.17, 0.13);
    expect(ok(checkPose(s.manager, robot, [axis(robot)], [180])).collided).toBe(true);
  });

  it('includes the nested Tool body and skips robot versus its own tool', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', mover: true, pos: [-4, 0, 0] },
        bodyNode('Gripper', { role: 'Tool', mover: true, at: [1, 0, 0] })),
      bodyNode('Block', { role: 'Environment', mover: true, at: [1.6, 0.17, 0.13] }),
    )); scenes.push(s);
    const robot = s.node('Robot');
    s.manager.register(robot, 'Robot'); s.manager.register(s.node('Gripper'), 'Tool');
    s.manager.register(s.node('Block'), 'Environment'); s.manager.update(DT);
    expect(ok(checkPose(s.manager, robot, [axis(robot)], [0])).pair?.roles).toEqual(['Tool', 'Environment']);
    expect(ok(checkPose(s.manager, robot, [axis(robot)], [180])).collided).toBe(false);
  });

  it('poses MU instances at their individual pool slots with freshly composed pool transforms', async () => {
    const s = await fixture();
    s.manager.unregister(s.block); s.manager.update(DT);
    const pool = new InstancedMesh(new BoxGeometry(1, 0.8, 0.8), new MeshBasicMaterial(), 2);
    s.scene.add(pool); pool.position.x = 50;
    const near = new FakeMU(1, pool, new Vector3(0.5, 0.4, 0.4), true);
    const far = new FakeMU(2, pool, new Vector3(0.5, 0.4, 0.4), true);
    near.moveTo(-48.2, 0.17, 0.13); far.moveTo(-30, 0.17, 0.13);
    s.manager.onMUSpawned(near as unknown as CollisionMU, 'Workpiece');
    s.manager.onMUSpawned(far as unknown as CollisionMU, 'Workpiece'); s.manager.update(DT);
    // Leave the pool's world matrix stale before probing.
    pool.position.x = 50.1;
    expect(s.probe(0).pair?.b).toBe('mu:1');
    near.moveTo(-10, 0.17, 0.13);
    expect(s.probe(0).collided).toBe(false);
    far.moveTo(-48.2, 0.17, 0.13);
    expect(s.probe(0).pair?.b).toBe('mu:2');
    const generation = s.manager.generation;
    s.manager.onMURemoved(far as unknown as CollisionMU); s.manager.update(DT);
    expect(s.manager.generation).toBe(generation);
    expect(s.probe(0).collided).toBe(false);
  });

  it('distinguishes readiness from missing roles and reads obstacles moved while paused', async () => {
    const s = await fixture();
    s.manager.invalidate();
    const generation = s.manager.generation;
    expect(checkPose(s.manager, s.robot, [s.drive], [0])).toMatchObject({ status: 'notReady', hint: expect.stringContaining('sim.playPause') });
    expect(s.manager.generation).toBe(generation);
    s.manager.update(DT); expect(s.manager.generation).toBe(generation + 1);
    expect(s.probe(0).collided).toBe(true);
    s.block.position.x = 20;
    expect(s.probe(0).collided).toBe(false);
    const built = s.manager.generation; s.manager.clear(); expect(s.manager.generation).toBe(built + 1);
  });

  it('reports the nearest counter and no-obstacles when none remain', async () => {
    const s = await fixture();
    const near = s.manager.bodies.find(b => b.root === s.block)!;
    const far = bodyNode('Far', { role: 'Environment', mover: true, at: [30, 0, 0] });
    s.scene.add(far); s.manager.register(far, 'Environment'); s.manager.update(DT);
    const free = s.probe(180);
    expect(free.minGapMm).toBeGreaterThan(0); expect(free.minGapMm).toBeLessThanOrEqual(1700 + 1e-4);
    expect(free.nearest?.b).toBe(near.label);
    s.manager.unregister(s.block); s.manager.unregister(far); s.manager.update(DT);
    expect(s.probe(0)).toMatchObject({ collided: false, minGapMm: null, minGapKind: 'no-obstacles' });
  });

  it('skips a counter below a different RobotIK root and counts it once', async () => {
    const s = await fixture();
    const result = ok(checkPose(s.manager, s.robot, [s.drive], [0], [s.block]));
    expect(result).toMatchObject({ collided: false, skippedOtherRobots: 1, minGapKind: 'no-obstacles' });
  });

  it('does not reuse a witness after visibility changes or a rebuild', async () => {
    const s = await fixture(); expect(s.probe(0).collided).toBe(true);
    const part = s.manager.bodies.find(b => b.root === s.block)!.parts[0];
    part.mesh.visible = false; s.manager.update(DT);
    expect(s.probe(0).collided).toBe(false);
    part.mesh.visible = true; s.manager.invalidate(); s.manager.update(DT);
    expect(s.probe(0).collided).toBe(true);
    s.manager.unregister(s.block); s.manager.update(DT);
    expect(s.probe(0).collided).toBe(false);
  });

  it('filters same-role and ignored pairs and explains a robot without a role', async () => {
    const s = await fixture();
    s.manager.ignoreType('Robot', 'Environment');
    expect(s.probe(0).collided).toBe(false);
    s.manager.clear(); s.manager.register(s.robot, 'Robot'); s.manager.register(s.block, 'Robot'); s.manager.update(DT);
    expect(s.probe(0).collided).toBe(false);
    s.manager.unregister(s.robot); s.manager.update(DT);
    expect(checkPose(s.manager, s.robot, [s.drive], [0])).toMatchObject({ status: 'noRole', hint: expect.stringContaining('collision.watch') });
  });

  it('matches brute-force triangles for 200 fixed-seed pseudo-random poses', async () => {
    const s = await fixture();
    let seed = 2420, hits = 0, free = 0;
    for (let i = 0; i < 200; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const value = seed / 0x100000000 * 360;
      const actual = s.probe(value).collided;
      s.drive.computePoseTransform(value, s.robot.position, s.robot.quaternion); s.scene.updateMatrixWorld(true);
      const a = s.manager.bodies.find(b => b.root === s.robot)!, b = s.manager.bodies.find(b => b.root === s.block)!;
      let expected = false;
      for (const ap of a.parts) for (const bp of b.parts) {
        if (!ap.visible || !bp.visible) continue;
        const shell = (part: BodyPart) => Object.assign(Object.create(part) as BodyPart,
          { world: new Float64Array(part.mesh.matrixWorld.elements) });
        const box = (part: BodyPart) => new Box3(new Vector3(part.localBox[0], part.localBox[1], part.localBox[2]),
          new Vector3(part.localBox[3], part.localBox[4], part.localBox[5])).applyMatrix4(part.mesh.matrixWorld);
        const ab = box(ap), bb = box(bp);
        const max = Math.max(...ab.min.toArray().map(Math.abs), ...ab.max.toArray().map(Math.abs),
          ...bb.min.toArray().map(Math.abs), ...bb.max.toArray().map(Math.abs));
        expected ||= partsOverlapBruteForce(shell(ap), shell(bp), touchEpsFor(max));
      }
      expect(actual, `pose ${i}: ${value}`).toBe(expected);
      if (actual) hits++; else free++;
    }
    expect(hits).toBeGreaterThan(0); expect(free).toBeGreaterThan(0);
  });

  it('matches every legacy result field for 200 seeded poses on the same untouched scene', async () => {
    const s = await fixture();
    const fields = (result: ReturnType<typeof legacyCheckPose>) => {
      if (result.status !== 'ok') throw new Error(result.hint);
      const { collided, pair, minGapMm, minGapKind, nearest, skippedOtherRobots } = result;
      return { collided, pair, minGapMm, minGapKind, nearest, skippedOtherRobots };
    };
    const nodes = nodeSnapshot(s.scene), manager = managerSnapshot(s.manager);
    let seed = 2514, hits = 0, free = 0, skipped = 0;
    for (let i = 0; i < 200; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const values = i % 11 === 0 ? null : [seed / 0x100000000 * 360];
      const otherRobots = i % 7 === 0 ? [s.block] : [];
      const expected = fields(legacyCheckPose(s.manager, s.robot, [s.drive], values, otherRobots));
      const actual = fields(checkPose(s.manager, s.robot, [s.drive], values, otherRobots));
      expect(actual, `legacy pose ${i}: ${values}`).toEqual(expected);
      if (actual.collided) hits++; else free++;
      skipped += actual.skippedOtherRobots;
    }
    expect(hits).toBeGreaterThan(0); expect(free).toBeGreaterThan(0); expect(skipped).toBeGreaterThan(0);
    expect(nodeSnapshot(s.scene)).toEqual(nodes);
    expect(managerSnapshot(s.manager)).toEqual(manager);
  });

  for (const value of [0, 15, 150, 180, 270]) it(`matches the detector latch for pose ${value} after an apart tick`, async () => {
    const s = await fixture(), result = s.probe(value);
    s.drive.computePoseTransform(value, s.robot.position, s.robot.quaternion); s.manager.update(DT);
    expect(s.manager.activePairs.length > 0).toBe(result.collided);
  });
});

// The glob resolves to no modules in public builds; the geometry tests above still run.
const privateSolvers = import.meta.glob<{ WasmIKSolver: new () => IKSolverProvider & { load(): Promise<void> } }>(
  '@rv-private/ik-solver/rv-ik-solver-provider.ts',
);
const loadSolver = Object.values(privateSolvers)[0];
const privateAvailable = !!loadSolver && await devAssetAvailable('/library/Robots/FanucCRX-10iA-L.glb');

describe.skipIf(!privateAvailable)('target input (requires private WasmIKSolver and FanucCRX library asset)', () => {
  let h: Awaited<ReturnType<typeof import('./helpers/robot-run-harness').robotRunHarness>>;
  let solver: IKSolverProvider & { load(): Promise<void> };
  beforeAll(async () => { const module = await loadSolver(); solver = new module.WasmIKSolver(); await solver.load(); });
  beforeEach(async () => {
    const { robotRunHarness } = await import('./helpers/robot-run-harness');
    h = await robotRunHarness(); ikSolverRegistry.register(solver); ikSolverRegistry.resetLiveSolveClaims();
    const robot = h.path.robot!;
    const manager = new RVCollisionManager();
    manager.register(robot.node, 'Robot'); manager.update(DT);
    Object.defineProperty(h.viewer, 'collisionManager', { configurable: true, value: manager });
  });
  afterEach(() => { h?.viewer.collisionManager?.dispose(); h?.dispose(); });

  it('solves stale base and target locals with identical matrices and live claims afterwards', () => {
    const robot = h.path.robot!, target = h.path.targets[0].node;
    const seed = [25, 35, -30, 40, 45, -20]; applyAnglesToDrives(robot, seed);
    robot.node.position.x += 0.2;
    const fk = chainFk(robot.getJointChain()!, seed).tcp;
    const world = new Matrix4().compose(new Vector3(...fk.pos), new Quaternion(...fk.quat), new Vector3(1, 1, 1))
      .premultiply(readWorldMatrix(robot.node));
    placeAtWorld(target, world);
    const before = nodeSnapshot(h.viewer.scene), angles = currentDriveAngles(robot);
    const claim = ikSolverRegistry.hasLiveSolveClaim(robot.node.uuid);
    const tools = new McpRobotTools(() => h.viewer);
    const args = { targetPath: h.result.registry.getPathForNode(target)! };
    const answer = tools.queryCheckPose(args);
    expect(answer.error).toBeUndefined(); expect(answer.axes).toHaveLength(6);
    expect(nodeSnapshot(h.viewer.scene)).toEqual(before);
    expect(currentDriveAngles(robot)).toEqual(angles);
    expect(ikSolverRegistry.hasLiveSolveClaim(robot.node.uuid)).toBe(claim);
    h.viewer.scene.updateMatrixWorld(true);
    const fresh = tools.queryCheckPose(args);
    expect(fresh.collided).toBe(answer.collided);
    (fresh.axes as number[]).forEach((v, i) => expect(v).toBeCloseTo((answer.axes as number[])[i], 8));
    const direct = tools.queryCheckPose({ axes: answer.axes as number[] });
    expect(direct.collided).toBe(answer.collided);
    // The probe solves the same pose as the live solver (same frame, unit and branch choice).
    const live = solveRobotToWorldPose(robot, target.matrixWorld, angles, undefined, { claim: false });
    expect(live.reachable).toBe(true);
    live.angles!.forEach((v, i) => expect(v).toBeCloseTo((answer.axes as number[])[i], 6));
  });

  it('returns the same unreachable refusal sentence as the probe solver and the live solver', () => {
    const robot = h.path.robot!, target = h.path.targets[0].node;
    // Place the target 100 m away in WORLD space and prove it, instead of assuming it.
    placeAtWorld(target, new Matrix4().makeTranslation(100, 100, 100));
    h.viewer.scene.updateMatrixWorld(true);
    const seen = new Vector3().setFromMatrixPosition(readWorldMatrix(target));
    const base = new Vector3().setFromMatrixPosition(readWorldMatrix(robot.node));
    expect(seen.distanceTo(new Vector3(100, 100, 100))).toBeLessThan(1e-6);
    expect(seen.distanceTo(base)).toBeGreaterThan(50);
    expect(seen.distanceTo(new Vector3().setFromMatrixPosition(target.matrixWorld))).toBeLessThan(1e-6);
    const before = nodeSnapshot(h.viewer.scene);
    const probe = solveRobotToWorldPoseProbe(robot, readWorldMatrix(robot.node), readWorldMatrix(target), currentDriveAngles(robot));
    const live = solveRobotToWorldPose(robot, target.matrixWorld, currentDriveAngles(robot), undefined, { claim: false });
    // Both solvers must agree; if the live one ever calls 100 m reachable this reports its answer.
    expect({ reachable: live.reachable, angles: live.angles, refusal: live.refusal }).toMatchObject({ reachable: false });
    expect(probe.reachable).toBe(false);
    expect(probe.refusal).toBe(live.refusal);
    expect(probe.refusalCode).toBe(live.refusalCode);
    const answer = new McpRobotTools(() => h.viewer).queryCheckPose({ targetPath: h.result.registry.getPathForNode(target)! });
    expect(answer).toMatchObject({ error: live.refusal, code: live.refusalCode });
    expect(nodeSnapshot(h.viewer.scene)).toEqual(before);
    expect(ikSolverRegistry.hasLiveSolveClaim(robot.node.uuid)).toBe(false);
  });
});
