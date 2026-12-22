// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import type { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { SimulationController } from '../src/core/viewer/rv-viewer-simulation';
import { RVViewer } from '../src/core/rv-viewer';
import { TickStage } from '../src/core/rv-tick-stages';
import { getPlcRuntime } from '../src/core/plc-control';
import { applySchema, resolveComponentRefs, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { RVDrive } from '../src/core/engine/rv-drive';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { resetSlotAuthority, setSignalLiveControlled } from '../src/core/engine/rv-slot-authority';
import { resetSmoothMotionDegradation, smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';
import { createTestViewer, type TestSignalStore } from './helpers/test-viewer';

const DT = 1 / 60, START = 7, TARGET = 47;
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const off of cleanup.splice(0).reverse()) off();
  resetSlotAuthority(); smoothMotionRegistry.reset(); resetSmoothMotionDegradation();
  resetProblemsForTests(); vi.restoreAllMocks();
});

async function fixture(threeAxes = false) {
  registerMotionComponents(); registerPlcProgramComponent();
  smoothMotionRegistry.register(new FakeSmoothMotionProvider());
  const viewer = createTestViewer(), scene = new Scene(); scene.name = 'Cell';
  const registry = new NodeRegistry(), store = new SignalStore();
  const components: RVComponent[] = [];
  cleanup.push(() => { for (const c of components.reverse()) c.dispose?.(); });
  const context = { scene, root: scene, registry, signalStore: store,
    expectSceneReady: true, reapply: viewer.signalReapply } as unknown as ComponentContext;
  function node(parent: Object3D, name: string) {
    const n = new Object3D(); n.name = name; parent.add(n); setNodeId(n, name.toLowerCase());
    registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n, '');
    return n;
  }
  function attach<T extends RVComponent>(n: Object3D, type: string, c: T): T {
    registry.register(type, NodeRegistry.computeNodePath(n), c); components.push(c); return c;
  }
  const source = threeAxes ? `PROGRAM Main
VAR motion : AXES_GROUP_REF; en : MC_GroupEnable; fb : MC_MoveLinearAbsolute; END_VAR
VAR_EXTERNAL go : BOOL; END_VAR
en(AxesGroup := motion, Execute := TRUE);
fb(AxesGroup := motion, Execute := go, PositionX := ${TARGET}.0, PositionY := ${TARGET + 10}.0, PositionZ := ${TARGET + 20}.0);
END_PROGRAM` : `PROGRAM Main
VAR motion : AXIS_REF; en : MC_Power; fb : MC_MoveAbsolute; END_VAR
VAR_EXTERNAL go : BOOL; END_VAR
en(Axis := motion, Enable := TRUE);
fb(Axis := motion, Execute := go, Position := ${TARGET}.0);
END_PROGRAM`;
  const p = node(scene, 'Program'); p.userData.realvirtual.PLCProgram = { Code: source, Active: true };
  const program = attach(p, 'PLCProgram', new RVPlcProgram(p));
  const g = node(scene, 'Motion'); g.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
  };
  const group = attach(g, 'MotionGroup', new RVMotionGroup(g));
  applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, g.userData.realvirtual.MotionGroup);
  Object.assign(group, { Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800 });
  const channels = (threeAxes ? ['X', 'Y', 'Z'] as const : ['X'] as const).map((name, i) => {
    const start = START + i * 10, target = TARGET + i * 10;
    const suffix = i ? name : '', setpoint = `Setpoint${suffix}`, actual = `Actual${suffix}`;
    const a = node(g, `Axis${suffix}`), axis = attach(a, 'MotionAxis', new RVMotionAxis(a)); axis.Name = name;
    axis.Setpoint = NodeRegistry.computeNodePath(node(scene, setpoint));
    axis.Feedback = NodeRegistry.computeNodePath(node(scene, actual));
    store.register(setpoint, axis.Setpoint, start, 'PLCOutputFloat');
    store.register(actual, axis.Feedback, start, 'PLCInputFloat');
    const d = node(scene, `Follower${suffix}`), drive = attach(d, 'Drive', new RVDrive(d));
    drive.StartPosition = start; drive.initDrive();
    const follower = attach(d, 'Drive_FollowPosition', new RVDriveFollowPosition(d));
    follower.Position = axis.Setpoint; follower.CurrentPosition = axis.Feedback; follower.init(context);
    return { axis, drive, setpoint, actual, start, target, coordinate: name.toLowerCase() as 'x' | 'y' | 'z' };
  });
  store.register('go', NodeRegistry.computeNodePath(node(scene, 'Go')), false, 'PLCInputBool');
  resolveComponentRefs(group as unknown as Record<string, unknown>, registry);
  program.init(context);
  for (const { axis } of channels) axis.init(context);
  group.init(context);
  for (const { axis } of channels) axis.onSceneReady(context);
  group.onSceneReady(context);
  viewer._setSignalStore(store as unknown as TestSignalStore);
  Object.assign(viewer, { scene, registry, connectionState: 'Disconnected',
    _runSimulationResetPhases: RVViewer.prototype['_runSimulationResetPhases'],
    _structuralEditHolds: () => false,
    blockageWatch: { reset() {} }, chainManager: { resetAll() {} },
    ribbonManager: { resetAll() {} }, statisticsManager: { resetAll() {} },
  });
  // Exercise the production viewer reset phases, including the PLC reset event,
  // Drive.reset(), Rule-7 replay and simulation-reset-complete.
  Object.assign(viewer, { _simulationController: new SimulationController(viewer as unknown as RVViewer) });
  viewer.resetSimulation = () => RVViewer.prototype.resetSimulation.call(viewer as unknown as RVViewer);
  for (const { drive } of channels) {
    viewer.drives.push(drive);
    cleanup.push(viewer.simLoop.onTick(TickStage.SIM, dt => drive.update(dt)));
  }
  const plugin = new PlcPlugin(); plugin.init(viewer as unknown as RVViewer); cleanup.push(() => plugin.dispose());
  plugin.onModelLoaded({} as LoadResult, viewer as unknown as RVViewer); await plugin.whenProgramsReady();
  const runtime = getPlcRuntime() as RVPlcRuntime, path = NodeRegistry.computeNodePath(p);
  const runner = runtime.program(path)!, kernel = runtime.motionKernel(path, 'motion')!;
  expect(kernel).not.toBeNull(); expect(runner.lastError).toBeNull();
  await runner.run(); viewer._tickOnce(DT);
  store.set('go', true);
  for (let n = 0; n < 180; n++) viewer._tickOnce(DT);
  expect(runner.lastError).toBeNull(); expect(runner.watch().get('fb.Done')).toBe(true);
  for (const { drive, setpoint, actual, target } of channels) {
    expect(store.getFloat(setpoint)).toBeCloseTo(target, 9); expect(store.getFloat(actual)).toBeCloseTo(target, 9);
    expect(drive.currentPosition).toBeCloseTo(target, 9);
  }
  return { viewer, store, drive: channels[0].drive, plugin, group, kernel, runtime, runner, channels };
}

describe('motion axis with follower feedback across reset and reconnect', () => {
  it('restores the start setpoint immediately and holds the drive there on the first tick', async () => {
    const f = await fixture();
    // Release Execute so the next scan cannot intentionally command a new move.
    f.store.set('go', false);
    const resetDrive = vi.spyOn(f.drive, 'reset');
    const replay = vi.spyOn(f.viewer.signalReapply, 'reapplyAll');
    f.viewer.resetSimulation();
    expect(resetDrive).toHaveBeenCalledOnce(); expect(replay).toHaveBeenCalledOnce();
    expect(f.store.getFloat('Setpoint')).toBe(START);
    expect(f.drive.currentPosition).toBe(START);
    // Drive.reset does not tick the follower: its feedback is deliberately stale
    // during both hardReset and replay, just as in the reported model.
    expect(f.store.getFloat('Actual')).toBe(TARGET);
    f.viewer._tickOnce(DT);
    expect(f.store.getFloat('Setpoint')).toBe(START); expect(f.drive.currentPosition).toBe(START);
    expect(f.store.getFloat('Actual')).toBe(START); expect(f.kernel.readPosition().x).toBe(START);
    await f.plugin.whenResetSettled();
    f.store.set('go', true); f.viewer._tickOnce(DT);
    expect(f.runner.lastError).toBeNull(); expect(f.runner.watch().get('fb.Busy')).toBe(true);
    expect(f.kernel.state).toBe('GroupMoving');
    expect(f.store.getFloat('Setpoint')).toBeGreaterThan(START);
    expect(f.store.getFloat('Setpoint')).toBeLessThan(START + 1);
    expect(f.drive.currentPosition).toBe(f.store.getFloat('Setpoint'));
  });

  it('keeps all three kernel coordinates at start through every reset replay and the next move', async () => {
    const f = await fixture(true);
    f.store.set('go', false);
    f.viewer.resetSimulation();
    // readPosition() overlays feedback, which is still stale here. Inspect the
    // retained coordinates directly so later replay callbacks cannot hide drift.
    const position = (f.kernel as unknown as { position: { x: number; y: number; z: number } }).position;
    for (const { drive, setpoint, actual, start, target, coordinate } of f.channels) {
      expect(f.store.getFloat(setpoint)).toBe(start); expect(drive.currentPosition).toBe(start);
      expect(position[coordinate]).toBe(start);
      expect(f.store.getFloat(actual)).toBeCloseTo(target, 9);
    }
    f.viewer._tickOnce(DT);
    for (const { drive, setpoint, actual, start, coordinate } of f.channels) {
      expect(f.store.getFloat(setpoint)).toBe(start); expect(drive.currentPosition).toBe(start);
      expect(f.store.getFloat(actual)).toBe(start); expect(position[coordinate]).toBe(start);
    }
    await f.plugin.whenResetSettled();
    f.store.set('go', true); f.viewer._tickOnce(DT);
    expect(f.runner.lastError).toBeNull(); expect(f.runner.watch().get('fb.Busy')).toBe(true);
    expect(f.kernel.state).toBe('GroupMoving');
    for (const { drive, setpoint, start, coordinate } of f.channels) {
      const expected = start + 40 * DT / Math.sqrt(3);
      expect(f.store.getFloat(setpoint)).toBeCloseTo(expected, 9);
      expect(position[coordinate]).toBeCloseTo(expected, 9); expect(drive.currentPosition).toBeCloseTo(expected, 9);
    }
    // A reconnect after the first reset tick must use feedback again, and must
    // never publish local setpoints while the controller has authority.
    const writes = vi.spyOn(f.group.getSetpointWriter()!, 'setMany');
    for (const { setpoint, actual, start } of f.channels) {
      setSignalLiveControlled(setpoint, true);
      f.store.set(setpoint, start + 5); f.store.set(actual, start + 15);
    }
    f.viewer.signalReapply.reapplyAll();
    expect(writes).not.toHaveBeenCalled();
    for (const { setpoint, start, coordinate } of f.channels) {
      expect(position[coordinate]).toBe(start + 15); expect(f.store.getFloat(setpoint)).toBe(start + 5);
    }
  });

  it('still synchronises to finite feedback on reconnect without publishing a setpoint', async () => {
    const f = await fixture();
    setSignalLiveControlled('Setpoint', true);
    // Reconnect publishes its snapshot BEFORE Rule-7 replay. Use distinct
    // setpoint/feedback values so a fallback to the setpoint cannot pass.
    f.store.set('Setpoint', 12); f.store.set('Actual', 29);
    const writes = vi.spyOn(f.group.getSetpointWriter()!, 'setMany');
    f.viewer.signalReapply.reapplyAll();
    expect(f.kernel.readPosition().x).toBe(29); expect(writes).not.toHaveBeenCalled();
    expect(f.store.getFloat('Setpoint')).toBe(12);
    resetSlotAuthority();
    // readPosition() itself reads feedback, so also prove the next trajectory
    // starts at the synchronised feedback rather than the setpoint or old pose.
    f.kernel.moveAbsolute(30, { velocity: 40, acceleration: 200, deceleration: 80, jerk: 800, bufferMode: 0 });
    f.runtime.stepMotion(DT);
    expect(f.store.getFloat('Setpoint')).toBeGreaterThan(29);
    expect(f.store.getFloat('Setpoint')).toBeLessThan(30);
  });
});
