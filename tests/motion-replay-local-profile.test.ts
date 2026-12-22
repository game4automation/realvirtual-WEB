// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import type { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { MOTION_ERROR } from '@rv-private/plc/rv-motion-kernel';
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

async function fixture(type: 'MC_MoveVelocity' | 'MC_MoveAbsolute') {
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
  const command = type === 'MC_MoveVelocity' ? 'Velocity := 40.0' : `Position := ${TARGET}.0`;
  const source = `PROGRAM Main
VAR motion : AXIS_REF; en : MC_Power; fb : ${type}; END_VAR
VAR_EXTERNAL go : BOOL; END_VAR
en(Axis := motion, Enable := TRUE);
fb(Axis := motion, Execute := go, ${command});
END_PROGRAM`;
  const p = node(scene, 'Program'); p.userData.realvirtual.PLCProgram = { Code: source, Active: true };
  const program = attach(p, 'PLCProgram', new RVPlcProgram(p));
  const g = node(scene, 'Motion'); g.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
  };
  const group = attach(g, 'MotionGroup', new RVMotionGroup(g));
  applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, g.userData.realvirtual.MotionGroup);
  Object.assign(group, { Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800 });
  const channels = (['X'] as const).map((name, i) => {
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
    _structuralEditHolds: () => false,
    blockageWatch: { reset() {} }, chainManager: { resetAll() {} },
    ribbonManager: { resetAll() {} }, statisticsManager: { resetAll() {} },
  });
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
  for (let n = 0; n < 10; n++) viewer._tickOnce(DT);
  expect(runner.lastError).toBeNull(); expect(runner.watch().get('fb.Busy')).toBe(true);
  expect(kernel.state).toBe('GroupMoving');
  return { viewer, store, drive: channels[0].drive, plugin, group, kernel, runtime, runner, channels };
}

function expectHealthy(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.runner.lastError).toBeNull();
  expect(f.runner.watch().get('en.Error')).toBe(false);
  expect(f.runner.watch().get('en.ErrorID')).toBe(0);
  expect(f.kernel.errorId).toBe(0);
}

function replayDuringMotion(f: Awaited<ReturnType<typeof fixture>>) {
  const before = f.store.getFloat('Setpoint');
  f.viewer._tickOnce(DT);
  const position = f.store.getFloat('Setpoint'), step = position - before;
  expect(step).toBeGreaterThan(0);
  // Deliberately stale feedback detects accidental synchronisation, even if
  // the provider overwrites the retained position on the following tick.
  f.store.set('Actual', START);
  const retained = (f.kernel as unknown as { position: { x: number } }).position;
  expect(retained.x).toBeCloseTo(position, 9);
  f.viewer.signalReapply.reapplyAll();
  expect(f.kernel.state).toBe('GroupMoving');
  expect(retained.x).toBeCloseTo(position, 9);
  expect(f.store.getFloat('Setpoint')).toBe(position);
  for (let n = 0; n < 5; n++) {
    const previous = f.store.getFloat('Setpoint');
    f.viewer._tickOnce(DT);
    expectHealthy(f);
    expect(f.kernel.state).toBe('GroupMoving');
    expect(f.store.getFloat('Setpoint')).toBeGreaterThan(previous);
    expect(f.store.getFloat('Setpoint') - previous).toBeCloseTo(step, 9);
  }
}

describe('reconnect replay during a locally owned motion profile', () => {
  it('keeps MC_MoveVelocity healthy and continuous across replay', async () => {
    const f = await fixture('MC_MoveVelocity');
    expectHealthy(f);
    replayDuringMotion(f);
    expect(f.runner.watch().get('fb.Busy')).toBe(true);
  });

  it('keeps MC_MoveAbsolute continuous and reaches Done at its target', async () => {
    const f = await fixture('MC_MoveAbsolute');
    replayDuringMotion(f);
    for (let n = 0; n < 180; n++) f.viewer._tickOnce(DT);
    expectHealthy(f);
    expect(f.runner.watch().get('fb.Done')).toBe(true);
    expect(f.kernel.state).toBe('GroupStandby');
    expect(f.store.getFloat('Setpoint')).toBeCloseTo(TARGET, 9);
    expect(f.store.getFloat('Actual')).toBeCloseTo(TARGET, 9);
    expect(f.drive.currentPosition).toBeCloseTo(TARGET, 9);
  });

  it('still faults a running live-controlled axis on replay', async () => {
    const f = await fixture('MC_MoveVelocity');
    const setpoint = f.store.getFloat('Setpoint');
    setSignalLiveControlled('Setpoint', true);
    f.viewer.signalReapply.reapplyAll();
    expect(f.kernel.state).toBe('GroupErrorStop');
    expect(f.kernel.errorId).toBe(MOTION_ERROR.FORCED);
    f.viewer._tickOnce(DT);
    expect(f.runner.lastError).toBeNull();
    expect(f.runner.watch().get('en.Error')).toBe(true);
    expect(f.runner.watch().get('en.ErrorID')).toBe(MOTION_ERROR.FORCED);
    expect(f.store.getFloat('Setpoint')).toBe(setpoint);
  });
});
