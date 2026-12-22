// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, Vector3 } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { carriageTarget, clampCarriage, coupledPathPort, coupledPathState, workObjectHomeWorld,
  WORKOBJECT_INPUTS } from '../src/core/engine/rv-ik-path-workobject';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { getProblems } from '../src/core/hmi/problems-store';
import { slotCommand } from '../src/core/engine/rv-slot-io';
import { applySchema, componentFieldRefusal } from '../src/core/engine/rv-component-registry';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { ExternalProfile, externalProfileLimits } from '../src/core/engine/rv-ik-external-profile';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';
import { registerWorkObjectHomeWriteRule, WORKOBJECT_HOME_PLACED_REFUSAL } from '../src/core/hmi/rv-workobject-home-rule';
import { ikSnapshotBlockerReason, IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED, ikPathKeyTable } from '../src/plugins/des/rv-des-ik-snapshot';

beforeEach(installWorkObjectRig);
afterEach(disposeWorkObjectRigs);
const sync = (h: ReturnType<typeof workobjectRig>) => {
  h.path.startPath(); h.until(() => h.bool('InSync')); expect(h.bool('InSync')).toBe(true);
};
const fault = (h: ReturnType<typeof workobjectRig>, code: string) => {
  expect(h.bool('TrackFault')).toBe(true); expect(h.bool('InSync')).toBe(false);
  expect(getProblems().some(p => p.code === code && p.nodePath === h.prefix)).toBe(true);
};

describe('V3 local home and V8 bindings', () => {
  it('runs on seven externally supplied direct slots, without local PoseSignals', () => {
    const h = workobjectRig({ direct: true });
    WORKOBJECT_INPUTS.forEach(field => slotCommand(h.path, field, field === 'WorkObjectValid' ? true : 0));
    sync(h); expect(h.registry.getAll('PoseSignals')).toHaveLength(0);
    expect(h.joints[0].currentPosition).toBeCloseTo(-20, 7);
  });
  it('keeps frame mapping invariant after the first solve and through nested placement moves', () => {
    const h = workobjectRig({ points: [20] }); sync(h);
    const initial = h.joints.map(d => d.currentPosition);
    h.path.cancel();
    h.placement.position.set(0.123, 0.08, -0.045); h.placement.rotation.set(0.2, 0.3, -0.4);
    h.nested.position.set(-0.01, 0.02, 0.03); h.nested.rotation.set(0.1, -0.15, 0.2);
    h.scene.updateMatrixWorld(true); h.pose(h.path.node.matrixWorld); sync(h);
    h.joints.forEach((d, i) => expect(Math.abs(d.currentPosition - initial[i])).toBeLessThan(0.01));
    const expected = new Matrix4().multiplyMatrices(h.path.node.matrixWorld,
      new Matrix4().makeTranslation(0.02, 0, 0));
    const tcp = h.robot.getTcpNode()!; h.scene.updateMatrixWorld(true);
    expect(new Vector3().setFromMatrixPosition(tcp.matrixWorld)
      .distanceTo(new Vector3().setFromMatrixPosition(expected)) * 1000).toBeLessThan(0.01);
  });
  it('reconstructs F*H and preserves authored precision through save/reload', () => {
    const h = workobjectRig(), data = {
      WorkObjectHomePos: { x: 12.123456789, y: -45.987654321, z: 78.1122334455 },
      WorkObjectHomeRot: { x: 31.12345678, y: 133.98765432, z: 72.12345678 },
    };
    applySchema(h.path as unknown as Record<string, unknown>, RVIKPath.schema, data);
    h.path.node.position.set(1, 2, 3); h.path.node.rotation.set(0.3, -0.2, 0.7);
    const before = workObjectHomeWorld(h.path, new Matrix4());
    const reload = new RVIKPath(h.path.node);
    applySchema(reload as unknown as Record<string, unknown>, RVIKPath.schema, JSON.parse(JSON.stringify(data)));
    const after = workObjectHomeWorld(reload, new Matrix4());
    before.elements.forEach((value, i) => expect(Math.abs(value - after.elements[i])).toBeLessThan(1e-6));
    const expected = new Matrix4().compose(h.path.WorkObjectHomePos.clone().multiplyScalar(0.001),
      h.path.WorkObjectHomeRot, new Vector3(1, 1, 1)).premultiply(h.path.node.matrixWorld);
    expect(before.elements).toEqual(expected.elements);
  });
  it('maps a nonzero local home after solving, including a move of both nested frames during end hold', () => {
    const h = workobjectRig({ points: [20] });
    applySchema(h.path as unknown as Record<string, unknown>, {
      WorkObjectHomePos: RVIKPath.schema.WorkObjectHomePos, WorkObjectHomeRot: RVIKPath.schema.WorkObjectHomeRot,
    }, {
      WorkObjectHomePos: { x: 7.123456789, y: -4.987654321, z: 3.112233445 },
      WorkObjectHomeRot: { x: 15, y: -25, z: 35 },
    });
    h.pose(workObjectHomeWorld(h.path, new Matrix4())); sync(h);
    h.until(() => h.path.PathIsFinished);
    const initial = h.joints.map(d => d.currentPosition), seq = h.path.runSeq;
    h.placement.position.set(0.005, 0.004, -0.003); h.placement.rotation.set(0.01, 0.02, -0.03);
    h.nested.position.set(-0.002, 0.003, 0.001); h.nested.rotation.set(0.02, -0.01, 0.01);
    h.scene.updateMatrixWorld(true); h.pose(workObjectHomeWorld(h.path, new Matrix4()));
    h.tick(); h.tick();
    h.joints.forEach((d, i) => expect(Math.abs(d.currentPosition - initial[i])).toBeLessThan(0.01));
    expect(h.path.runSeq).toBe(seq); expect(h.bool('InSync')).toBe(true);
    expect(h.bool('TrackFault')).toBe(false);
  });
  it('refuses a moving frame and refuses home edits on placed content at command admission', () => {
    const h = workobjectRig(), before = h.all.map(d => d.currentPosition);
    expect(h.registry.componentOn(h.railNode, 'Drive')).toBe(h.rail);
    h.railNode.add(h.path.node); h.path.startPath();
    fault(h, 'ikpath-workobject-frame-moving'); expect(h.path.PathIsActive).toBe(false);
    expect(h.control.solves).toBe(0); expect(h.all.map(d => d.currentPosition)).toEqual(before);
    registerWorkObjectHomeWriteRule();
    vi.spyOn(h.registry, 'docOccurrenceOf').mockReturnValue('outer/inner');
    expect(componentFieldRefusal('IKPath', {}, { WorkObjectHomePos: { x: 1, y: 2, z: 3 } }, '',
      { registry: h.registry, node: h.path.node })).toBe(WORKOBJECT_HOME_PLACED_REFUSAL);
  });
  it('refuses partial and pending bindings, then resolves late registration without a start edge', () => {
    const h = workobjectRig(), before = h.all.map(d => d.currentPosition), seq = h.path.runSeq;
    h.path.WorkObjectY = null; h.path.startPath();
    fault(h, 'ikpath-workobject-binding-incomplete'); expect(h.control.solves).toBe(0);
    expect(h.path.PathIsActive).toBe(false); expect(h.path.runSeq).toBe(seq);
    h.path.reset(); h.path.WorkObjectY = 'late-Y'; h.path.reapplyConfig('WorkObjectY');
    h.path.startPath(); fault(h, 'ikpath-workobject-binding-incomplete');
    expect(h.control.solves).toBe(0); expect(h.path.PathIsActive).toBe(false);
    expect(h.all.map(d => d.currentPosition)).toEqual(before);
    h.store.register('late-Y', 'late-Y', 0, 'PLCOutputFloat');
    h.tick(); fault(h, 'ikpath-workobject-binding-incomplete');
    expect(h.control.solves).toBe(0); expect(h.path.PathIsActive).toBe(false);
    expect(h.path.runSeq).toBe(seq); expect(h.all.map(d => d.currentPosition)).toEqual(before);
    h.path.reset(); h.tick();
    expect(h.bool('TrackFault')).toBe(false); expect(h.bool('InSync')).toBe(false);
    expect(h.path.PathIsActive).toBe(false); expect(h.path.runSeq).toBe(seq); sync(h);
  });
  it('rebinds during motion, retains phase, resets history, and re-enters at bounded speed', () => {
    const h = workobjectRig(); sync(h); h.tick();
    const before = coupledPathState(h.path)!.phase, actual = h.joints[0].currentPosition;
    h.store.register('new-X', 'new-X', 10, 'PLCOutputFloat');
    h.path.WorkObjectX = 'new-X'; h.path.reapplyConfig('WorkObjectX');
    expect(coupledPathState(h.path)!.phase).toBe(before);
    h.tick(); expect(h.joints[0].currentPosition).toBe(actual);
    h.tick(); expect(Math.abs(h.joints[0].currentPosition - actual)).toBeLessThanOrEqual(2 + 1e-8);
    expect(coupledPathState(h.path)!.phase).toBe(before);
    const seq = h.path.runSeq;
    h.reapply.reapplyAll(); h.tick(); expect(h.path.runSeq).toBe(seq);
    expect(coupledPathState(h.path)!.predictor.validTicks).toBe(1);
    h.path.WorkObjectX = `${h.prefix}/WorkObjectX`; h.path.reapplyConfig('WorkObjectX');
    expect(coupledPathState(h.path)!.predictor.validTicks).toBe(0);
  });
  it('binding removal during a run latches fault and never falls through to ordinary replay', () => {
    const h = workobjectRig(); sync(h); const before = h.joints.map(d => d.currentPosition);
    WORKOBJECT_INPUTS.forEach(field => { h.path[field] = null; }); h.path.reapplyConfig('WorkObjectX');
    for (let n = 0; n < 4; n++) h.tick();
    fault(h, 'ikpath-workobject-binding-incomplete'); expect(h.joints.map(d => d.currentPosition)).toEqual(before);
  });
  it('discards the predictor across a real Valid gap and reset before restarting a moving source', () => {
    const h = workobjectRig({ points: [20] }); h.path.targets[0].LinearSpeedToTarget = 5000;
    sync(h); h.until(() => h.path.PathIsFinished);
    const before = h.all.map(d => d.currentPosition);
    h.set('WorkObjectValid', false); h.set('WorkObjectX', 100); h.tick();
    expect(coupledPathState(h.path)!.predictor.validTicks).toBe(0);
    h.set('WorkObjectX', 2); h.set('WorkObjectValid', true); h.tick();
    expect(coupledPathState(h.path)!.predictor.validTicks).toBe(1);
    expect(h.all.map(d => d.currentPosition)).toEqual(before);
    h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick(); h.tick();
    h.until(() => h.bool('InSync')); expect(h.joints[0].currentPosition).toBeCloseTo(-22, 8);
    h.path.reset(); expect(coupledPathState(h.path)!.predictor.validTicks).toBe(0);
    h.set('WorkObjectX', 4); h.path.startPath(); h.tick();
    expect(coupledPathState(h.path)!.predictor.validTicks).toBe(1);
    expect(h.joints[0].currentPosition).toBeCloseTo(-22, 8);
    h.set('WorkObjectX', 5); h.tick(); expect(h.joints[0].currentPosition).toBeCloseTo(-26, 8);
  });
  it('refuses a coupled start by name when the lazy port is absent', () => {
    const h = workobjectRig(), port = robotTools.current;
    robotTools.current = undefined;
    try {
      expect(() => h.path.startPath()).not.toThrow(); expect(h.path.PathIsActive).toBe(false);
      expect(getProblems().some(p => p.code === 'ikpath-workobject-runtime-unavailable')).toBe(true);
    } finally { robotTools.current = port; }
  });
});

describe('V8 binding transitions and replay ownership', () => {
  it('takes over a running ordinary path before the drive loop when the first slot is bound', () => {
    const h = workobjectRig();
    WORKOBJECT_INPUTS.forEach(field => { h.path[field] = null; }); h.path.reapplyConfig('WorkObjectX');
    h.path.startPath(); h.tick();
    expect(h.path.PathIsActive).toBe(true);
    const seq = h.path.runSeq, before = h.all.map(d => d.currentPosition);
    h.path.WorkObjectX = `${h.prefix}/WorkObjectX`; h.path.reapplyConfig('WorkObjectX'); h.tick();
    fault(h, 'ikpath-workobject-binding-incomplete');
    expect(h.all.map(d => d.currentPosition)).toEqual(before); expect(h.path.runSeq).toBe(seq);
    WORKOBJECT_INPUTS.forEach(field => { h.path[field] = `${h.prefix}/${field}`; });
    h.path.reapplyConfig('WorkObjectY'); h.tick(); h.tick();
    expect(h.bool('TrackFault')).toBe(true);
    h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick();
    h.until(() => h.bool('InSync'));
    expect(h.bool('InSync')).toBe(true); expect(h.path.runSeq).toBe(seq);
  });

  it('resolves an authored address after materialisation and never guesses a missing address', () => {
    const h = workobjectRig(), source = new Object3D(); source.name = 'ExternalX';
    setNodeId(source, 'external-x'); setNodeId(h.placement, 'cell'); h.placement.add(source);
    h.registry.registerNode('Cell/Signals/ExternalX', source); h.registry.registerDocument(h.placement);
    h.store.register('external-X', 'Cell/Signals/ExternalX', 3, 'PLCOutputFloat');
    const raw = h.path.node.userData.realvirtual.IKPath;
    raw.WorkObjectX = { type: 'ComponentReference', address: '#not-present', componentType: 'PLCOutputFloat' };
    h.path.reapplyConfig('WorkObjectX'); h.path.startPath(); fault(h, 'ikpath-workobject-binding-incomplete');
    h.path.reset();
    raw.WorkObjectX = { type: 'ComponentReference', address: '#external-x', componentType: 'PLCOutputFloat' };
    h.events.emit('placements-materialized', {} as never); h.tick();
    expect(h.path.PathIsActive).toBe(false); sync(h);
    expect(h.joints[0].currentPosition).toBeCloseTo(-23, 7);
  });

  it('replays seven direct inputs once and drops all replay registrations on disposal', () => {
    const h = workobjectRig({ direct: true });
    WORKOBJECT_INPUTS.forEach(field => slotCommand(h.path, field, field === 'WorkObjectValid' ? true : 0));
    expect(h.reapply.size).toBe(9);
    sync(h); const seq = h.path.runSeq;
    for (let n = 0; n < 3; n++) {
      h.reapply.reapplyAll();
      expect(coupledPathState(h.path)!.predictor.validTicks).toBe(0);
      h.tick(); expect(coupledPathState(h.path)!.predictor.validTicks).toBe(1);
      expect(h.reapply.size).toBe(9); expect(h.path.runSeq).toBe(seq);
    }
    h.path.dispose(); expect(h.reapply.size).toBe(0); expect(coupledPathState(h.path)).toBeNull();
  });

  it('an unrelated binding notification leaves a running predictor intact', () => {
    const h = workobjectRig(); sync(h);
    const ticks = coupledPathState(h.path)!.predictor.validTicks;
    h.events.emit('signal-binding-applied', {} as never);
    expect(coupledPathState(h.path)!.predictor.validTicks).toBe(ticks);
    h.tick(); expect(coupledPathState(h.path)!.predictor.validTicks).toBe(ticks + 1);
  });

  it('a direct source change resets history and keeps phase without creating a start edge', () => {
    const h = workobjectRig({ direct: true });
    WORKOBJECT_INPUTS.forEach(field => slotCommand(h.path, field, field === 'WorkObjectValid' ? true : 0));
    sync(h); h.tick();
    const state = coupledPathState(h.path)!, phase = state.phase, seq = h.path.runSeq;
    const before = h.all.map(d => d.currentPosition);
    slotCommand(h.path, 'WorkObjectX', 10);
    h.events.emit('signal-binding-applied', { targetId: 'cell', componentPath: h.prefix,
      slot: 'WorkObjectX', signalName: 'ReplacementX', sourceKind: 'connect' });
    expect(state.predictor.validTicks).toBe(0); expect(state.phase).toBe(phase);
    h.tick(); expect(h.all.map(d => d.currentPosition)).toEqual(before);
    expect(state.predictor.previousPosition.x).toBeCloseTo(0.01, 12);
    expect(state.predictor.validTicks).toBe(1); expect(h.path.runSeq).toBe(seq);
    h.tick(); expect(Math.abs(h.joints[0].currentPosition - before[0])).toBeLessThanOrEqual(2 + 1e-8);
    expect(state.phase).toBe(phase); expect(h.path.runSeq).toBe(seq);
  });
});

describe('V10 coupled LIN sequencer', () => {
  it('enters with LIN, performs each arrival once, waits in the frame, and holds at path end', () => {
    const h = workobjectRig({ points: [20, 40, 60] }), actions = h.path.targets.map(t => vi.spyOn(t, 'onAtTarget'));
    h.path.targets[1].WaitForSeconds = 0.1; h.path.startPath();
    h.tick(); h.tick(); expect(Math.abs(h.joints[0].currentPosition)).toBeLessThanOrEqual(2 + 1e-8);
    h.until(() => h.path.NumTarget === 2);
    const phase = coupledPathState(h.path)!.phase;
    h.set('WorkObjectX', 1); h.tick();
    expect(coupledPathState(h.path)!.phase).toBe(phase);
    h.until(() => h.path.PathIsFinished);
    expect(actions.map(a => a.mock.calls.length)).toEqual([1, 1, 1]);
    const before = h.joints[0].currentPosition;
    h.set('WorkObjectX', 3); h.tick(); h.tick();
    expect(h.joints[0].currentPosition).toBeCloseTo(before - 2, 7);
    expect(actions.map(a => a.mock.calls.length)).toEqual([1, 1, 1]);
    expect(h.path.PathIsActive).toBe(true);
  });
  it('loops from last to first with LIN and retains actions per relative arrival', () => {
    const h = workobjectRig({ points: [10, 20] }); h.path.LoopPath = true;
    const reached: number[] = []; h.path.addRunListener(e => { if (e.type === 'target-reached') reached.push(e.index!); });
    h.path.startPath(); h.until(() => reached.length >= 5);
    expect(reached.slice(0, 5)).toEqual([0, 1, 0, 1, 0]);
    expect(h.runEvents.some(e => e.type === 'lin-fallback')).toBe(false);
  });
  it('E16 direct start during Hold creates a held run; E14 StartPath resumes but a held SignalStart edge is consumed', () => {
    const direct = workobjectRig(); direct.set('SignalHold', true); direct.path.startPath();
    expect(direct.path.PathIsActive).toBe(true);
    for (let n = 0; n < 5; n++) direct.tick();
    expect(direct.joints.every(d => d.currentPosition === 0)).toBe(true);
    direct.set('SignalHold', false); direct.until(() => direct.bool('InSync')); expect(direct.bool('InSync')).toBe(true);
    const automatic = workobjectRig(); automatic.path.StartPath = true; automatic.set('SignalHold', true);
    automatic.tick(); expect(automatic.path.PathIsActive).toBe(false);
    automatic.set('SignalHold', false); automatic.until(() => automatic.bool('InSync')); expect(automatic.bool('InSync')).toBe(true);
    const edge = workobjectRig(); edge.set('SignalHold', true); edge.set('SignalStart', true); edge.tick();
    edge.set('SignalHold', false); edge.tick(); expect(edge.path.PathIsActive).toBe(false);
  });
  it('waits on a signal while the relative target keeps following the frame', () => {
    const h = workobjectRig({ points: [20, 40] });
    h.store.register('wait', 'wait', false, 'PLCOutputBool');
    h.path.targets[0].waitForSignalAddr = 'wait';
    h.path.startPath(); h.until(() => h.path.WaitForSignal);
    expect(h.path.WaitForSignal).toBe(true);
    h.set('WorkObjectX', 2); h.tick(); h.tick();
    expect(h.joints[0].currentPosition).toBeCloseTo(-22, 7);
    expect(h.path.WaitForSignal).toBe(true);
    h.writer.setByPath('wait', true); h.until(() => h.path.PathIsFinished);
    expect(h.path.PathIsFinished).toBe(true);
  });
  it('honours a terminal dwell before publishing PathEnded', () => {
    const h = workobjectRig({ points: [20] }); h.path.targets[0].WaitForSeconds = 0.1; h.path.startPath();
    h.until(() => h.path.NumTarget === 1);
    expect(h.path.PathIsFinished).toBe(false); expect(h.bool('SignalEnded')).toBe(false);
    for (let n = 0; n < 3; n++) h.tick(); expect(h.path.PathIsFinished).toBe(false);
    h.until(() => h.path.PathIsFinished); expect(h.bool('SignalEnded')).toBe(true);
  });
  it.each([
    ['ptp', 'ikpath-workobject-ptp-unsupported'], ['blend', 'ikpath-workobject-blending-unsupported'],
    ['tool', 'ikpath-workobject-tool-change-unsupported'], ['chain', 'ikpath-workobject-path-chaining-unsupported'],
    ['orientation', 'ikpath-workobject-orientation-only-unsupported'],
  ])('refuses %s before starting and latches its named V7 fault', (kind, code) => {
    const h = workobjectRig({ points: [20, 40] }), target = h.path.targets[1];
    if (kind === 'ptp') target.InterpolationToTarget = 'PointToPoint';
    if (kind === 'blend') target.EnableBlending = true;
    if (kind === 'tool') target.ToolChange = 'Take';
    if (kind === 'chain') Reflect.set(h.path, '_startNextPath', h.path);
    if (kind === 'orientation') { target.node.position.copy(h.path.targets[0].node.position); target.node.rotation.z = 0.1; }
    h.path.startPath(); fault(h, code); expect(h.path.PathIsActive).toBe(false); expect(h.control.solves).toBe(0);
  });
  it('refuses an unreachable entry and never uses authored AxisPos as fallback', () => {
    const h = workobjectRig(); h.control.reject = true;
    const before = h.joints.map(d => d.currentPosition); h.path.startPath();
    fault(h, 'ikpath-workobject-entry-unreachable'); expect(h.joints.map(d => d.currentPosition)).toEqual(before);
  });
  it('takes a bounded entry into an already moving frame, then restarts cleanly', () => {
    const h = workobjectRig({ points: [20] }); h.path.startPath();
    let previous = h.joints[0].currentPosition;
    for (let k = 0; k < 120; k++) {
      h.set('WorkObjectX', k); h.tick();
      expect(Math.abs(h.joints[0].currentPosition - previous)).toBeLessThanOrEqual(2 + 1e-8);
      previous = h.joints[0].currentPosition;
    }
    expect(h.bool('InSync')).toBe(true);
    h.path.cancel(); h.set('WorkObjectX', 150); h.path.startPath(); h.tick();
    expect(coupledPathState(h.path)!.predictor.validTicks).toBe(1);
  });
  it('does not mistake the tiny remainder of a mixed LIN entry for a new orientation-only segment', () => {
    const h = workobjectRig({ points: [20.005] }); h.path.targets[0].node.rotation.z = 0.05;
    sync(h); expect(h.bool('TrackFault')).toBe(false);
    expect(h.joints[0].currentPosition).toBeCloseTo(-20.005, 7);
  });
  for (const dt of [0.004, 0.0167]) for (const v of [0.25, 0.5, 1]) {
    it(`M1 coupled FK at ${v}m/s, dt=${dt}s meets 0.1mm after moving entry`, () => {
      const h = workobjectRig({ points: [20] }); h.path.targets[0].LinearSpeedToTarget = 1500;
      h.path.startPath(); let measurements = 0, worst = 0;
      for (let k = 0; k < 240; k++) {
        h.set('WorkObjectX', v * k * dt * 1000);
        const solves = h.control.solves; h.tick(dt); expect(h.control.solves - solves).toBeLessThanOrEqual(1);
        if (h.bool('InSync')) {
          measurements++;
          worst = Math.max(worst, Math.abs(-h.joints[0].currentPosition - (20 + v * (k + 1) * dt * 1000)));
        }
      }
      expect(measurements).toBeGreaterThan(100); expect(worst).toBeLessThan(0.1); expect(h.bool('TrackFault')).toBe(false);
    });
  }
  it('refuses continuous-only state in DES snapshots and classifies all authored keys', () => {
    const h = workobjectRig();
    expect(ikSnapshotBlockerReason([h.path], () => '#follower')).toContain(IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED);
    for (const field of [...WORKOBJECT_INPUTS, 'TrackFault', 'InSync', 'WorkObjectHomePos', 'WorkObjectHomeRot'])
      expect(ikPathKeyTable.services).toContain(field);
    coupledPathPort.step(h.path, 0.01, 'des'); h.path.startPath();
    fault(h, 'ikpath-workobject-des-unsupported');
  });
});

describe('V11 pure carriage and atomic solve', () => {
  it.each([0, 0.6, 1])('projects Ratio=%s from eW0 in physical mm, keeps Off, and rejects unknown modes', ratio => {
    const out = { value: 0 }, p = new Vector3(200, 0, 0), home = new Vector3(100, 0, 0), axis = new Vector3(-1, 0, 0);
    expect(carriageTarget('Ratio', ratio, 80, p, home, axis, out)).toBe(80 - ratio * 100);
    expect(out.value).toBe(80 - ratio * 100); expect(carriageTarget('Off', ratio, 80, p, home, axis, out)).toBe(80);
    expect(carriageTarget('Lag', 0.6, 80, p, home, axis, out)).toBeNaN();
  });
  it('Off uses the existing LIN profile to interpolate authored rail endpoints', () => {
    const h = workobjectRig({ rail: true, points: [20, 100] });
    h.path.targets[1].ExternalAxisPos = 40; sync(h); h.tick();
    const profile = new ExternalProfile();
    profile.start(externalProfileLimits([{ delta: 80, speed: 200, acceleration: 1000, jerk: 0 },
      { delta: 40, speed: 500, acceleration: 0, jerk: 0 }]));
    for (let n = 0; n < 200 && !h.path.PathIsFinished; n++) {
      const phase = profile.step(0.01, 1);
      h.tick(); expect(h.rail.currentPosition).toBeCloseTo(40 * phase, 8);
    }
    profile.dispose();
    expect(h.path.PathIsFinished).toBe(true);
  });
  it('clamps stroke, rail speed and acceleration without mutating the drive', () => {
    const drive = { currentPosition: 0, signedSpeed: 10, TargetSpeed: 100, UseLimits: true,
      LowerLimit: -10, UpperLimit: 10, UseAcceleration: true, Acceleration: 20 };
    const before = { ...drive }; expect(clampCarriage(500, drive, 0.1)).toBeCloseTo(1.2, 12);
    expect(drive).toEqual(before); expect(clampCarriage(-500, drive, 0.1)).toBeCloseTo(0.8, 12);
  });
  it('matches a drive with acceleration disabled by a zero limit', () => {
    const drive = { currentPosition: 0, signedSpeed: 0, TargetSpeed: 100, UseLimits: true,
      LowerLimit: -20, UpperLimit: 20, UseAcceleration: true, Acceleration: 0 };
    expect(clampCarriage(500, drive, 0.1)).toBe(10);
    expect(clampCarriage(-500, drive, 0.1)).toBe(-10);
  });
  it('an inadmissible Off tick restores the shared rail profile without consuming dt', () => {
    const actual = new ExternalProfile(), reference = new ExternalProfile();
    const limits = externalProfileLimits([{ delta: 80, speed: 200, acceleration: 1000, jerk: 0 },
      { delta: 300, speed: 80, acceleration: 100, jerk: 0 }]);
    actual.start(limits); reference.start(limits);
    try {
      for (let n = 0; n < 10; n++) expect(actual.step(0.01, 1)).toBe(reference.step(0.01, 1));
      const checkpoint = actual.checkpoint(); actual.step(0.0167, 1); actual.restore(checkpoint);
      for (let n = 0; n < 100; n++) expect(actual.step(0.01, 1)).toBe(reference.step(0.01, 1));
    } finally { actual.dispose(); reference.dispose(); }
  });
  it('restores a rejected smooth-profile proposal without a second provider time step', () => {
    const provider = new FakeSmoothMotionProvider(), previous = smoothMotionRegistry.provider;
    smoothMotionRegistry.register(provider);
    const actual = new ExternalProfile(), reference = new ExternalProfile();
    const limits = { vmax: 0.5, amax: 1, jerk: 10 };
    try {
      actual.start(limits); reference.start(limits);
      for (let n = 0; n < 5; n++) expect(actual.step(0.01, 1)).toBe(reference.step(0.01, 1));
      const checkpoint = actual.checkpoint(); expect(checkpoint.native).not.toBeNull();
      actual.step(0.0167, 1); const calls = provider.opsOf('stepInto').length;
      actual.restore(checkpoint);
      expect(provider.opsOf('stepInto')).toHaveLength(calls);
      expect(provider.opsOf('setState').at(-1)!.args).toEqual([
        checkpoint.native!.position, checkpoint.native!.velocity, checkpoint.native!.acceleration,
      ]);
      for (let n = 0; n < 20; n++) expect(actual.step(0.01, 1)).toBeCloseTo(reference.step(0.01, 1), 12);
    } finally {
      actual.dispose(); reference.dispose();
      expect(provider.liveContexts).toBe(0);
      if (previous) smoothMotionRegistry.register(previous); else smoothMotionRegistry.reset();
    }
  });
  it('lets Ratio override target Auto, performs one solve per running tick, and discards a failed whole commit', () => {
    const h = workobjectRig({ rail: true, points: [20] }); h.path.CarriageFollowMode = 'Ratio'; sync(h);
    h.path.targets[0].ExternalAxisMode = 'Auto'; h.set('WorkObjectX', 2);
    const beforeSolves = h.control.solves; h.tick(); expect(h.control.solves - beforeSolves).toBe(1);
    expect(h.rail.currentPosition).toBeLessThan(0);
    const before = h.all.map(d => d.currentPosition), phase = coupledPathState(h.path)!.phase;
    h.control.reject = true; h.set('WorkObjectX', 4); h.tick();
    fault(h, 'ikpath-workobject-unreachable'); expect(h.all.map(d => d.currentPosition)).toEqual(before);
    expect(coupledPathState(h.path)!.phase).toBe(phase);
  });
  it('refuses a stroke end and an unknown carriage mode by name', () => {
    const h = workobjectRig({ rail: true, points: [20] }); h.path.CarriageFollowMode = 'Ratio'; sync(h);
    h.rail.LowerLimit = -0.1; h.set('WorkObjectX', 2); h.tick(); fault(h, 'ikpath-workobject-unreachable');
    h.path.reset(); Reflect.set(h.path, 'CarriageFollowMode', 'Lag'); h.path.startPath();
    fault(h, 'ikpath-workobject-carriage-mode-unsupported');
  });
});

it('E17 refuses a pure-orientation entry from the actual TCP before writing any axis', () => {
  const h = workobjectRig({ points: [0] }); h.path.targets[0].node.rotation.z = 0.1;
  const before = h.all.map(d => d.currentPosition);
  h.path.startPath(); fault(h, 'ikpath-workobject-orientation-only-unsupported');
  expect(h.path.PathIsActive).toBe(false); expect(h.control.solves).toBe(0);
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
});

it('E17 validates the reachable closing segment of a coupled loop', () => {
  const h = workobjectRig({ points: [20, 40, 20] });
  h.path.targets[2].node.rotation.z = 0.1; h.path.LoopPath = true;
  h.path.startPath(); fault(h, 'ikpath-workobject-orientation-only-unsupported');
  expect(h.path.PathIsActive).toBe(false); expect(h.control.solves).toBe(0);
});

it('E17 revalidates the entry after the moving frame changes before its first commit', () => {
  const h = workobjectRig({ points: [20] }); h.path.startPath();
  const before = h.all.map(d => d.currentPosition), angle = 5 * Math.PI / 180;
  h.set('WorkObjectX', -20 * Math.cos(angle)); h.set('WorkObjectY', -20 * Math.sin(angle));
  h.set('WorkObjectC', 5); h.tick(); h.tick();
  fault(h, 'ikpath-workobject-orientation-only-unsupported');
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
});

it('refuses an authored but unresolved chained path in coupled mode', () => {
  const h = workobjectRig();
  h.path.node.userData.realvirtual.IKPath.StartNextPath = {
    type: 'ComponentReference', address: '#missing-path', componentType: 'IKPath',
  };
  h.path.startPath(); fault(h, 'ikpath-workobject-path-chaining-unsupported');
  expect(h.path.PathIsActive).toBe(false); expect(h.control.solves).toBe(0);
});

it.each([0, 0.6, 1])('V11 Ratio=%s commits the limited rail and compensating arm together', ratio => {
  const h = workobjectRig({ rail: true, points: [20] });
  h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = ratio; sync(h);
  h.set('WorkObjectX', 2);
  for (let n = 0; n < 2; n++) {
    const before = h.control.solves; h.tick(); expect(h.control.solves - before).toBe(1);
  }
  expect(h.rail.currentPosition).toBeCloseTo(-2 * ratio, 8);
  expect(h.joints[0].currentPosition).toBeCloseTo(-22 + 2 * ratio, 8);
  expect(h.bool('TrackFault')).toBe(false); expect(h.bool('InSync')).toBe(true);
});

describe('plan-2561 B2/B3 coupled entry at a boundary', () => {
  const ORIENTATION = 'ikpath-workobject-orientation-only-unsupported';
  it.each([
    ['lower', 0.002], ['upper', -0.002],
  ] as const)('B2 snaps Ratio pose noise just past the %s stroke end onto the limit', (end, x) => {
    // Rail parked at the stroke end; 0.002 mm source noise * Ratio 0.6 asks for 0.0012 mm past it.
    const h = workobjectRig({ rail: true, points: [20] });
    h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 0.6;
    if (end === 'lower') h.rail.LowerLimit = 0; else h.rail.UpperLimit = 0;
    h.set('WorkObjectX', x); sync(h);
    expect(h.bool('TrackFault')).toBe(false); expect(h.rail.currentPosition).toBe(0);
  });
  it('B2 still refuses a Ratio entry beyond the snap tolerance by name, before writing any axis', () => {
    const h = workobjectRig({ rail: true, points: [20] });
    h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 0.6; h.rail.LowerLimit = 0;
    h.set('WorkObjectX', 0.05); const before = h.all.map(d => d.currentPosition);
    h.path.startPath(); fault(h, 'ikpath-workobject-entry-unreachable');
    expect(h.path.PathIsActive).toBe(false); expect(h.all.map(d => d.currentPosition)).toEqual(before);
  });
  it('B3 treats an entry exactly onto the first point with rotation noise as already there', () => {
    const h = workobjectRig({ points: [0] }); h.path.targets[0].node.rotation.z = 1e-5;
    sync(h); expect(h.bool('TrackFault')).toBe(false);
    expect(getProblems().some(p => p.code === ORIENTATION)).toBe(false);
  });
  it('B3 keeps the E17 refusal for a real rotation in place just above the angle tolerance', () => {
    const h = workobjectRig({ points: [0] }); h.path.targets[0].node.rotation.z = 0.02 * Math.PI / 180;
    const before = h.all.map(d => d.currentPosition);
    h.path.startPath(); fault(h, ORIENTATION);
    expect(h.control.solves).toBe(0); expect(h.all.map(d => d.currentPosition)).toEqual(before);
  });
});

it('a missing runtime port refuses direct WorkObject bindings without entering ordinary replay', () => {
  const h = workobjectRig({ direct: true });
  WORKOBJECT_INPUTS.forEach(field => slotCommand(h.path, field, field === 'WorkObjectValid' ? true : 0));
  const port = robotTools.current, before = h.all.map(d => d.currentPosition);
  robotTools.current = undefined;
  try {
    h.path.startPath(); h.path.fixedUpdate(0.01); h.all.forEach(d => d.update(0.01));
    expect(h.path.PathIsActive).toBe(false); expect(h.all.map(d => d.currentPosition)).toEqual(before);
    expect(getProblems().some(p => p.code === 'ikpath-workobject-runtime-unavailable' && p.nodePath === h.prefix)).toBe(true);
  } finally { robotTools.current = port; }
});
