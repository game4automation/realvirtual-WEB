// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { SimulationController } from '../src/core/viewer/rv-viewer-simulation';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { coupledPathState, coupledPathPort } from '../src/core/engine/rv-ik-path-workobject';
import { getProblems } from '../src/core/hmi/problems-store';

beforeEach(installWorkObjectRig);
afterEach(disposeWorkObjectRigs);
it.each(['continuous', 'des'] as const)('%s reset clears a coupled fault and replays Hold', mode => {
  const h = workobjectRig(); h.path.startPath(); h.until(() => h.bool('InSync'));
  h.control.reject = true; h.tick(); expect(h.bool('TrackFault')).toBe(true);
  h.control.reject = false; h.set('SignalHold', true);
  const viewer = {
    emit: (type: string) => h.events.emit(type as never, undefined as never),
    _simTime: 1, signalStore: h.store, blockageWatch: { reset() {} }, drives: h.all,
    chainManager: { resetAll() {} }, ribbonManager: { resetAll() {} },
    transportManager: null, logicEngine: null,
    _kernel: { mode, activeExecutor: { reset() {} } },
    playback: null, ikPaths: [h.path], replayRecordings: [], sceneButtonManager: { resetAll() {} },
    inViewerReset: false, statisticsManager: { resetAll() {} }, signalReapply: h.reapply, scene: h.scene,
  };
  new SimulationController(viewer as unknown as RVViewer)._runSimulationResetPhases();
  expect(h.bool('TrackFault')).toBe(false); expect(h.bool('InSync')).toBe(false);
  expect(h.path.signalHoldActive).toBe(true); expect(coupledPathState(h.path)!.fault).toBeNull();
  h.set('SignalHold', false); h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true); expect(h.bool('TrackFault')).toBe(false);
});
it.each(['currentPosition', 'currentSpeed', 'TargetSpeed', 'Acceleration', 'LowerLimit', 'UpperLimit'] as const)
  ('non-finite %s reports drive-state instead of unreachable', field => {
    const h = workobjectRig({ rail: true }); h.path.CarriageFollowMode = 'Ratio';
    h.rail.UseAcceleration = true; h.rail.Acceleration = 2000; h.rail.UseLimits = true;
    h.path.startPath(); h.until(() => h.bool('InSync'));
    expect(h.bool('InSync')).toBe(true);
    h.rail[field] = NaN;
    // POST consumes telemetry before another drive update can replace it.
    h.path.fixedUpdate(0.01);
    // The real coupled POST port is the authority for committing the carriage.
    coupledPathPort.step(h.path, 0.01);
    expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-drive-state');
    expect(getProblems().some(p => p.code === 'ikpath-workobject-drive-state')).toBe(true);
  });

it('reset accepts a narrow viewer without ikPaths', () => {
  const h = workobjectRig();
  const viewer = {
    emit() {}, _simTime: 1, signalStore: h.store, blockageWatch: { reset() {} }, drives: h.all,
    chainManager: { resetAll() {} }, ribbonManager: { resetAll() {} },
    transportManager: null, logicEngine: null, _kernel: { mode: 'continuous', activeExecutor: { reset() {} } },
    inViewerReset: false, statisticsManager: { resetAll() {} }, signalReapply: h.reapply, scene: h.scene,
  };
  expect(() => new SimulationController(viewer as unknown as RVViewer)._runSimulationResetPhases()).not.toThrow();
});
it('Off starts with unbounded rail speed and does not validate unused clamp fields while tracking', () => {
  const h = workobjectRig({ rail: true }); h.path.CarriageFollowMode = 'Off';
  h.rail.TargetSpeed = Infinity;
  h.path.startPath();
  expect(coupledPathState(h.path)!.fault).toBeNull();
  // Entry uses the clamp, so complete it with a finite speed before testing unclamped tracking.
  h.rail.TargetSpeed = 1000;
  h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true);
  h.rail.TargetSpeed = Infinity;
  h.path.fixedUpdate(.01); coupledPathPort.step(h.path, .01);
  expect(coupledPathState(h.path)!.fault).not.toBe('ikpath-workobject-drive-state');
});
it('a clamp refuses unbounded rail speed as drive-state', () => {
  const h = workobjectRig({ rail: true }); h.path.CarriageFollowMode = 'Ratio';
  h.path.startPath(); h.until(() => h.bool('InSync'));
  h.rail.TargetSpeed = Infinity;
  h.path.fixedUpdate(.01); coupledPathPort.step(h.path, .01);
  expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-drive-state');
});
