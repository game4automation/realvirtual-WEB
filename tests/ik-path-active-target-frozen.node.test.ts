// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
/**
 * plan-2552 J0-A / R3 / S1: authored edits take effect at the NEXT planning.
 * Reuses buildRig/RAIL/SIX from helpers/external-axis-rig (external-axis replay
 * and baseline tests), the Cobot provider sabotage pattern of rv-ik-path.test,
 * and the synthetic chain/provider seam of path-blend-port.node.test. LIN runs
 * the real profile covered by ik-path-lin-arrival.node.test; blend geometry is
 * the real controller's FK/sphere sampling from ik-path-blend-mixed.node.test.
 * Only the numerical solver and optional blend driver are deterministic doubles;
 * RVIKPath, ExternalPathDriverImpl, createPathBlendRun, drives and edits are real.
 *
 * Edit seam: makeSceneComposite -> RvDocument.applyOp -> RvUnifiedExecutor
 * (scene) -> transformNode/setField -> schema/ref/reapplyConfig. This is the
 * document-op seam used by persistPointMove in robot-point-editor-persistence,
 * including ONE history entry and the production undo/redo executors. No edit
 * below assigns runtime target fields. This tests execution after an accepted
 * edit, independently of the point editor's current busy/teach presentation gate.
 * Contracts: inspector-editors 5/6; commands-mcp 2 (gesture exception)/3;
 * node-identity 1/7/12; component-model 5/6/7/8; tier-boundary 5/7.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { IKPathMotionSnapshot, RVIKPath, pathBlendSlot } from '../src/core/engine/rv-ik-path';
import { RVIKTarget, type IKInterpolation } from '../src/core/engine/rv-ik-target';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { ikSolverRegistry, type JointChainParams } from '../src/core/engine/rv-ik-solver';
import { createPathBlendRun } from '../src/core/engine/rv-ik-path-blend';
import type { PathBlendDriver, PathBlendTargetSpec } from '../src/core/engine/rv-path-blend-port';
import { externalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { claimAxes, releaseAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { ikTargetTransformParticipant } from '../src/core/hmi/robot-point-transform-participant';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { freshOpId } from '../src/core/hmi/scene/rv-scene-edits';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { makeSceneComposite, type RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import { RVToolSeat } from '../src/core/engine/rv-tool-seat';
import { registerRobotToolChangePort } from '../src/core/engine/rv-robot-tool-change-port';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { buildRig, RAIL, SIX, type Rig } from './helpers/external-axis-rig';

const DT = 0.01;
const angles = (q: number): number[] => [q, 0, 0, 0, 0, 0];
const header = () => ({ id: freshOpId(), ts: Date.now(), schemaV: 1 as const });
type PoseSample = { pos: number[]; quat: number[] };
interface Harness extends Rig {
  robot: RVRobotIK;
  points: RVIKTarget[];
  doc: RvDocument;
  failSolve: boolean;
  solves: PoseSample[];
  batches: PathBlendTargetSpec[][];
  railEnabled: boolean;
  blendDrivers?: PathBlendDriver[];
}
const fixtures: Harness[] = [];
let solverStates = new Map<JointChainParams, Harness>();
let robotStates = new Map<RVRobotIK, Harness>();
let unregisterParticipant: (() => void) | undefined;

beforeEach(() => {
  releaseAllAxes(); resetExternalAxisLinks(); clearAllProblems();
  setDriveSpeedOverride(1); pathBlendSlot.createRun = null;
  ikSolverRegistry.resetLiveSolveClaims();
  solverStates = new Map(); robotStates = new Map();
  // Production participant recognises the point editor's pre-solved AxisPos
  // in the composite. Register it as feature activation does, without a UI.
  unregisterParticipant = registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => null));
  // Same intentionally synthetic Cobot route as rv-ik-path.test: its answer
  // identifies the requested TCP sample, without relying on a commercial core.
  ikSolverRegistry.register({ tier: 'pro', maxRobots: Infinity, canBlend: true,
    solvePieper: () => { throw new Error('This fixture must use the Cobot seam'); },
    solveCobot: (chain, pos, quat) => {
      const h = solverStates.get(chain)!;
      h.solves.push({ pos: [...pos], quat: [...quat] });
      return h.failSolve ? [] : [{ angles: angles(pos[0] * 100), reachable: true }];
    },
  });
  vi.spyOn(ikSolverRegistry, 'canSolveExternal', 'get').mockReturnValue(true);
  vi.spyOn(externalAxisHooks()!, 'solve').mockImplementation((robot, pos, quat, opts) => {
    const h = robotStates.get(robot)!;
    h.solves.push({ pos: [...pos], quat: [...quat] });
    const q = h.failSolve ? null : angles(pos[0] * 100);
    return { status: q ? 'Ok' : 'Unreachable', externalAxisMm: opts.valueMm!,
      angles: q, solutions: q ? [q] : [], cost: 0, probes: 1, closedForm: false, generic: false };
  });
});

afterEach(() => {
  fixtures.splice(0).reverse().forEach(h => { h.doc.dispose(); h.path.dispose(); h.robot.dispose(); });
  unregisterParticipant?.();
  pathBlendSlot.createRun = null; releaseAllAxes(); resetExternalAxisLinks();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.restoreAllMocks(); setDriveSpeedOverride(1); clearAllProblems();
});

function rig(railEnabled: boolean, mode: IKInterpolation = 'PointToPoint', qs = [0, 60]): Harness {
  const base = buildRig(SIX(), RAIL, qs.map(q => ({ axisPos: angles(q), railMm: q * 10 })), railEnabled);
  const robot = base.registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  const points = [...base.path.targets];
  points.forEach((t, i) => {
    t.node.position.set(qs[i] / 100, 0, 0);
    t.InterpolationToTarget = i === 0 ? 'PointToPoint' : mode;
    t.LinearSpeedToTarget = 200; t.LinearAcceleration = 1000;
  });
  base.railNode.updateMatrixWorld(true);
  const chain: JointChainParams = {
    axisHomePos: new Float64Array(18),
    axisHomeRot: new Float64Array(Array.from({ length: 6 }, () => [0, 0, 0, 1]).flat()),
    axisDir: new Float64Array(Array.from({ length: 6 }, () => [0, 0, 1]).flat()),
    tcpLocalOffset: [0.1, 0, 0], tcpLocalRot: [0, 0, 0, 1],
  };
  robot.WristType = 'NonSpherical';
  vi.spyOn(robot, 'getJointChain').mockReturnValue(chain);
  vi.spyOn(robot, 'getOpwParams').mockReturnValue({ a1: 0.1, a2: 0, b: 0,
    c1: 0.1, c2: 0.1, c3: 0.1, c4: 0.1, elbowInUnityX: false, toolOffset: [0, 0, 0] });
  const viewer = { registry: base.registry, scene: base.railNode, currentModelRoot: base.railNode,
    signalStore: base.context.signalStore, drives: base.joints,
    getPlugin: () => undefined, markRenderDirty() {}, emit() {}, on: () => () => {},
  } as unknown as RVViewer;
  const doc = new RvDocument({ id: freshOpId(), name: 'Frozen target fixture', mode: 'scene',
    executor: new RvUnifiedExecutor(viewer, 'scene') });
  const h: Harness = { ...base, robot, points, doc, failSolve: false, solves: [], batches: [], railEnabled };
  solverStates.set(chain, h); robotStates.set(robot, h); fixtures.push(h);
  return h;
}

/** Capture authored setup once, before execution; every later change uses edit(). */
function start(h: Harness): void {
  for (const t of h.points) {
    t.node.userData.realvirtual = { ...t.node.userData.realvirtual, IKTarget: Object.fromEntries([
      'AxisPos', 'ExternalAxisPos', 'ExternalAxisMode', 'InterpolationToTarget', 'SpeedToTarget',
      'LinearSpeedToTarget', 'LinearAcceleration', 'EnableBlending', 'BlendRadius', 'WaitForSeconds',
    ].map(key => [key, structuredClone(t[key as keyof RVIKTarget])])) };
  }
  h.path.startPath();
}

interface Edit { q?: number; railMm?: number; position?: [number, number, number]; quaternion?: [number, number, number, number] }
async function edit(h: Harness, index: number, value: Edit): Promise<void> {
  const t = h.points[index], nodePath = h.registry.getPathForNode(t.node)!;
  const raw = t.node.userData.realvirtual.IKTarget;
  const ops: RvScenePrimitiveOp[] = [];
  if (value.position || value.quaternion) ops.push({ ...header(), kind: 'transformNode', nodePath,
    transform: { position: value.position ?? t.node.position.toArray(), quaternion: value.quaternion ?? t.node.quaternion.toArray() },
    prev: { position: t.node.position.toArray(), quaternion: t.node.quaternion.toArray() } });
  if (value.q !== undefined) ops.push({ ...header(), kind: 'setField', nodePath,
    componentType: 'IKTarget', fieldName: 'AxisPos', value: angles(value.q), prev: structuredClone(raw.AxisPos) });
  if (value.railMm !== undefined) ops.push({ ...header(), kind: 'setField', nodePath,
    componentType: 'IKTarget', fieldName: 'ExternalAxisPos', value: value.railMm, prev: raw.ExternalAxisPos });
  await h.doc.applyOp(makeSceneComposite('Move path point', ops));
  // Prove the production edit reached BOTH authored and runtime state. A no-op
  // editor fixture must fail here, not masquerade as a frozen trajectory.
  if (value.q !== undefined) { expect(t.AxisPos).toEqual(angles(value.q)); expect(t.node.userData.realvirtual.IKTarget.AxisPos).toEqual(angles(value.q)); }
  if (value.railMm !== undefined) { expect(t.ExternalAxisPos).toBe(value.railMm); expect(t.node.userData.realvirtual.IKTarget.ExternalAxisPos).toBe(value.railMm); }
  if (value.position) expect(t.node.position.toArray()).toEqual(value.position);
  if (value.quaternion) expect(t.node.quaternion.toArray()).toEqual(value.quaternion);
}

function until(h: Harness, condition: () => boolean): void {
  for (let n = 0; n < 6000 && !condition() && h.path.PathIsActive; n++) h.tick(DT);
  expect(condition(), 'bounded wait reached the intended execution phase').toBe(true);
}

function enterLast(h: Harness, mode: IKInterpolation): void {
  start(h);
  until(h, () => h.path.NumTarget === h.points.length - 1);
  for (let n = 0; n < 10; n++) h.tick(DT);
  expect(h.path.PathIsActive).toBe(true);
  expect(h.joints[0].currentPosition).toBeGreaterThan(0);
  expect(h.joints[0].currentPosition).toBeLessThan(60);
  if (mode === 'Linear') {
    expect(h.solves.length, 'real LIN, not an immediate PTP fallback').toBeGreaterThan(2);
    expect(h.events.some(e => e.type === 'lin-fallback')).toBe(false);
  }
}

function sample(h: Harness): number[] {
  return [...h.joints, ...(h.railEnabled ? [h.rail] : [])].flatMap(d =>
    [d.currentPosition, d.targetPosition, d.targetSpeed, Number(d.positionOverwrite)]);
}

/** Compare the entire remaining motion with an identically planned, unedited run.
 * Soft checks allow next-planning assertions to execute even on RED main. */
function sameRemainder(actual: Harness, control: Harness): void {
  const a: number[][] = [], b: number[][] = [];
  const solveAtA = actual.solves.length, solveAtB = control.solves.length;
  for (let n = 0; n < 6000 && (actual.path.PathIsActive || control.path.PathIsActive); n++) {
    actual.tick(DT); control.tick(DT); a.push(sample(actual)); b.push(sample(control));
  }
  expect.soft(a, 'every drive sample/setpoint equals the pre-edit plan').toEqual(b);
  expect.soft(actual.solves.slice(solveAtA), 'same sampled TCP poses and rotations').toEqual(control.solves.slice(solveAtB));
  expect.soft(actual.path.PathIsFinished).toBe(true);
  expect(control.path.PathIsFinished).toBe(true);
  expect.soft(actual.events.some(e => e.type === 'cancelled')).toBe(false);
  expect.soft(actual.joints.map(d => d.currentPosition)).toEqual(control.joints.map(d => d.currentPosition));
  if (actual.railEnabled) expect.soft(actual.rail.currentPosition).toBeCloseTo(control.rail.currentPosition, 9);
}

function nextApproach(h: Harness, q: number, railMm?: number): void {
  h.failSolve = false;
  h.path.startPath(); h.run(6000, DT);
  expect(h.path.PathIsFinished, 'next planning completes with the authored edit').toBe(true);
  expect(h.joints[0].currentPosition).toBeCloseTo(q, 9);
  if (railMm !== undefined) expect(h.rail.currentPosition).toBeCloseTo(railMm, 9);
}

describe('J0 active unblended destinations', () => {
  it.each(['PointToPoint', 'Linear'] as const)('rail %s freezes the active rail destination and replans the edited value', async mode => {
    // RED main: rv-ik-path-external.ts:116/332 rechecks ExternalAxisPos and cancels PTP and real LIN.
    const actual = rig(true, mode), control = rig(true, mode);
    enterLast(actual, mode); enterLast(control, mode);
    await edit(actual, 1, { railMm: 900 });
    sameRemainder(actual, control);
    expect.soft(actual.rail.currentPosition, 'old active destination').toBeCloseTo(600, 9);
    nextApproach(actual, 60, 900);
  });

  it.each([false, true])('LIN fallback freezes the edited pose/AxisPos (rail=%s)', async rail => {
    // RED main: rv-ik-path.ts:875 -> :708 and rv-ik-path-external.ts:362 -> :219 reread AxisPos on fallback.
    const actual = rig(rail, 'Linear'), control = rig(rail, 'Linear');
    enterLast(actual, 'Linear'); enterLast(control, 'Linear');
    await edit(actual, 1, { q: 90, position: [0.9, 0, 0] });
    actual.failSolve = control.failSolve = true; // fail the NEXT numerical solve, not the endpoint checks
    actual.tick(DT); control.tick(DT);
    expect(actual.events).toContainEqual(expect.objectContaining({ type: 'lin-fallback', index: 1, reason: 'step-unreachable' }));
    expect.soft(actual.joints[0].targetPosition, 'fallback destination captured at LIN start').toBe(60);
    sameRemainder(actual, control);
    expect.soft(actual.joints[0].currentPosition).toBe(60);
    nextApproach(actual, 90, rail ? 600 : undefined);
  });

  it.each(['PointToPoint', 'Linear'] as const)('plain %s preserves the active pose/AxisPos and uses the edit next time', async mode => {
    // GREEN on main by inspection: path.ts:708 copies PTP goals; :805-808 copies LIN pose (no fallback in this case).
    const actual = rig(false, mode), control = rig(false, mode);
    enterLast(actual, mode); enterLast(control, mode);
    await edit(actual, 1, { q: 90, position: [0.9, 0.1, 0], quaternion: [0, 0, 0.6, 0.8] });
    sameRemainder(actual, control);
    expect.soft(actual.joints[0].currentPosition).toBe(60);
    nextApproach(actual, 90);
    if (mode === 'Linear') {
      const end = actual.solves.at(-1)!;
      [0.9, 0.1, 0].forEach((v, i) => expect(end.pos[i]).toBeCloseTo(v, 9));
      [0, 0, 0.6, 0.8].forEach((v, i) => expect(end.quat[i]).toBeCloseTo(v, 9));
    }
  });
});

/** Deterministic optional provider: copies each command at enqueue, then emits
 * 20 joint/rail samples per command. The production controller still owns the
 * window, FK/action zones, advancement, configuration checks and cancellation.
 * These are controller contract tests, not blend-kernel accuracy tests. */
function enableBlend(): void {
  pathBlendSlot.createRun = path => createPathBlendRun(path, spec => {
    const h = fixtures.find(f => f.path === path)!;
    const batch: PathBlendTargetSpec[] = []; h.batches.push(batch);
    const commands: PathBlendTargetSpec[] = [];
    let from = [...spec.drives.map(d => d.currentPosition), ...(spec.externalAxis ? [spec.externalAxis.drive.currentPosition] : [])];
    let done = 0, step = 0;
    const driver: PathBlendDriver = {
      enqueue(target) { batch.push(target); commands.push(structuredClone(target)); return true; },
      step(_dt, out) {
        const t = commands[done];
        if (!t) return false;
        const dest = [...t.axisPos, ...(spec.externalAxis ? [t.externalAxisMm!] : [])], u = ++step / 20;
        dest.forEach((v, i) => { out[i] = from[i] + u * (v - from[i]); });
        if (step === 20) { done++; step = 0; from = dest; }
        return true;
      },
      poll: () => ({ done, failed: null, corners: [], stopped: false }), halt() {}, release() {},
    };
    (h.blendDrivers ??= []).push(driver);
    return driver;
  });
}

function blendRig(rail: boolean): Harness {
  const h = rig(rail, 'PointToPoint', [0, 20, 40, 60, 80]);
  for (const d of [...h.joints, h.rail]) { d.Acceleration = 1000; d.Jerk = 10000; }
  h.points.forEach((t, i) => { t.EnableBlending = i === 1 || i === 3; t.BlendRadius = 10; });
  start(h);
  until(h, () => h.batches.length === 1);
  for (let n = 0; n < 5; n++) h.tick(DT);
  expect(h.batches[0].map(s => s.address?.index), 'real controller copied exactly the first window').toEqual([1, 2]);
  expect(h.joints[0].positionOverwrite).toBe(true);
  return h;
}

describe('J0 active blend windows', () => {
  it('freezes a copied pose/AxisPos and uses its edit when the window is planned again', async () => {
    // GREEN on main by inspection: blend.ts:448-501 copies destinations/goals/specs (no field reread for this edit).
    enableBlend();
    const actual = blendRig(false), control = blendRig(false);
    await edit(actual, 1, { q: 30, position: [0.3, 0.1, 0] });
    expect(actual.batches[0][0].axisPos).toEqual(angles(20));
    sameRemainder(actual, control);
    const batches = actual.batches.length;
    nextApproach(actual, 80);
    expect(actual.batches[batches][0].axisPos).toEqual(angles(30));
  });

  it.each([false, true])('defers an outside-window edit until that window is planned (rail=%s)', async rail => {
    // GREEN on main by inspection: rv-ik-path-blend.ts:503 passes only window targets to RailBlendConfig (:236 cannot see T3).
    enableBlend();
    const actual = blendRig(rail), control = blendRig(rail);
    await edit(actual, 3, rail ? { railMm: 900 } : { q: 90, position: [0.9, 0, 0] });
    const a: number[][] = [], b: number[][] = [];
    for (let n = 0; n < 6000 && (actual.batches.length < 2 || control.batches.length < 2); n++) {
      actual.tick(DT); control.tick(DT); a.push(sample(actual)); b.push(sample(control));
      if (!actual.path.PathIsActive || !control.path.PathIsActive) break;
    }
    expect.soft(a, 'outside edit cannot change or cancel the first window').toEqual(b);
    expect.soft(actual.events.some(e => e.type === 'cancelled')).toBe(false);
    expect(actual.batches).toHaveLength(2);
    expect(actual.batches[1][0].address?.index).toBe(3);
    if (rail) expect(actual.batches[1][0].externalAxisMm).toBe(900);
    else expect(actual.batches[1][0].axisPos).toEqual(angles(90));
    actual.run(6000, DT);
    expect(actual.path.PathIsFinished).toBe(true);
    expect(actual.events).toContainEqual(expect.objectContaining({ type: 'target-reached', index: 3 }));
  });

  it('freezes ExternalAxisPos inside the rail window and uses it at the next planning', async () => {
    // RED main: blend-rail.ts:233-236 includes live ExternalAxisPos; blend.ts:560-567 cancels the copied window.
    enableBlend();
    const actual = blendRig(true), control = blendRig(true);
    await edit(actual, 1, { railMm: 300 });
    expect(actual.batches[0][0].externalAxisMm).toBe(200);
    sameRemainder(actual, control);
    const batches = actual.batches.length;
    nextApproach(actual, 80, 800);
    expect(actual.batches[batches][0].externalAxisMm).toBe(300);
  });
});

describe('J1c history during blend-window execution', () => {
  it.each(([false, true] as const).flatMap(rail => ([1, 3] as const).flatMap(index =>
    (['undo', 'redo'] as const).map(action => [rail, index, action] as const))))(
    'rail=%s point=%s %s: active window stays frozen and the next planning reads history', async (rail, index, action) => {
      enableBlend();
      const actual = blendRig(rail), control = blendRig(rail);
      const original = rail ? index * 200 : index * 20;
      await edit(actual, index, rail ? { railMm: 900 } : { q: 90, position: [.9, 0, 0] });
      expect(actual.doc.opCount).toBe(1);
      await actual.doc.undo();
      if (action === 'redo') await actual.doc.redo();
      const expected = action === 'redo' ? (rail ? 900 : 90) : original;
      const a: number[][] = [], b: number[][] = [];
      for (let n = 0; n < 6000 && (actual.batches.length < 2 || control.batches.length < 2); n++) {
        actual.tick(DT); control.tick(DT); a.push(sample(actual)); b.push(sample(control));
        if (!actual.path.PathIsActive || !control.path.PathIsActive) break;
      }
      expect(a).toEqual(b); expect(actual.events.some(e => e.type === 'cancelled')).toBe(false);
      expect(actual.batches).toHaveLength(2);
      actual.run(6000, DT); expect(actual.path.PathIsFinished).toBe(true);
      let batch = actual.batches[1];
      if (index === 1) {
        const at = actual.batches.length;
        nextApproach(actual, 80, rail ? 800 : undefined);
        batch = actual.batches[at];
      }
      if (rail) expect(batch[0].externalAxisMm).toBe(expected);
      else expect(batch[0].axisPos).toEqual(angles(expected));
    });
});

describe('J0 subsequent loop/chain planning and history', () => {
  it.each([false, true])('last-segment edit is used on the next loop (rail=%s)', async rail => {
    // RED with rail: external.ts:116/332 cancels before the loop; plain PTP already freezes drive destinations (:708).
    const actual = rig(rail), control = rig(rail);
    actual.path.LoopPath = control.path.LoopPath = true;
    enterLast(actual, 'PointToPoint'); enterLast(control, 'PointToPoint');
    await edit(actual, 1, { q: 90, position: [0.9, 0, 0], ...(rail ? { railMm: 900 } : {}) });
    const oldSeq = actual.path.runSeq, a: number[][] = [], b: number[][] = [];
    for (let n = 0; n < 6000 && control.path.runSeq === oldSeq; n++) {
      actual.tick(DT); control.tick(DT); a.push(sample(actual)); b.push(sample(control));
    }
    expect.soft(a, 'last segment including loop seam equals old plan').toEqual(b);
    expect.soft(actual.path.runSeq, 'loop starts without a manual restart').toBe(oldSeq + 1);
    actual.path.LoopPath = control.path.LoopPath = false;
    actual.run(6000, DT);
    expect(actual.path.PathIsFinished).toBe(true);
    expect(actual.joints[0].currentPosition).toBe(90);
    if (rail) expect(actual.rail.currentPosition).toBe(900);
  });

  it.each([false, true])('last-segment edit is used by a chained path sharing the point (rail=%s)', async rail => {
    // RED with rail: external.ts:332 cancels before StartNextPath; plain PTP's copied :708 destination is already safe.
    const actual = rig(rail), control = rig(rail);
    const chain = (h: Harness) => {
      const node = new Object3D(); node.name = 'NextPath';
      h.robotNode.add(node);
      setNodeId(node, 'frozen-next-path');
      h.registry.registerNode('Robot/NextPath', node);
      h.registry.registerDocument(h.railNode);
      const pathRef = h.registry.getAddressForNode(h.points[1].node)!;
      node.userData.realvirtual = { ...node.userData.realvirtual, IKPath: { Path: [{ type: 'ComponentReference', address: pathRef, componentType: 'realvirtual.IKTarget' }] } };
      const next = new RVIKPath(node); next.init(h.context);
      h.registry.register('IKPath', 'Robot/NextPath', next);
      h.path.node.userData.realvirtual.IKPath.StartNextPath = { type: 'ComponentReference',
        address: h.registry.getAddressForNode(node)!, componentType: 'realvirtual.IKPath' };
      h.path.reapplyConfig('StartNextPath');
      expect(h.path.nextPath).toBe(next);
      return next;
    };
    const next = chain(actual), nextControl = chain(control);
    try {
      enterLast(actual, 'PointToPoint'); enterLast(control, 'PointToPoint');
      await edit(actual, 1, { q: 90, position: [0.9, 0, 0], ...(rail ? { railMm: 900 } : {}) });
      // Stop before ticking the successor: arrival must still be the old pose.
      const a: number[][] = [], b: number[][] = [];
      for (let n = 0; n < 6000 && control.path.PathIsActive; n++) {
        actual.path.fixedUpdate(DT); control.path.fixedUpdate(DT);
        // The successor can set new drive goals on this tick; it must not
        // integrate them before we sample the predecessor's arrival pose.
        if (control.path.PathIsActive) {
          for (const h of [actual, control]) for (const d of [...h.joints, h.rail]) d.update(DT);
        }
        a.push(actual.joints.map(d => d.currentPosition).concat(actual.rail.currentPosition));
        b.push(control.joints.map(d => d.currentPosition).concat(control.rail.currentPosition));
      }
      expect.soft(a).toEqual(b);
      expect.soft(actual.joints[0].currentPosition).toBe(60);
      expect.soft(next.PathIsActive, 'successor starts automatically').toBe(true);
      expect(nextControl.PathIsActive).toBe(true);
      if (!rail) expect.soft(actual.joints[0].targetPosition).toBe(90);
      for (let n = 0; n < 6000 && next.PathIsActive; n++) {
        next.fixedUpdate(DT); for (const d of [...actual.joints, actual.rail]) d.update(DT);
      }
      expect(next.PathIsFinished).toBe(true);
      expect(actual.joints[0].currentPosition).toBe(90);
      if (rail) expect(actual.rail.currentPosition).toBe(900);
    } finally { next.dispose(); nextControl.dispose(); }
  });

  it.each(['undo', 'redo'] as const)('%s mid-run changes future planning without changing the active segment', async action => {
    // RED main: external.ts:116/332 sees edit/undo/redo as config changes and cancels the active rail PTP.
    const actual = rig(true), control = rig(true);
    enterLast(actual, 'PointToPoint'); enterLast(control, 'PointToPoint');
    await edit(actual, 1, { railMm: 900 });
    expect(actual.doc.getSnapshot().opCount, 'one document history step').toBe(1);
    actual.tick(DT); control.tick(DT);
    expect.soft(sample(actual), 'edit cannot perturb this tick').toEqual(sample(control));
    await actual.doc.undo();
    expect(actual.points[1].ExternalAxisPos).toBe(600);
    actual.tick(DT); control.tick(DT);
    expect.soft(sample(actual), 'undo cannot perturb this tick').toEqual(sample(control));
    if (action === 'redo') {
      await actual.doc.redo();
      expect(actual.points[1].ExternalAxisPos).toBe(900);
      actual.tick(DT); control.tick(DT);
      expect.soft(sample(actual), 'redo cannot perturb this tick').toEqual(sample(control));
    }
    sameRemainder(actual, control);
    nextApproach(actual, 60, action === 'redo' ? 900 : 600);
  });
});

describe('J0-F review regressions', () => {
  it.each(['move-successor-later', 'move-successor-earlier', 'move-other-before-successor'] as const)
  ('keeps the replacement occurrence after remove + reorder (%s)', change => {
    const h = rig(false, 'PointToPoint', [0, 20, 40, 60, 80]);
    const arrivals: RVIKTarget[] = [];
    for (const t of h.points) {
      const action = t.onAtTarget.bind(t);
      vi.spyOn(t, 'onAtTarget').mockImplementation(() => { arrivals.push(t); action(); });
    }
    start(h); until(h, () => h.path.NumTarget === 1);
    for (let n = 0; n < 5; n++) h.tick(DT);
    h.path.removeTarget(1);
    // The removed target's replacement is T2. Reordering follows that
    // occurrence, while the active motion and its arrival index stay frozen.
    if (change === 'move-successor-later') h.path.reorderTargets(1, 2);
    if (change === 'move-successor-earlier') h.path.reorderTargets(1, 0);
    if (change === 'move-other-before-successor') h.path.reorderTargets(3, 1);
    expect(h.joints[0].targetPosition).toBe(20);
    h.run(6000, DT);
    const remainder = change === 'move-successor-later' ? [2, 4]
      : change === 'move-successor-earlier' ? [2, 0, 3, 4] : [2, 3];
    expect(arrivals).toEqual([h.points[0], h.points[1], ...remainder.map(i => h.points[i])]);
    expect(h.events.filter(e => e.type === 'target-reached')[1].index).toBe(1);
    expect(h.path.PathIsFinished).toBe(true);
  });

  it('keeps the removed terminal at the end when earlier points are reordered', () => {
    const h = rig(false, 'PointToPoint', [0, 20, 40]);
    start(h); until(h, () => h.path.NumTarget === 2);
    h.path.removeTarget(2); h.path.reorderTargets(0, 1);
    h.run(6000, DT);
    expect(h.path.PathIsFinished).toBe(true);
    expect(h.joints[0].currentPosition).toBe(40);
    expect(h.events.filter(e => e.type === 'target-reached').map(e => e.index)).toEqual([0, 1, 2]);
  });

  it('does not repeat segments after editing a path with a duplicated home occurrence', () => {
    enableBlend();
    const h = rig(false, 'PointToPoint', [0, 20, 40, 60]);
    const home = h.points[0], arrivals: RVIKTarget[] = [];
    h.path.insertTarget(3, home);
    for (const t of h.points) {
      const action = t.onAtTarget.bind(t);
      vi.spyOn(t, 'onAtTarget').mockImplementation(() => { arrivals.push(t); action(); });
    }
    for (const d of h.joints) { d.Acceleration = 1000; d.Jerk = 10000; }
    h.points[2].EnableBlending = true; h.points[2].BlendRadius = 10;
    start(h); until(h, () => h.batches.length === 1);
    // A structural edit shifts the second occurrence while it belongs to a frozen window.
    const inserted = new RVIKTarget(new Object3D()); inserted.AxisPos = angles(90);
    h.path.insertTarget(0, inserted);
    h.run(6000, DT);
    expect(h.path.PathIsFinished).toBe(true);
    expect(arrivals).toEqual([home, h.points[1], h.points[2], home, h.points[3]]);
    expect(h.events.filter(e => e.type === 'target-reached').map(e => e.index)).toEqual([0, 1, 2, 3, 5]);
  });

  it.each([false, true])('removing the current plain target continues at its successor, if present (last=%s)', last => {
    const h = rig(false, 'PointToPoint', last ? [0, 20] : [0, 20, 40]);
    start(h); until(h, () => h.path.NumTarget === 1);
    for (let n = 0; n < 5; n++) h.tick(DT);
    h.path.removeTarget(1);
    h.run(6000, DT);
    expect(h.path.PathIsFinished).toBe(true);
    expect(h.joints[0].currentPosition).toBe(last ? 20 : 40);
    expect(h.events.filter(e => e.type === 'target-reached').map(e => e.index)).toEqual(last ? [0, 1] : [0, 1, 1]);
  });

  it.each([false, true])('removing the current blend terminal continues at its successor, if present (last=%s)', last => {
    enableBlend();
    const h = blendRig(false);
    until(h, () => h.path.CurrentTarget === h.points[2]);
    if (last) { h.path.removeTarget(4); h.path.removeTarget(3); }
    h.path.removeTarget(2);
    h.run(6000, DT);
    expect(h.path.PathIsFinished).toBe(true);
    expect(h.joints[0].currentPosition).toBe(last ? 40 : 80);
    expect(h.events.filter(e => e.type === 'target-reached').map(e => e.index)).toEqual(last ? [0, 1, 2] : [0, 1, 2, 2, 3]);
  });

  it('cancels an ownership resume with missing frozen motion by name', () => {
    const h = rig(false); enterLast(h, 'PointToPoint');
    const owner = { name: 'J0-G corrupt state pause' };
    try {
      claimAxes(h.joints, owner); h.tick(DT);
      Reflect.set(h.path, '_activeSegment', null);
      releaseAxes(owner);
      expect(h.path.PathIsActive).toBe(false);
      expect(h.events).toContainEqual(expect.objectContaining({ type: 'cancelled',
        reason: expect.stringContaining('active-segment-missing') }));
    } finally { releaseAxes(owner); }
  });

  it('plans the first LIN blend corner from the frozen previous destination', async () => {
    enableBlend();
    const actual = rig(false, 'Linear', [0, 20, 40, 60]), control = rig(false, 'Linear', [0, 20, 40, 60]);
    for (const h of [actual, control]) {
      h.points[1].InterpolationToTarget = 'PointToPoint';
      h.points[2].EnableBlending = true; h.points[2].BlendRadius = 30;
      h.points[3].node.position.set(0.4, 0.2, 0);
      h.railNode.updateMatrixWorld(true);
      start(h); until(h, () => h.path.NumTarget === 1);
      for (let n = 0; n < 5; n++) h.tick(DT);
    }
    await edit(actual, 1, { q: 30, position: [0.3, 0.1, 0] });
    until(actual, () => actual.batches.length === 1);
    until(control, () => control.batches.length === 1);
    expect(actual.batches[0]).toEqual(control.batches[0]);
    expect(actual.batches[0][0].corner).toMatchObject({ kind: 'lin-lin', mm: expect.closeTo(30, 8),
      fractionPred: expect.closeTo(0.15, 8), fractionSucc: expect.closeTo(0.15, 8) });
    expect(actual.batches[0][0].radiusMm).toBe(30);
    sameRemainder(actual, control);
  });

  it.each([false, true])('ownership resume cannot turn a frozen plain segment into a new blend chain (rail=%s)', async rail => {
    enableBlend();
    const h = rig(rail, 'PointToPoint', [0, 20, 40]);
    for (const d of [...h.joints, h.rail]) { d.Acceleration = 1000; d.Jerk = 10000; }
    h.points[1].WaitForSeconds = 1;
    start(h); until(h, () => h.path.NumTarget === 1);
    for (let n = 0; n < 5; n++) h.tick(DT);
    const owner = { name: 'J0-G plain pause' };
    try {
      claimAxes([...h.joints, ...(rail ? [h.rail] : [])], owner); h.tick(DT);
      await edit(h, 1, { q: 30, position: [0.3, 0, 0], railMm: 300 });
      const t = h.points[1], nodePath = h.registry.getPathForNode(t.node)!;
      await h.doc.applyOp(makeSceneComposite('Enable point blending', [
        ['EnableBlending', true], ['BlendRadius', 10], ['WaitForSeconds', 0],
      ].map(([fieldName, value]) => ({ ...header(), kind: 'setField' as const, nodePath,
        componentType: 'IKTarget', fieldName: fieldName as string, value,
        prev: t.node.userData.realvirtual.IKTarget[fieldName as string] }))));
      expect(t.EnableBlending).toBe(true); expect(t.BlendRadius).toBe(10); expect(t.WaitForSeconds).toBe(0);
      const arrivalPoses: number[][] = [];
      const unlisten = h.path.addRunListener(e => {
        if (e.type === 'target-reached' && e.index === 1)
          arrivalPoses.push([...h.joints, ...(rail ? [h.rail] : [])].map(d => d.currentPosition));
      });
      releaseAxes(owner);
      until(h, () => h.path.LastTarget === t);
      unlisten();
      expect(h.batches).toHaveLength(0);
      // Arrival has zero dwell: a plain PTP starts its successor before the
      // drive update in this same tick. Sample the frozen endpoint at arrival.
      expect(arrivalPoses).toEqual([[...angles(20), ...(rail ? [200] : [])]]);
      h.run(6000, DT);
      h.path.startPath(); until(h, () => h.batches.length === 1);
      expect(h.batches[0][0].axisPos).toEqual(angles(30));
    } finally { releaseAxes(owner); }
  });

  it.each([false, true])('ownership resume retains the edited active PTP destination (rail=%s)', async rail => {
    const h = rig(rail);
    enterLast(h, 'PointToPoint');
    await edit(h, 1, { q: 90, position: [0.9, 0, 0], railMm: 900 });
    const owner = { name: 'J0-F ownership pause' };
    try {
      claimAxes([...h.joints, ...(rail ? [h.rail] : [])], owner);
      h.tick(DT);
      releaseAxes(owner);
      h.run(6000, DT);
      expect(h.path.PathIsFinished).toBe(true);
      expect(h.joints[0].currentPosition).toBe(60);
      if (rail) expect(h.rail.currentPosition).toBe(600);
    } finally { releaseAxes(owner); }
  });

  it.each([false, true])('next LIN starts at the frozen previous destination after a pose/rail edit (rail=%s)', async rail => {
    const actual = rig(rail, 'Linear', [0, 60, 100]), control = rig(rail, 'Linear', [0, 60, 100]);
    actual.points[1].InterpolationToTarget = control.points[1].InterpolationToTarget = 'PointToPoint';
    start(actual); start(control);
    until(actual, () => actual.path.NumTarget === 1);
    until(control, () => control.path.NumTarget === 1);
    for (let n = 0; n < 10; n++) { actual.tick(DT); control.tick(DT); }
    await edit(actual, 1, { q: 90, position: [0.9, 0.1, 0], railMm: 900 });
    sameRemainder(actual, control);
    expect(actual.events.filter(e => e.type === 'lin-fallback')).toEqual([]);
    expect(actual.joints[0].currentPosition).toBe(100);
    if (rail) expect(actual.rail.currentPosition).toBe(1000);
  });

  it.each((['ownership', 'live'] as const).flatMap(reason => ([false, true] as const).map(rail => [reason, rail] as const)))
  ('blend %s resume retains the advanced target snapshot (rail=%s)', async (reason, rail) => {
    enableBlend();
    const h = blendRig(rail);
    until(h, () => h.path.CurrentTarget === h.points[2]);
    await edit(h, 2, { q: 90, position: [0.9, 0, 0] });
    const owner = { name: 'J0-F blend pause' };
    try {
      if (reason === 'ownership') {
        claimAxes([...h.joints, ...(rail ? [h.rail] : [])], owner); h.tick(DT); releaseAxes(owner);
      } else {
        h.joints[0].liveControlled = true; h.tick(DT);
        h.joints[0].liveControlled = false; h.tick(DT);
      }
      until(h, () => h.path.CurrentTarget !== h.points[2]);
      expect(h.joints[0].currentPosition, 'advanced frozen target, not edited target or first chain target').toBe(40);
      if (rail) expect(h.rail.currentPosition).toBe(400);
      expect(h.events.some(e => e.type === 'cancelled')).toBe(false);
    } finally { releaseAxes(owner); }
  });

  it.each(['insert', 'remove', 'reorder'] as const)('a blend keeps its planned target identities after a structural %s', change => {
    enableBlend();
    const h = blendRig(false);
    if (change === 'insert') {
      const inserted = new RVIKTarget(new Object3D()); inserted.AxisPos = angles(90);
      h.path.insertTarget(2, inserted);
    }
    if (change === 'remove') h.path.removeTarget(2);
    if (change === 'reorder') h.path.reorderTargets(2, 3);
    until(h, () => h.path.LastTarget === h.points[1]);
    expect(h.path.CurrentTarget, 'the next command belongs to the frozen window').toBe(h.points[2]);
    h.run(6000, DT);
    expect(h.path.PathIsFinished).toBe(true);
    expect(h.joints[0].currentPosition).toBe(80);
    expect(h.events.some(e => e.type === 'cancelled')).toBe(false);
  });

  it.each(['failed', 'stopped'] as const)('blend %s selects its frozen motion by target identity after insertion', outcome => {
    enableBlend();
    const h = blendRig(false);
    const inserted = new RVIKTarget(new Object3D()); inserted.AxisPos = angles(90);
    h.path.insertTarget(0, inserted);
    until(h, () => h.path.LastTarget === h.points[1]);
    expect(h.path.CurrentTarget).toBe(h.points[2]);
    vi.spyOn(h.blendDrivers![0], 'poll').mockReturnValue({ done: 1,
      failed: outcome === 'failed' ? 'J0-F kernel failure' : null,
      corners: [], stopped: outcome === 'stopped' });
    h.tick(DT);
    expect(h.path.CurrentTarget).toBe(h.points[2]);
    expect(h.joints[0].targetPosition, 'identity lookup survives the shifted runtime index').toBe(40);
  });
});


describe('J0 / plan-2461 merge: frozen tool planning', () => {
  const notice = () => getProblems().filter(p => p.code === 'ik-path-tool-change-deferred');

  function toolService(h: Harness) {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
    const state = { revision: 0, tool: null as Object3D | null };
    const provider = Object.assign(() => null, { toolState: () => state });
    setRobotToolTcpProvider(provider);
    const seat = new RVToolSeat(new Object3D()); seat.Robot = h.robot;
    const changes: { action: string; positions: number[]; moving: boolean }[] = [];
    const unregister = registerRobotToolChangePort({
      availability: () => null,
      change: (_robot, node, action) => {
        changes.push({ action, positions: h.joints.map(d => d.currentPosition),
          moving: h.joints.some(d => d.isRunning || d.currentSpeed !== 0 || d.positionOverwrite) });
        state.revision++; state.tool = action === 'take' ? node : null;
        return { ok: true };
      },
      transformOf: () => null, authoredPoseOf: () => null, refresh() {}, reset() {},
    });
    return { seat, state, changes, dispose() {
      unregister(); seat.dispose(); setRobotToolTcpProvider(null); vi.unstubAllGlobals();
    } };
  }

  it.each([false, true])('None -> Take in a copied blend window changes only on the next planning (rail=%s)', rail => {
    enableBlend();
    const h = rig(rail, 'PointToPoint', [0, 20, 40]);
    const control = rig(rail, 'PointToPoint', [0, 20, 40]);
    for (const r of [h, control]) {
      r.joints.forEach(d => { d.Acceleration = 1000; d.Jerk = 10000; });
      r.rail.Acceleration = 1000; r.rail.Jerk = 10000;
      r.points[1].EnableBlending = true; r.points[1].BlendRadius = 10;
    }
    const service = toolService(h);
    try {
      start(h); start(control);
      until(h, () => h.batches.length === 1);
      until(control, () => control.batches.length === 1);
      h.points[2].ToolSeat = service.seat; h.points[2].ToolChange = 'Take';
      sameRemainder(h, control);
      expect(service.changes).toEqual([]);
      expect(notice()).toHaveLength(1); expect(notice()[0].severity).toBe('info');
      const batches = h.batches.length;
      h.path.startPath(); until(h, () => h.path.PathIsFinished);
      expect(h.batches).toHaveLength(batches);
      expect(service.changes).toEqual([{ action: 'take', positions: angles(40), moving: false }]);
      expect(notice()).toHaveLength(0);
    } finally { service.dispose(); }
  });

  it('Take -> None retains the planned stop/change this pass and becomes normal on the next pass', () => {
    const h = rig(false, 'PointToPoint', [0, 20]);
    const service = toolService(h);
    try {
      h.points[1].ToolChange = 'Take'; h.points[1].ToolSeat = service.seat;
      start(h); until(h, () => h.path.NumTarget === 1);
      h.points[1].ToolChange = 'None';
      until(h, () => h.path.PathIsFinished);
      expect(service.changes).toEqual([{ action: 'take', positions: angles(20), moving: false }]);
      expect(notice()).toHaveLength(1);
      h.path.startPath(); until(h, () => h.path.PathIsFinished);
      expect(service.changes).toHaveLength(1); expect(notice()).toHaveLength(0);
      h.path.reset(); expect(notice()).toHaveLength(0);
    } finally { service.dispose(); }
  });

  it.each([['Pick', false], ['Place', false], ['PickAndPlace', true], ['Pick', true], ['Place', true]] as const)
  ('Rule A: frozen Take executes and defers live %s (PickAndPlace=%s) until the next planning', (action, pickAndPlace) => {
    const h = rig(false, 'PointToPoint', [0, 20, 40]);
    const service = toolService(h), target = h.points[1];
    const pick = vi.fn(), place = vi.fn();
    h.context.signalStore.register('Arrival', 'Signals/Arrival', false, 'PLCInputBool');
    target.setSignalAddr = 'Signals/Arrival';
    target.gripTarget = { pick, place } as unknown as NonNullable<RVIKTarget['gripTarget']>;
    const signalsAtChange: boolean[] = [], performChange = service.seat.change.bind(service.seat);
    const change = vi.spyOn(service.seat, 'change').mockImplementation((...args) => {
      signalsAtChange.push(h.context.signalStore.getBoolByPath('Signals/Arrival'));
      return performChange(...args);
    });
    const arrival = vi.spyOn(target, 'onAtTarget');
    try {
      target.ToolChange = 'Take'; target.ToolSeat = service.seat;
      start(h); until(h, () => h.path.NumTarget === 1);
      expect(h.path.toolChangeFailure).toBeNull();
      target.ToolChange = 'None'; target.PickAndPlace = pickAndPlace; target[action] = true;
      if (action === 'PickAndPlace') target.Pick = target.Place = true;
      expect(h.context.signalStore.getBoolByPath('Signals/Arrival')).toBe(false);
      until(h, () => h.events.some(e => e.type === 'target-reached' && e.index === 1));
      expect(h.path.toolChangeFailure).toBeNull();
      expect(h.events.some(e => e.type === 'held')).toBe(false);
      expect(service.changes).toEqual([{ action: 'take', positions: angles(20), moving: false }]);
      expect(pick).not.toHaveBeenCalled(); expect(place).not.toHaveBeenCalled();
      expect(change).toHaveBeenCalledTimes(1); expect(arrival).toHaveBeenCalledTimes(1);
      expect(change.mock.invocationCallOrder[0]).toBeLessThan(arrival.mock.invocationCallOrder[0]);
      expect(signalsAtChange).toEqual([false]);
      expect(h.context.signalStore.getBoolByPath('Signals/Arrival')).toBe(true);
      expect((h.path as unknown as Record<string, unknown>)._pendingReset).toEqual({
        addr: 'Signals/Arrival', at: expect.any(Number),
      });
      expect(notice()).toHaveLength(1);
      expect(notice()[0]).toEqual(expect.objectContaining({ severity: 'info',
        detail: expect.stringContaining('applies from the next run'),
      }));
      until(h, () => h.path.PathIsFinished);
      expect(pick).not.toHaveBeenCalled(); expect(place).not.toHaveBeenCalled();
      // Every candidate becomes an ordinary Pick point at the next planning.
      target.PickAndPlace = true; target.Pick = true; target.Place = false;
      h.path.startPath(); until(h, () => h.path.PathIsFinished);
      expect(target.ToolChange).toBe('None');
      expect(change).toHaveBeenCalledTimes(1);
      expect(service.changes).toHaveLength(1);
      expect(pick).toHaveBeenCalledTimes(1); expect(place).not.toHaveBeenCalled();
      expect(h.path.toolChangeFailure).toBeNull(); expect(notice()).toHaveLength(0);
    } finally { service.dispose(); }
  });

  it.each([false, true])('ownership re-dispatch records the current tool revision for the successor LIN (rail=%s)', async rail => {
    const h = rig(rail, 'Linear', [0, 20, 30]);
    const service = toolService(h), owner = { name: 'Tool change at ownership standstill' };
    const drives = [...h.joints, ...(rail ? [h.rail] : [])];
    try {
      start(h); until(h, () => h.path.NumTarget === 1);
      for (let n = 0; n < 10; n++) h.tick(DT);
      expect(h.events.filter(e => e.type === 'lin-fallback')).toEqual([]);
      claimAxes(drives, owner); h.tick(DT);
      expect(drives.every(d => !d.isRunning && d.currentSpeed === 0)).toBe(true);
      // The tool service revises the effective TCP while the axes remain stopped.
      const chain = h.robot.getJointChain()!;
      chain.tcpLocalOffset = [.12, 0, 0];
      service.state.revision++; service.state.tool = service.seat.node;
      const measured = chainFk(chain, h.joints.map(d => d.currentPosition)).tcp;
      const expected = [...measured.pos], railAtPause = h.rail.currentPosition;
      if (rail) expected[0] -= railAtPause * .001;
      await edit(h, 1, { q: 25, position: [.25, 0, 0], railMm: 250 });
      const solveAt = h.solves.length;
      releaseAxes(owner);
      const resumed = h.solves[solveAt];
      expect(resumed, 'resume solves the measured TCP start').toBeDefined();
      resumed.pos.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 9));
      resumed.quat.forEach((v, i) => expect(v).toBeCloseTo(measured.quat[i], 9));
      until(h, () => h.path.NumTarget === 2);
      const successor = h.solves[h.solves.length - 2];
      successor.pos.forEach((v, i) => expect(v).toBeCloseTo([.2, 0, 0][i], 9));
      expect(h.events.filter(e => e.type === 'lin-fallback')).toEqual([]);
      until(h, () => h.path.PathIsFinished);
      expect(h.joints[0].currentPosition).toBeCloseTo(30, 9);
      if (rail) expect(h.rail.currentPosition).toBeCloseTo(300, 9);
    } finally { releaseAxes(owner); service.dispose(); }
  });

  it('deferred tracking avoids entry iterators and stops scanning already-notified targets', () => {
    const h = rig(false), owner = { name: 'Observe planned tool edits only' };
    start(h); until(h, () => h.path.NumTarget === 1);
    claimAxes(h.joints, owner);
    try {
      const targets = Array.from({ length: 128 }, (_, i) => {
        const target = new RVIKTarget(new Object3D()); target.node.name = `Planned${i}`;
        return target;
      });
      h.path.planToolChanges(targets, targets.map(t => new IKPathMotionSnapshot(t)));
      let reads = 0;
      for (const target of targets) Object.defineProperty(target, 'ToolChange', {
        configurable: true, get() { reads++; return 'Take'; },
      });
      const planned = (h.path as unknown as { _plannedTools: Map<RVIKTarget, IKPathMotionSnapshot> })._plannedTools;
      const entries = vi.spyOn(planned, Symbol.iterator);
      h.tick(DT);
      expect(entries, 'no allocating Map entry iterator on a fixed tick').not.toHaveBeenCalled();
      expect(reads).toBe(128); expect(notice()).toHaveLength(1);
      for (let n = 0; n < 10; n++) h.tick(DT);
      expect(reads, 'one notice per target needs no further polling until replanning').toBe(128);
      h.path.planToolChanges(targets, targets.map(t => new IKPathMotionSnapshot(t)));
      expect(notice()).toHaveLength(0);
    } finally { releaseAxes(owner); }
  });

  it.each([false, true])('LIN after a P2 change starts measured; LIN P4 uses frozen P3 (rail=%s)', async rail => {
    const h = rig(rail, 'Linear', [0, 10, 20, 30]);
    const service = toolService(h);
    try {
      h.points[1].ToolChange = 'Take'; h.points[1].ToolSeat = service.seat;
      start(h); until(h, () => h.path.NumTarget === 2);
      const measured = chainFk(h.robot.getJointChain()!, angles(10)).tcp;
      const expected = [...measured.pos];
      if (rail) expected[0] += -100 * .001; // RAIL LinearX maps to -X.
      const first = h.solves[h.solves.length - 2];
      first.pos.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 9));
      await edit(h, 2, { q: 25, position: [.25, 0, 0] });
      until(h, () => h.path.NumTarget === 3);
      const second = h.solves[h.solves.length - 2];
      second.pos.forEach((v, i) => expect(v).toBeCloseTo([.2, 0, 0][i], 9));
      expect(h.events.filter(e => e.type === 'lin-fallback')).toEqual([]);
      until(h, () => h.path.PathIsFinished);
    } finally { service.dispose(); }
  });

  it('reset retires a deferred ToolChange notice before the next planning', () => {
    const h = rig(false, 'PointToPoint', [0, 20]);
    start(h); until(h, () => h.path.NumTarget === 1);
    h.points[1].ToolChange = 'Take'; h.tick(DT);
    expect(notice()).toHaveLength(1);
    h.path.reset(); expect(notice()).toHaveLength(0);
  });

  it('ExpectedTool edit is frozen through ownership resume and checked on the next dispatch', () => {
    const h = rig(false, 'PointToPoint', [0, 20, 40]);
    const service = toolService(h);
    try {
      service.state.tool = service.seat.node;
      h.points[1].ExpectedTool = service.seat.node;
      start(h); until(h, () => h.path.NumTarget === 1);
      h.points[1].ExpectedTool = h.points[2].ExpectedTool = new Object3D();
      const owner = { name: 'ExpectedTool edit pause' };
      claimAxes(h.joints, owner); releaseAxes(owner);
      expect(h.path.toolChangeFailure).toBeNull();
      const commands = h.joints.map(d => vi.spyOn(d, 'startMove'));
      until(h, () => h.path.toolChangeFailure !== null);
      expect(h.path.toolChangeFailure).toBe('tool-change-unexpected-tool');
      commands.forEach(spy => expect(spy).not.toHaveBeenCalled());
      expect(h.joints.map(d => d.currentPosition)).toEqual(angles(20));
    } finally { service.dispose(); }
  });
});
