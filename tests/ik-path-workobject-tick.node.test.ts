// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { conveyorLineFixture } from './helpers/conveyor-line-fixture';
import { CoreSubsystems, type CoreSubsystemsHost } from '../src/core/engine/rv-core-subsystems';
import { ContinuousRunner } from '../src/core/material-flow/continuous-runner';
import { coupledPathPort, coupledPathState, WORKOBJECT_INPUTS } from '../src/core/engine/rv-ik-path-workobject';
import { PLUGIN_ORDER } from '../src/core/rv-plugin-order';
import { TickStage } from '../src/core/rv-tick-stages';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { slotDeclared } from '../src/core/engine/rv-slot-io';
import { AxisDiagnosticsManager } from '../src/core/engine/rv-axis-diagnostics';
import { RVDynamicAxis } from '../src/core/engine/rv-dynamic-axis';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { getProblems } from '../src/core/hmi/problems-store';

beforeEach(installWorkObjectRig);
afterEach(() => { RVDynamicAxis.clearAll(); disposeWorkObjectRigs(); });
function host(h: ReturnType<typeof workobjectRig>): CoreSubsystemsHost {
  return { isConnected: false, playback: null, logicEngine: null, ikPaths: [h.path], replayRecordings: [],
    drives: h.all, transportManager: null, tankFillManager: null, pipeFlowManager: null,
    gizmoManager: { tick: () => false }, lampManager: null, energyChainManager: null, collisionManager: null,
    markRenderDirty() {}, markShadowsDirty() {} };
}
function schedule(core: CoreSubsystems) {
  const ticks: Array<{ stage: TickStage; order?: number; cb: (dt: number) => void }> = [];
  const onTick = vi.fn((stage: TickStage, cb: (dt: number) => void, order?: number) => {
    const entry = { stage, order, cb }; ticks.push(entry);
    return () => { const i = ticks.indexOf(entry); if (i >= 0) ticks.splice(i, 1); };
  });
  core.installCoupledTick({ onTick });
  return { ticks, onTick, post: (dt: number) => ticks.forEach(t => t.cb(dt)) };
}

it('V5 owns exactly one POST 810 host per viewer, even without PoseSignals or its feature', () => {
  const h = workobjectRig(), core = new CoreSubsystems(host(h)), loop = schedule(core);
  const step = vi.spyOn(coupledPathPort, 'step');
  const runner = new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }, core);
  try {
    expect(loop.ticks).toHaveLength(1);
    expect(loop.ticks[0]).toMatchObject({ stage: TickStage.POST, order: PLUGIN_ORDER.IKPATH_COUPLED });
    core.installCoupledTick({ onTick: loop.onTick }); expect(loop.ticks).toHaveLength(1);
    h.path.startPath();
    for (let n = 0; n < 30; n++) { runner.earlyTick(0.01); runner.tick(0.01); loop.post(0.01); }
    expect(step).toHaveBeenCalledTimes(30); expect(h.bool('InSync')).toBe(true);
    expect(h.registry.getAll('PoseSignals')).toHaveLength(0);
  } finally { core.dispose(); }
  expect(loop.ticks).toHaveLength(0);
});

it('V6 commits all joints and rail before each drive observer, exactly once per tick', () => {
  const h = workobjectRig({ rail: true }), core = new CoreSubsystems(host(h)), loop = schedule(core);
  const counts = h.all.map(() => 0), seen: number[][] = [];
  h.all.forEach((d, i) => d.addAfterUpdate(() => { counts[i]++; seen.push(h.all.map(a => a.currentPosition)); }));
  h.path.startPath();
  try {
    for (let n = 0; n < 50; n++) {
      const updates = h.all.map(d => d.updateCount); seen.length = 0;
      core.early(0.01); core.drives(0.01);
      expect(counts).toEqual(h.all.map(() => n));
      loop.post(0.01);
      expect(counts).toEqual(h.all.map(() => n + 1));
      h.all.forEach((d, i) => expect(d.updateCount - updates[i]).toBe(1));
      expect(seen).toHaveLength(h.all.length);
      for (const sample of seen) expect(sample).toEqual(h.all.map(d => d.currentPosition));
    }
    expect(h.joints[0].travelOdometer).toBeCloseTo(h.joints[0].currentPosition, 9);
  } finally { core.dispose(); }
});

it('V6 diagnostics receive one dt and the previous POST position; their overload window is not advanced twice', () => {
  const h = workobjectRig(), diagnostics = new AxisDiagnosticsManager(() => h.store);
  const axis = new RVDynamicAxis(h.joints[0].node);
  axis.FollowingErrorLimit = 1; axis.FollowingErrorTimeMs = 50;
  axis.init(h.context); axis.drive = h.joints[0];
  h.joints[0].followingError = 2;
  const samples: number[] = [];
  const update = vi.spyOn(diagnostics, 'update');
  const core = new CoreSubsystems({ ...host(h), axisDiagnostics: {
    update(dt) { samples.push(h.joints[0].currentPosition); return diagnostics.update(dt); },
  } });
  const loop = schedule(core); h.path.startPath();
  try {
    let previous = h.joints[0].currentPosition;
    for (let n = 0; n < 6; n++) {
      core.early(0.01); core.drives(0.01);
      expect(samples.at(-1)).toBe(previous);
      expect(update).toHaveBeenCalledTimes(n + 1);
      if (n < 4) expect(getProblems().some(p => p.code === 'axis-overload' && p.nodePath === axis.nodePath)).toBe(false);
      loop.post(0.01); previous = h.joints[0].currentPosition;
    }
    expect(getProblems().some(p => p.code === 'axis-overload' && p.nodePath === axis.nodePath)).toBe(true);
  } finally { core.dispose(); axis.dispose(); diagnostics.clear(); }
});

it('V6 a conveyor and its MUs run bit-identically with and without a follower', () => {
  const h = workobjectRig(), withFollower = conveyorLineFixture(), reference = conveyorLineFixture();
  const belt = new RVDrive(new Object3D()), referenceBelt = new RVDrive(new Object3D());
  for (const d of [belt, referenceBelt]) {
    d.Direction = DriveDirection.Virtual; d.TargetSpeed = 1000; d.UseAcceleration = false;
    d.isTransportSurface = true; d.initDrive(); d.jogForward = true;
  }
  withFollower.lines[0].surfaces.forEach(s => { s.drive = belt; });
  reference.lines[0].surfaces.forEach(s => { s.drive = referenceBelt; });
  const a = new CoreSubsystems({ ...host(h), drives: [...h.all, belt], transportManager: withFollower.manager });
  const b = new CoreSubsystems({ ...host(h), ikPaths: [], drives: [referenceBelt], transportManager: reference.manager });
  const loopA = schedule(a), loopB = schedule(b);
  const runnerA = new ContinuousRunner(withFollower.manager, { tick() {} }, a);
  const runnerB = new ContinuousRunner(reference.manager, { tick() {} }, b);
  const transportA = vi.spyOn(withFollower.manager, 'update'), transportB = vi.spyOn(reference.manager, 'update');
  const consumed = [0, 0];
  withFollower.lines[0].sink.onConsumed = () => { consumed[0]++; };
  reference.lines[0].sink.onConsumed = () => { consumed[1]++; };
  h.path.startPath();
  try {
    for (let n = 0; n < 720; n++) {
      runnerA.earlyTick(1 / 60); runnerA.tick(1 / 60); loopA.post(1 / 60);
      runnerB.earlyTick(1 / 60); runnerB.tick(1 / 60); loopB.post(1 / 60);
      expect([belt.currentPosition, belt.currentSpeed, belt.travelOdometer])
        .toEqual([referenceBelt.currentPosition, referenceBelt.currentSpeed, referenceBelt.travelOdometer]);
      expect(withFollower.manager.mus.map(mu => mu.node.position.toArray()))
        .toEqual(reference.manager.mus.map(mu => mu.node.position.toArray()));
      expect(consumed[0]).toBe(consumed[1]);
    }
    expect(transportA).toHaveBeenCalledTimes(720); expect(transportB).toHaveBeenCalledTimes(720);
  } finally { a.dispose(); b.dispose(); withFollower.dispose(); reference.dispose(); belt.dispose(); referenceBelt.dispose(); }
});

it('V5 model clear disposes subscriptions/state; mode change cancels the run', () => {
  const h = workobjectRig(); h.path.startPath(); h.tick();
  h.events.emit('simulation-mode-changed', { mode: 'des' });
  expect(h.path.PathIsActive).toBe(false); expect(coupledPathState(h.path)!.running).toBe(false);
  h.events.emit('model-cleared', undefined);
  expect(coupledPathState(h.path)).toBeNull();
  h.set('WorkObjectX', 200); expect(h.path.PathIsActive).toBe(false);
});
it('V5 viewer hosts keep pose history and teardown independent', () => {
  const a = workobjectRig({ points: [20], prefix: 'First/Path' }), b = workobjectRig({ points: [20], prefix: 'Second/Path' });
  const coreA = new CoreSubsystems(host(a)), coreB = new CoreSubsystems(host(b));
  const loopA = schedule(coreA), loopB = schedule(coreB);
  a.path.startPath(); b.path.startPath();
  try {
    for (let n = 0; n < 20; n++) {
      coreA.early(0.01); coreA.drives(0.01); loopA.post(0.01);
      coreB.early(0.01); coreB.drives(0.01); loopB.post(0.01);
    }
    a.set('WorkObjectX', 2); coreA.drives(0.01); loopA.post(0.01);
    expect(a.joints[0].currentPosition).not.toBe(b.joints[0].currentPosition);
    a.events.emit('model-cleared', undefined); coreA.dispose();
    expect(coupledPathState(a.path)).toBeNull(); expect(coupledPathState(b.path)!.running).toBe(true);
    b.set('WorkObjectX', 2); coreB.drives(0.01); loopB.post(0.01); expect(b.bool('InSync')).toBe(true);
  } finally { coreA.dispose(); coreB.dispose(); }
});

it.each(['PTP', 'LIN', 'rail', 'SignalHold'] as const)('uncoupled golden: %s is tick-for-tick identical with the runtime port absent', kind => {
  const a = workobjectRig({ uncoupled: true, rail: kind === 'rail' }),
    b = workobjectRig({ uncoupled: true, rail: kind === 'rail' });
  if (kind === 'LIN') {
    vi.spyOn(ikSolverRegistry, 'canSolveCobot', 'get').mockReturnValue(true);
    vi.spyOn(ikSolverRegistry, 'canSolveChain', 'get').mockReturnValue(true);
    vi.spyOn(ikSolverRegistry, 'wouldGrantLiveSolve').mockReturnValue(true);
    vi.spyOn(ikSolverRegistry, 'claimLiveSolve').mockReturnValue(true);
    vi.spyOn(ikSolverRegistry, 'solveChain').mockImplementation((_chain, pos) =>
      [{ angles: [-pos[0] * 1000, pos[1] * 1000, pos[2] * 1000, 0, 0, 0], reachable: true }]);
    for (const h of [a, b]) vi.spyOn(h.robot, 'hasToolTcp').mockReturnValue(true);
  }
  for (const h of [a, b]) {
    WORKOBJECT_INPUTS.forEach(field => { h.path[field] = null; }); h.path.reapplyConfig('WorkObjectX');
    h.path.targets.forEach((t, i) => {
      t.InterpolationToTarget = kind === 'LIN' ? 'Linear' : 'PointToPoint';
      if (kind === 'rail') t.ExternalAxisPos = i * 40;
    });
    expect(coupledPathState(h.path)).toBeNull();
    for (const field of WORKOBJECT_INPUTS) expect(slotDeclared(h.path, field)).toBe('setter');
  }
  const port = robotTools.current;
  a.path.startPath(); robotTools.current = undefined; b.path.startPath(); robotTools.current = port;
  const values = (h: typeof a) => [h.path.PathIsActive, h.path.PathIsFinished, h.path.NumTarget,
    h.bool('SignalIsStarted'), h.bool('SignalEnded'),
    ...h.all.flatMap(d => [d.currentPosition, d.targetPosition, d.currentSpeed, d.travelOdometer])];
  for (let n = 0; n < 300; n++) {
    if (kind === 'SignalHold' && (n === 1 || n === 8)) {
      a.set('SignalHold', n === 1); b.set('SignalHold', n === 1);
    }
    const before = values(a);
    a.tick(); robotTools.current = undefined;
    try { b.path.fixedUpdate(0.01); b.all.forEach(d => d.update(0.01)); } finally { robotTools.current = port; }
    expect(values(a)).toEqual(values(b));
    if (kind === 'SignalHold' && n > 1 && n < 8) expect(values(a)).toEqual(before);
    expect(coupledPathState(a.path)).toBeNull();
  }
  for (const h of [a, b]) {
    expect(h.store.getWriterInventory().filter(w => w.signal === `${h.prefix}/TrackFault`
      || w.signal === `${h.prefix}/InSync`)).toHaveLength(0);
    if (kind === 'LIN') expect(h.runEvents.some(e => e.type === 'lin-fallback')).toBe(false);
  }
  expect(a.runEvents).toEqual(b.runEvents); expect(a.path.PathIsFinished).toBe(true);
});
