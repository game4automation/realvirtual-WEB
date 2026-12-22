// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
// plan-2561 V1: real sequencer/drives/external profiles, with the same Cobot
// solver double and shared replay rig as ik-path-active-target-frozen.node.test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { ikSolverRegistry, type JointChainParams } from '../src/core/engine/rv-ik-solver';
import { RVIKPath, pathBlendSlot } from '../src/core/engine/rv-ik-path';
import { RVIKPathStep } from '../src/core/engine/rv-ik-path-step';
import { RVSerialContainer, StepState } from '../src/core/engine/rv-logic-step';
import { runPath } from '../src/plugins/mcp-bridge/rv-mcp-robot-run';
import { createPathBlendRun } from '../src/core/engine/rv-ik-path-blend';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { claimAxes, releaseAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { registerExternalAxisLink, resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { resetSlotAuthority, claimLiveControl, claimForced, releaseForced, makeSlotId } from '../src/core/engine/rv-slot-authority';
import { slotCommand } from '../src/core/engine/rv-slot-io';
import { controlSlotAuthorityWork, invalidateControlSlotPaths } from '../src/core/engine/rv-control-slot-authority';
import { invalidateRobotAuthority } from '../src/core/engine/rv-robot-motion-authority';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { CoreSubsystems, type CoreSubsystemsHost } from '../src/core/engine/rv-core-subsystems';
import { ContinuousRunner } from '../src/core/material-flow/continuous-runner';
import { RVDynamicAxis } from '../src/core/engine/rv-dynamic-axis';
import { bindDynamicAxis } from '../src/core/engine/rv-axis-contract';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import type { PathBlendTargetSpec } from '../src/core/engine/rv-path-blend-port';
import { buildRig, RAIL, SIX, type Rig } from './helpers/external-axis-rig';

const DT = 0.01;
const q = (value: number) => [value, 0, 0, 0, 0, 0];
const fixtures: Rig[] = [];
beforeEach(() => {
  releaseAllAxes(); resetExternalAxisLinks(); resetSlotAuthority();
  setDriveSpeedOverride(1); ikSolverRegistry.resetLiveSolveClaims();
  ikSolverRegistry.register({ tier: 'pro', maxRobots: Infinity, canBlend: true,
    solvePieper: () => { throw new Error('Use the Cobot test seam'); },
    solveCobot: (_chain, pos) => [{ angles: q(pos[0] * 100), reachable: true }],
  });
});
afterEach(() => {
  fixtures.splice(0).reverse().forEach(h => { const robot = h.path.robot; h.path.dispose(); robot?.dispose(); });
  pathBlendSlot.createRun = null; releaseAllAxes(); resetExternalAxisLinks();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  resetSlotAuthority(); vi.restoreAllMocks(); setDriveSpeedOverride(1);
});

function rig(options: { rail?: boolean; lin?: boolean; hold?: boolean; qs?: number[] } = {}) {
  const qs = options.qs ?? [0, 60];
  const h = buildRig(SIX({ speed: 50, accel: 100, useAccel: true }), RAIL,
    qs.map(value => ({ axisPos: q(value), railMm: value * 10 })), options.rail ?? false);
  fixtures.push(h);
  const robot = h.registry.getAll<RVRobotIK>('RobotIK')[0].instance;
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
  h.registry.registerNode('Robot/Path', h.path.node);
  h.path.targets.forEach((t, i) => {
    h.path.node.add(t.node);
    t.node.position.set(qs[i] / 100, 0, 0);
    t.InterpolationToTarget = i && options.lin ? 'Linear' : 'PointToPoint';
    t.LinearSpeedToTarget = 200; t.LinearAcceleration = 1000;
  });
  h.railNode.updateMatrixWorld(true);
  const store = h.context.signalStore;
  for (const [name, type] of [['hold', 'PLCOutputBool'], ['start', 'PLCOutputBool'],
    ['started', 'PLCInputBool'], ['ended', 'PLCInputBool'], ['wait', 'PLCOutputBool']] as const) {
    store.register(name, name, false, type);
  }
  const reapply = new SignalReapplyRegistry();
  const writer = createSignalWriter(store, 'test:hold:plc', 'interface');
  h.path.SignalHold = options.hold === false ? null : 'hold';
  h.path.SignalStart = 'start'; h.path.SignalIsStarted = 'started'; h.path.SignalEnded = 'ended';
  h.path.init({ ...h.context, reapply });
  const hold = (value: boolean) => writer.set('hold', value);
  return { ...h, robot, store, writer, hold, reapply };
}
type Harness = ReturnType<typeof rig>;

function until(h: Harness, condition: () => boolean, limit = 6000): void {
  for (let n = 0; !condition() && n < limit; n++) h.tick(DT);
  expect(condition(), 'fixture reached the requested phase').toBe(true);
}
function sample(h: Harness) {
  return [h.path.PathIsActive, h.path.PathIsFinished, h.path.NumTarget,
    h.path.WaitForSignal, ...[...h.joints, h.rail].flatMap(d =>
      [d.currentPosition, d.commandedPosition, d.targetPosition, d.targetSpeed, d.positionOverwrite])];
}
function phase(path: RVIKPath) {
  return ['_simTime', '_linPos', '_linSpeed', '_linDecel', '_activeMoving',
    '_checkNextTargetTimer', '_waitForStartTimer', '_ptpRampActive']
    .map(key => Reflect.get(path, key));
}
function freeze(h: Harness, ticks = 100): void {
  const before = sample(h), state = phase(h.path), events = [...h.events];
  const outputs = [h.store.getBoolByPath('started'), h.store.getBoolByPath('ended')];
  h.hold(true);
  for (let n = 0; n < ticks; n++) {
    h.tick(DT);
    expect(sample(h)).toEqual(before);
    expect(phase(h.path)).toEqual(state);
    expect(h.events).toEqual(events);
    expect([h.store.getBoolByPath('started'), h.store.getBoolByPath('ended')]).toEqual(outputs);
  }
}
function sameRemainder(h: Harness, reference: Harness): void {
  h.hold(false);
  for (let n = 0; n < 6000 && (h.path.PathIsActive || reference.path.PathIsActive); n++) {
    h.tick(DT); reference.tick(DT);
    expect(sample(h), 'released trajectory equals the unpaused trajectory tick for tick').toEqual(sample(reference));
  }
  expect(h.path.PathIsFinished).toBe(true);
  expect(reference.path.PathIsFinished).toBe(true);
  expect(h.events).toEqual(reference.events);
}

describe('IKPath SignalHold', () => {
  it.each([false, true])('holds PTP phase and every own axis, including rail=%s', rail => {
    const h = rig({ rail }), reference = rig({ rail });
    h.path.startPath(); reference.path.startPath();
    for (let n = 0; n < 25; n++) { h.tick(DT); reference.tick(DT); }
    expect(h.joints[0].currentPosition).toBeGreaterThan(0);
    expect(h.joints[0].currentPosition).toBeLessThan(60);
    freeze(h);
    const before = [...h.joints, h.rail].map(d => d.currentPosition);
    h.hold(false); h.tick(DT); reference.tick(DT);
    [...h.joints, h.rail].forEach((d, i) =>
      expect(Math.abs(d.currentPosition - before[i])).toBeLessThanOrEqual((i === 6 ? 500 : 50) * DT + 1e-9));
    sameRemainder(h, reference);
  });

  it('holds real LIN interpolation and resumes with TCP delta <= v*dt', () => {
    const h = rig({ lin: true }), reference = rig({ lin: true });
    h.path.startPath(); reference.path.startPath();
    for (let n = 0; n < 40; n++) { h.tick(DT); reference.tick(DT); }
    expect(Reflect.get(h.path, '_linActive')).toBe(true);
    expect(h.events.some(e => e.type === 'lin-fallback')).toBe(false);
    const x = h.joints[0].currentPosition / 100;
    freeze(h, 200);
    h.hold(false); h.tick(DT); reference.tick(DT);
    expect(h.joints[0].currentPosition / 100 - x).toBeGreaterThan(0);
    expect(h.joints[0].currentPosition / 100 - x).toBeLessThanOrEqual(0.2 * DT + 1e-12);
    sameRemainder(h, reference);
  });

  it('freezes a WaitForSeconds timer and the exact remaining dwell', () => {
    const h = rig(), reference = rig();
    for (const r of [h, reference]) { r.path.targets[0].WaitForSeconds = 0.5; r.path.startPath(); }
    for (let n = 0; n < 15; n++) { h.tick(DT); reference.tick(DT); }
    expect(Reflect.get(h.path, '_checkNextTargetTimer')).toBeGreaterThan(0);
    freeze(h, 150);
    sameRemainder(h, reference);
  });

  it('ignores a wait signal during hold, then advances once on release', () => {
    const h = rig();
    h.path.targets[0].WaitForSignal = 'wait';
    h.path.targets[0].init(h.context);
    h.path.startPath();
    until(h, () => h.path.WaitForSignal);
    h.hold(true); h.writer.set('wait', true);
    for (let n = 0; n < 50; n++) h.tick(DT);
    expect(h.path.WaitForSignal).toBe(true);
    expect(h.path.NumTarget).toBe(1);
    h.hold(false); h.tick(DT);
    expect(h.path.WaitForSignal).toBe(false);
    expect(h.path.CurrentTarget).toBe(h.path.targets[1]);
  });

  it('freezes at a LoopPath wrap without end/start events until released', () => {
    const h = rig({ qs: [0] });
    h.path.LoopPath = true; h.path.startPath();
    // The first target has arrived physically; the next path poll would wrap.
    expect(h.joints[0].isAtTarget).toBe(true);
    freeze(h, 100);
    expect(h.path.runSeq).toBe(1);
    h.hold(false); h.tick(DT);
    expect(h.path.runSeq).toBe(2);
    expect(h.events.map(e => e.type)).toEqual(['started', 'target-reached', 'finished', 'started']);
  });

  it('consumes a SignalStart edge during hold with no latched restart', () => {
    const h = rig();
    h.hold(true); h.writer.set('start', true);
    h.tick(DT);
    expect(h.path.PathIsActive).toBe(false);
    h.hold(false); h.tick(DT);
    expect(h.path.PathIsActive).toBe(false);
    h.writer.set('start', false); h.tick(DT);
    h.writer.set('start', true); h.tick(DT);
    expect(h.path.PathIsActive).toBe(true);
  });

  it('starts directly during Hold, freezes before axis motion, and finishes after release', () => {
    const h = rig({ qs: [60] });
    h.hold(true); h.path.startPath();
    expect(h.path.PathIsActive).toBe(true);
    expect(h.events.map(e => e.type)).toEqual(['started']);
    freeze(h);
    expect(h.joints.map(d => d.currentPosition)).toEqual([0, 0, 0, 0, 0, 0]);
    h.hold(false); until(h, () => h.path.PathIsFinished);
    expect(h.joints[0].currentPosition).toBe(60);
  });

  it('finishes a LogicStep serial container started during Hold after release', () => {
    const h = rig({ qs: [60] }), step = new RVIKPathStep(h.path);
    const root = new RVSerialContainer([step], false);
    h.hold(true); root.start();
    expect(step.state).toBe(StepState.Active);
    for (let n = 0; n < 100; n++) {
      root.fixedUpdate(DT); h.tick(DT);
      expect(h.joints.map(d => d.currentPosition)).toEqual([0, 0, 0, 0, 0, 0]);
      expect(root.state).toBe(StepState.Active);
    }
    h.hold(false);
    for (let n = 0; n < 6000 && root.state !== StepState.Finished; n++) {
      root.fixedUpdate(DT); h.tick(DT);
    }
    expect(h.path.PathIsFinished).toBe(true);
    expect(step.state).toBe(StepState.Finished);
    expect(root.state).toBe(StepState.Finished);
  });

  it('answers an MCP run during Hold with started, held and leaves it running until release', async () => {
    const h = rig({ qs: [60] }), off = vi.fn();
    const viewer = { on: vi.fn(() => off) } as unknown as Parameters<typeof runPath>[0];
    h.hold(true);
    const result = await runPath(viewer, h.path);
    expect(result).toMatchObject({ finished: false, held: true, status: 'started, held' });
    expect(result.error).toBeUndefined();
    expect(off).toHaveBeenCalledTimes(3);
    freeze(h);
    h.hold(false); until(h, () => h.path.PathIsFinished);
    expect(h.joints[0].currentPosition).toBe(60);
  });

  it.each([false, true])('auto-starts a level StartPath on release, including SignalStart held high=%s', edge => {
    const h = rig(); h.path.StartPath = true;
    h.hold(true); h.writer.set('start', edge);
    for (let n = 0; n < 25; n++) h.tick(DT);
    expect(h.path.PathIsActive).toBe(false);
    expect(h.events).toEqual([]);
    h.hold(false); h.tick(DT);
    expect(h.path.PathIsActive).toBe(true);
    expect(h.path.runSeq).toBe(1);
  });

  it.each(['finished', 'cancelled', 'config-cancelled'] as const)('never rearms a consumed StartPath after a Hold pulse (%s)', state => {
    const h = rig(); h.path.StartPath = true;
    h.tick(DT);
    expect(h.path.PathIsActive).toBe(true);
    if (state === 'finished') until(h, () => h.path.PathIsFinished);
    else if (state === 'cancelled') h.path.cancel();
    else {
      h.hold(true); h.tick(DT);
      h.path.node.userData.realvirtual.IKPath.RobotIK = { type: 'ComponentReference', address: '#missing-robot', componentType: 'RobotIK' };
      h.path.reapplyConfig('RobotIK');
    }
    const run = h.path.runSeq;
    h.hold(true); for (let n = 0; n < 20; n++) h.tick(DT);
    expect(h.path.PathIsActive).toBe(false);
    expect(Reflect.get(h.path, '_heldDrives').size).toBe(0);
    h.hold(false); for (let n = 0; n < 30; n++) h.tick(DT);
    expect(h.path.PathIsActive).toBe(false);
    expect(h.path.runSeq).toBe(run);
  });

  it('does no hold or authority work for an empty slot', () => {
    const h = rig({ hold: false }); h.path.startPath();
    const hold = vi.spyOn(h.path as unknown as { setSignalHeld(held: boolean): void }, 'setSignalHeld');
    const before = controlSlotAuthorityWork.nodePaths;
    const iterators = [...h.joints, h.rail].map(d => vi.spyOn(Reflect.get(d, '_motionHolds') as Map<object, boolean>, 'values'));
    for (let n = 0; n < 20; n++) h.tick(DT);
    expect(hold).not.toHaveBeenCalled();
    expect(controlSlotAuthorityWork.nodePaths).toBe(before);
    for (const iterator of iterators) expect(iterator).not.toHaveBeenCalled();
  });

  it('holds and releases an unwired SlotIO input commanded by a direct binding', () => {
    const h = rig({ hold: false }); h.path.startPath();
    for (let n = 0; n < 20; n++) h.tick(DT);
    const before = sample(h), state = phase(h.path);
    slotCommand(h.path, 'SignalHold', true);
    for (let n = 0; n < 50; n++) {
      h.tick(DT);
      expect(sample(h)).toEqual(before);
      expect(phase(h.path)).toEqual(state);
    }
    slotCommand(h.path, 'SignalHold', false); h.tick(DT);
    expect(h.joints[0].currentPosition).toBeGreaterThan(before[4] as number);
  });

  it.each(['signal-start', 'start-path'] as const)('keeps a held direct SlotIO level across cancel(): no motion on %s until release', trigger => {
    const h = rig({ hold: false, qs: [60] }); h.path.startPath();
    for (let n = 0; n < 20; n++) h.tick(DT);
    slotCommand(h.path, 'SignalHold', true); h.tick(DT);
    h.path.cancel();
    expect(h.path.PathIsActive).toBe(false);
    expect(h.path.signalHoldActive, 'cancel keeps the commanded Hold level').toBe(true);
    const parked = h.joints.map(d => d.currentPosition);
    if (trigger === 'signal-start') h.writer.set('start', true);
    else h.path.startPath();
    for (let n = 0; n < 50; n++) {
      h.tick(DT);
      expect(h.joints.map(d => d.currentPosition)).toEqual(parked);
    }
    slotCommand(h.path, 'SignalHold', false);
    if (trigger === 'signal-start') {
      // The edge seen during Hold was consumed; a fresh rising edge starts the path.
      h.writer.set('start', false); h.tick(DT); h.writer.set('start', true);
    }
    until(h, () => h.path.PathIsFinished);
    expect(h.joints[0].currentPosition).toBe(60);
  });

  it('reuses drive paths across held ticks, invalidating with robot authority metadata', () => {
    const h = rig(), d = h.joints[0];
    h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    // A real command claim on another drive makes the non-empty index path run.
    const slot = makeSlotId('.', 'OtherAxis', 'Drive_Simple', 'Forward');
    claimForced(slot); invalidateControlSlotPaths();
    h.hold(true); h.tick(DT);
    const before = controlSlotAuthorityWork.nodePaths;
    const paths = vi.spyOn(NodeRegistry, 'computeNodePath');
    for (let n = 0; n < 100; n++) h.tick(DT);
    expect(controlSlotAuthorityWork.nodePaths).toBe(before);
    expect(paths).not.toHaveBeenCalled();
    invalidateRobotAuthority(); h.tick(DT);
    expect(controlSlotAuthorityWork.nodePaths).toBeGreaterThan(before);
    expect(Reflect.get(h.path, '_heldDrives').has(d)).toBe(true);
    releaseForced(slot);
  });

  it('defers the frozen-target resume when an axis claim is released while Hold stays high', () => {
    const h = rig({ lin: true }), d = h.joints[0], owner = { name: 'jog' };
    h.path.startPath(); for (let n = 0; n < 40; n++) h.tick(DT);
    freeze(h, 1);
    claimAxes([d], owner);
    const resume = vi.spyOn(h.path as unknown as { resumeFrozenTarget(): void }, 'resumeFrozenTarget');
    releaseAxes(owner);
    expect(resume).not.toHaveBeenCalled();
    for (let n = 0; n < 20; n++) h.tick(DT);
    expect(resume).not.toHaveBeenCalled();
    expect(h.path.PathIsActive).toBe(true);
    h.hold(false); h.tick(DT);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it.each(['bound', 'live', 'forced'] as const)('lets a position follower take over during hold (%s), holding the other axes', mode => {
    const h = rig(), d = h.joints[0];
    h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    freeze(h, 1);
    const others = h.joints.slice(1).map(axis => axis.currentPosition);
    h.store.register('axisPosition', 'axisPosition', d.currentPosition, 'PLCOutputFloat');
    h.registry.register('Drive', NodeRegistry.computeNodePath(d.node), d);
    const follower = new RVDriveFollowPosition(d.node); follower.Position = 'axisPosition';
    follower.init(h.context);
    try {
      if (mode === 'live') { claimLiveControl('axisPosition', 'interface:axis'); d.liveControlled = true; }
      if (mode === 'forced') h.store.forceSignal('axisPosition', 23);
      else createSignalWriter(h.store, 'interface:axis', 'interface').set('axisPosition', 23);
      h.tick(DT);
      expect(d.currentPosition).toBe(23);
      expect(h.joints.slice(1).map(axis => axis.currentPosition)).toEqual(others);
      expect(Reflect.get(h.path, '_heldDrives').has(d)).toBe(false);
      follower.Position = null; d.liveControlled = false;
      h.tick(DT);
      expect(Reflect.get(h.path, '_heldDrives').has(d)).toBe(true);
      expect(d.currentPosition).toBe(23);
    } finally { follower.dispose(); }
  });

  it('releases forced control slots during hold, and re-adds the hold after the force is removed', () => {
    const h = rig(), d = h.joints[0];
    h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    freeze(h, 1);
    const slot = makeSlotId('.', NodeRegistry.computeNodePath(d.node), 'Drive_Simple', 'Forward');
    const before = d.currentPosition;
    claimForced(slot); d.targetSpeed = 20; d.startMove(50); h.tick(DT);
    expect(Reflect.get(h.path, '_heldDrives').has(d)).toBe(false);
    expect(d.currentPosition).toBeGreaterThan(before);
    const x = d.currentPosition;
    releaseForced(slot); h.tick(DT);
    expect(Reflect.get(h.path, '_heldDrives').has(d)).toBe(true);
    expect(d.currentPosition).toBe(x);
  });

  it('releases a hold synchronously when an axis claimant takes over between path and drive stages', () => {
    const h = rig(), d = h.joints[0];
    h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    freeze(h, 1);
    claimAxes([d], { name: 'manual jog' });
    expect(Reflect.get(h.path, '_signalHeld')).toBe(false);
    expect(Reflect.get(h.path, '_heldDrives').size).toBe(0);
    // Deliberately no path tick between the claim and the claimant's motion.
    d.positionOverwrite = false; d.targetSpeed = 20; d.startMove(50);
    const before = d.currentPosition; d.update(DT);
    expect(d.currentPosition).toBeGreaterThan(before);
  });

  it.each([false, true])('cancels a run on a rail link change while held (initial rail=%s), leaving path idle and rail unheld', rail => {
    const h = rig({ rail }); h.path.startPath();
    for (let n = 0; n < 20; n++) h.tick(DT);
    freeze(h, 1); h.rail.targetSpeed = 50; h.rail.startMove(100);
    const unlink = registerExternalAxisLink({ robot: h.robot, drive: h.rail, unusable: null });
    expect(h.path.PathIsActive).toBe(false);
    expect(Reflect.get(h.path, '_heldDrives').size).toBe(0);
    expect(h.events.filter(e => e.type === 'cancelled')).toHaveLength(1);
    const before = h.rail.currentPosition;
    h.rail.targetSpeed = 50; h.rail.startMove(before + 100);
    h.tick(DT);
    expect(h.rail.currentPosition).toBeGreaterThan(before);
    unlink();
    expect(h.path.PathIsActive).toBe(false);
    expect(Reflect.get(h.path, '_heldDrives').has(h.rail)).toBe(false);
    h.rail.update(DT);
    expect(h.rail.currentPosition).toBeGreaterThan(before);
  });

  it.each([false, true])('cancels rail link/unlink between segments with an empty Hold slot (initial rail=%s)', rail => {
    const h = rig({ rail, hold: false });
    const unlink = rail ? registerExternalAxisLink({ robot: h.robot, drive: h.rail, unusable: null }) : null;
    h.path.targets[0].WaitForSeconds = 1; h.path.startPath();
    until(h, () => Reflect.get(h.path, '_checkNextTargetTimer') > 0);
    expect(h.path.externalAxisMotionActive).toBe(false);
    if (unlink) unlink();
    else registerExternalAxisLink({ robot: h.robot, drive: h.rail, unusable: null });
    expect(h.path.PathIsActive).toBe(false);
    expect(Reflect.get(h.path, '_heldDrives').size).toBe(0);
    expect(h.events.filter(e => e.type === 'cancelled')).toHaveLength(1);
  });

  it.each(['before-path', 'PRE'] as const)('reset during a held LIN emits only the ordinary reset event after a %s takeover', stage => {
    const h = rig({ lin: true }), d = h.joints[0];
    h.path.startPath(); for (let n = 0; n < 40; n++) h.tick(DT);
    freeze(h, 1);
    h.registry.register('Drive', NodeRegistry.computeNodePath(d.node), d);
    h.store.register('resetPosition', 'resetPosition', 7, 'PLCOutputFloat');
    const follower = new RVDriveFollowPosition(d.node); follower.Position = 'resetPosition'; follower.init(h.context);
    try {
      if (stage === 'PRE') for (const axis of h.joints) axis.update(DT);
      else h.tick(DT);
      expect(d.currentPosition).toBe(7);
      if (stage === 'before-path') expect(Reflect.get(h.path, '_holdAxisWentExternal')).toBe(true);
      const before = h.events.length;
      h.path.reset();
      expect(h.events.slice(before)).toEqual([{ type: 'cancelled', runSeq: h.path.runSeq }]);
      expect(Reflect.get(h.path, '_holdAxisWentExternal')).toBe(false);
      expect(Reflect.get(h.path, '_heldDrives').size).toBe(0);
    } finally { follower.dispose(); }
  });

  it.each(['before-path', 'PRE'] as const)('observes Hold from a %s writer within one motion tick in the real runner order', stage => {
    const h = rig(); h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    const host: CoreSubsystemsHost = {
      isConnected: true, playback: null, logicEngine: null, ikPaths: [h.path], replayRecordings: [],
      drives: [...h.joints, h.rail], transportManager: null, tankFillManager: null, pipeFlowManager: null,
      gizmoManager: { tick: () => false }, lampManager: null, energyChainManager: null, collisionManager: null,
      markRenderDirty() {}, markShadowsDirty() {},
    };
    const core = new CoreSubsystems(host);
    const runner = new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }, core);
    try {
      const before = h.joints[0].currentPosition;
      if (stage === 'before-path') h.hold(true);
      runner.earlyTick(DT);
      // The viewer dispatches TickStage.PRE between these two runner calls;
      // this writer represents an interface flushing its incoming PLC signals.
      if (stage === 'PRE') h.hold(true);
      runner.tick(DT);
      const afterWriteTick = h.joints[0].currentPosition;
      if (stage === 'before-path') expect(afterWriteTick).toBe(before);
      else expect(afterWriteTick).toBeGreaterThan(before);
      expect(afterWriteTick - before).toBeLessThanOrEqual(50 * DT + 1e-9);
      for (let n = 0; n < 20; n++) {
        runner.earlyTick(DT); runner.tick(DT);
        expect(h.joints[0].currentPosition).toBe(afterWriteTick);
      }
    } finally { core.dispose(); }
  });

  it('lets a PRE controller take over a held drive in that same drive stage', () => {
    const h = rig(), d = h.joints[0];
    h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    freeze(h, 1); h.path.fixedUpdate(DT);
    const before = d.currentPosition, others = h.joints.slice(1).map(axis => axis.currentPosition);
    d.liveControlled = true; d.targetSpeed = 20; d.startMove(50);
    for (const axis of h.joints) axis.update(DT);
    expect(d.currentPosition).toBeGreaterThan(before);
    expect(h.joints.slice(1).map(axis => axis.currentPosition)).toEqual(others);
  });

  it.each([['before-path', false], ['PRE', false], ['before-path', true], ['PRE', true]] as const)('hands a held LIN overwrite to a bound position follower in %s (release immediately=%s)', (stage, releaseImmediately) => {
    const h = rig({ lin: true }), d = h.joints[0];
    h.path.startPath(); for (let n = 0; n < 40; n++) h.tick(DT);
    expect(Reflect.get(h.path, '_linActive')).toBe(true);
    expect(d.positionOverwrite).toBe(true);
    freeze(h, 1);
    const state = phase(h.path), others = h.joints.slice(1).map(axis => axis.currentPosition);
    if (stage === 'PRE') h.path.fixedUpdate(DT);
    h.store.register('linPosition', 'linPosition', 7, 'PLCOutputFloat');
    h.registry.register('Drive', NodeRegistry.computeNodePath(d.node), d);
    const follower = new RVDriveFollowPosition(d.node); follower.Position = 'linPosition'; follower.init(h.context);
    try {
      if (stage === 'before-path') h.path.fixedUpdate(DT);
      for (const axis of h.joints) axis.update(DT);
      expect(d.currentPosition).toBe(7);
      expect(d.positionOverwrite).toBe(false);
      expect(phase(h.path)).toEqual(state);
      expect(h.joints.slice(1).map(axis => axis.currentPosition)).toEqual(others);
      follower.Position = null;
      if (releaseImmediately) h.hold(false);
      h.tick(DT);
      expect(h.path.PathIsActive).toBe(false);
      expect(h.events.find(e => e.type === 'cancelled')?.reason).toContain('hold-axis-authority-returned');
      expect(Reflect.get(h.path, '_heldDrives').size).toBe(0);
      expect(d.currentPosition).toBe(7);
      h.hold(false);
      for (let n = 0; n < 20; n++) {
        const before = d.currentPosition;
        h.tick(DT);
        expect(Math.abs(d.currentPosition - before) / 100).toBeLessThanOrEqual(0.2 * DT + 1e-12);
      }
      expect(h.path.PathIsActive).toBe(false);
    } finally { follower.dispose(); }
  });

  it('cancels a held blend by name after external hand-back, with no release jump', () => {
    const h = rig({ qs: [0, 20, 40] }), d = h.joints[0];
    pathBlendSlot.createRun = path => createPathBlendRun(path, () => {
      let elapsed = 0;
      return {
        enqueue: () => true,
        step(dt, out) { elapsed += dt; out.fill(0); out[0] = Math.min(20, elapsed * 20); return true; },
        poll: () => ({ done: 0, failed: null, corners: [], stopped: false }),
        halt() {}, release() {},
      };
    });
    h.path.targets[1].EnableBlending = true; h.path.targets[1].BlendRadius = 10;
    h.path.startPath();
    until(h, () => Reflect.get(h.path, '_blend')?.active === true);
    for (let n = 0; n < 10; n++) h.tick(DT);
    freeze(h, 1);
    h.registry.register('Drive', NodeRegistry.computeNodePath(d.node), d);
    h.store.register('blendPosition', 'blendPosition', 7, 'PLCOutputFloat');
    const follower = new RVDriveFollowPosition(d.node); follower.Position = 'blendPosition'; follower.init(h.context);
    try {
      h.tick(DT); expect(d.currentPosition).toBe(7);
      follower.Position = null; h.tick(DT);
      expect(h.path.PathIsActive).toBe(false);
      expect(h.events.find(e => e.type === 'cancelled')?.reason).toContain('hold-axis-authority-returned');
      h.hold(false);
      for (let n = 0; n < 20; n++) {
        const before = d.currentPosition;
        h.tick(DT);
        expect(Math.abs(d.currentPosition - before)).toBeLessThanOrEqual(20 * DT + 1e-9);
      }
      expect(h.path.PathIsActive).toBe(false);
    } finally { follower.dispose(); }
  });

  it('without a bound slot is bit-identical to a path with the field absent', () => {
    const h = rig({ hold: false }), reference = rig({ hold: false });
    // Simulate a pre-field runtime as well as an authored explicit empty field.
    delete (reference.path as unknown as Record<string, unknown>).SignalHold;
    h.path.node.userData.realvirtual.IKPath.SignalHold = null;
    h.path.reapplyConfig('SignalHold');
    h.path.startPath(); reference.path.startPath();
    h.hold(true); // Unrelated signals cannot affect either trajectory.
    for (let n = 0; n < 500; n++) {
      h.tick(DT); reference.tick(DT);
      expect(sample(h)).toEqual(sample(reference));
      expect(phase(h.path)).toEqual(phase(reference.path));
    }
    expect(h.path.PathIsFinished).toBe(true);
    expect(h.events).toEqual(reference.events);
  });

  it('reset clears the held phase/axis freeze and replays the input once without store broadcast', () => {
    const h = rig();
    h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    freeze(h, 1);
    const callback = vi.spyOn(h.store, 'getBoolByPath');
    h.path.reset(); callback.mockClear();
    h.reapply.reapplyAll();
    expect(callback.mock.calls.filter(([address]) => address === 'hold')).toHaveLength(1);
    expect(Reflect.get(h.path, '_signalHeld')).toBe(false);
    expect(Reflect.get(h.path, '_holdSignalValue')).toBe(true);
    expect(h.path.NumTarget).toBe(0);
    expect(h.path.PathIsActive).toBe(false);
    expect(Reflect.get(h.path, '_linPos')).toBe(0);
    h.writer.set('hold', false); h.writer.set('start', true); h.tick(DT);
    until(h, () => h.path.PathIsFinished);
    expect(h.joints[0].currentPosition).toBe(60);
  });

  it('rebind/unbind replaces subscriptions and a held level produces no start edge', () => {
    const h = rig(); h.path.startPath();
    for (let n = 0; n < 20; n++) h.tick(DT);
    freeze(h, 1);
    h.store.register('hold2', 'hold2', false, 'PLCOutputBool');
    h.path.SignalHold = 'hold2';
    h.path.node.userData.realvirtual.IKPath.SignalHold = { type: 'ComponentReference', path: 'hold2', componentType: 'PLCOutputBool' };
    h.path.reapplyConfig('SignalHold');
    const x = h.joints[0].currentPosition;
    h.tick(DT); expect(h.joints[0].currentPosition).toBeGreaterThan(x);
    h.writer.set('hold2', true); h.tick(DT);
    const held = sample(h);
    h.writer.set('hold', false); h.tick(DT); expect(sample(h)).toEqual(held);
    h.path.node.userData.realvirtual.IKPath.SignalHold = null;
    h.path.reapplyConfig('SignalHold'); h.tick(DT);
    expect(h.joints[0].currentPosition).toBeGreaterThan(x);
    expect(h.path.runSeq).toBe(1);
  });

  it('honours live/forced input values in the same tick and never writes SignalHold', () => {
    const h = rig(); h.path.startPath();
    for (let n = 0; n < 20; n++) h.tick(DT);
    claimLiveControl('hold', 'interface:test');
    const remote = createSignalWriter(h.store, 'interface:test', 'interface');
    const reads = vi.spyOn(h.store, 'getBoolByPath');
    remote.set('hold', true);
    const x = sample(h); h.tick(DT); expect(sample(h)).toEqual(x);
    h.store.forceSignal('hold', false); h.tick(DT);
    expect(h.joints[0].currentPosition).toBeGreaterThan(x[4] as number);
    const afterRelease = sample(h);
    h.store.forceSignal('hold', true); remote.set('hold', false); h.tick(DT);
    expect(sample(h)).toEqual(afterRelease);
    expect(reads.mock.calls.some(([address]) => address === 'hold')).toBe(true);
    expect(h.store.getBoolByPath('hold')).toBe(true);
    // Only explicitly identified PLC/force writes have touched the input.
    const writes = vi.spyOn(h.store, '_setByPathFromWriter');
    for (let n = 0; n < 20; n++) h.tick(DT);
    expect(writes.mock.calls.some(([, address]) => address === 'hold')).toBe(false);
  });

  it('holds a dynamic PTP setpoint without replacing it with the lagging actual position', () => {
    const h = rig({ qs: [60] }), d = h.joints[0];
    const dynamic = new RVDynamicAxis(d.node); dynamic.drive = d;
    bindDynamicAxis(d, dynamic); d.positionOverwrite = true;
    h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    expect(d.commandedPosition).toBeGreaterThan(d.currentPosition);
    const command = d.commandedPosition;
    freeze(h, 100);
    expect(d.positionOverwrite).toBe(true);
    expect(d.commandedPosition).toBe(command);
    h.hold(false); h.tick(DT);
    expect(d.commandedPosition - command).toBeGreaterThan(0);
    expect(d.commandedPosition - command).toBeLessThanOrEqual(50 * DT + 1e-9);
  });

  it('refreshes dynamic overwrite speed bookkeeping while physical feedback moves during hold', () => {
    const h = rig({ qs: [60] }), d = h.joints[0];
    const dynamic = new RVDynamicAxis(d.node); dynamic.drive = d;
    bindDynamicAxis(d, dynamic); d.positionOverwrite = true;
    h.path.startPath(); for (let n = 0; n < 20; n++) h.tick(DT);
    h.hold(true); h.tick(DT);
    const command = d.commandedPosition;
    for (let n = 0; n < 100; n++) {
      d.currentPosition += 0.01; // physics feedback approaches the unchanged held setpoint
      h.tick(DT);
      expect(d.commandedPosition).toBe(command);
    }
    h.hold(false); h.tick(DT);
    expect(d.currentSpeed).toBe(0);
    d.currentPosition += 0.01; h.tick(DT);
    expect(d.currentSpeed).toBeCloseTo(1, 9);
  });

  it('pauses the real blend controller and its provider time without aborting/replanning', () => {
    const h = rig({ qs: [0, 20, 40] });
    let steps = 0, releases = 0;
    pathBlendSlot.createRun = path => createPathBlendRun(path, spec => {
      const commands: PathBlendTargetSpec[] = [];
      let from = spec.drives.map(d => d.currentPosition), done = 0, elapsed = 0;
      return {
        enqueue(target) { commands.push(structuredClone(target)); return true; },
        step(dt, out) {
          const dest = commands[done]?.axisPos;
          if (!dest) return false;
          steps++; elapsed += dt;
          const u = Math.min(elapsed / 1, 1);
          dest.forEach((value, i) => { out[i] = from[i] + (value - from[i]) * u; });
          if (u === 1) { done++; elapsed = 0; from = [...dest]; }
          return true;
        },
        poll: () => ({ done, failed: null, corners: [], stopped: false }),
        halt() {}, release() { releases++; },
      };
    });
    h.path.targets[1].EnableBlending = true; h.path.targets[1].BlendRadius = 10;
    h.path.startPath(); until(h, () => steps >= 10);
    const count = steps, x = h.joints[0].currentPosition;
    freeze(h, 100);
    expect(steps).toBe(count); expect(releases).toBe(0);
    h.hold(false); h.tick(DT);
    expect(steps).toBe(count + 1);
    expect(h.joints[0].currentPosition - x).toBeLessThanOrEqual(20 * DT + 1e-9);
    until(h, () => h.path.PathIsFinished);
    expect(h.events.some(e => e.type === 'cancelled')).toBe(false);
  });
});
