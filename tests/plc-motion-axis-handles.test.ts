// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { MotionBindingSession, RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { MOTION_ERROR } from '@rv-private/plc/rv-motion-kernel';
import { compileSt } from '@rv-private/plc/st-compiler';
import { applySchema, resolveComponentRefs, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off()); smoothMotionRegistry.reset();
  resetSlotAuthority(); resetProblemsForTests(); vi.restoreAllMocks();
});
const DT = 1 / 60;

/** Same real compiler/QuickJS/runtime setup as plc-motion-fbs, with Y before X in the axis list. */
async function fixture(type = 'MC_Halt', handles = true) {
  registerMotionComponents(); registerPlcProgramComponent();
  const provider = new FakeSmoothMotionProvider(); smoothMotionRegistry.register(provider);
  const scene = new Scene(); scene.name = 'Cell';
  const registry = new NodeRegistry(), store = new SignalStore(), reapply = new SignalReapplyRegistry();
  const context = { registry, signalStore: store, root: scene, scene, expectSceneReady: true, reapply } as unknown as ComponentContext;
  const components: RVComponent[] = [];
  const node = (parent: Object3D, name: string) => {
    const n = new Object3D(); n.name = name; parent.add(n); setNodeId(n, name.toLowerCase());
    registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n, ''); return n;
  };
  const attach = <T extends RVComponent>(n: Object3D, type: string, component: T) => {
    registry.register(type, NodeRegistry.computeNodePath(n), component); components.push(component); return component;
  };
  const code = `PROGRAM Main
VAR motion : AXES_GROUP_REF; en : MC_GroupEnable; move : MC_MoveLinearAbsolute;
${handles ? `first : AXIS_REF; second : AXIS_REF; p0 : MC_Power; p1 : MC_Power;
add0 : MC_AddAxisToGroup; add1 : MC_AddAxisToGroup;
r0 : MC_ReadActualPosition; r1 : MC_ReadActualPosition; reset : MC_Reset; reject : ${type};` : ''}
END_VAR
VAR_EXTERNAL power : BOOL; go : BOOL; axisGo : BOOL; resetGo : BOOL; END_VAR
${handles ? `p0(Axis := first, Enable := power); p1(Axis := second, Enable := power);
add0(AxesGroup := motion, Axis := first, Execute := TRUE);
add1(AxesGroup := motion, Axis := second, Execute := TRUE);
reset(Axis := second, Execute := resetGo);` : ''}
en(AxesGroup := motion, Execute := TRUE);
move(AxesGroup := motion, Execute := go, PositionX := 30.0, PositionY := 40.0);
${handles ? `r0(Axis := first, Enable := TRUE); r1(Axis := second, Enable := TRUE);
reject(Axis := first, Execute := axisGo);` : ''}
END_PROGRAM`;
  const p = node(scene, 'Program'); p.userData.realvirtual.PLCProgram = { Code: code, Active: true };
  const program = attach(p, 'PLCProgram', new RVPlcProgram(p));
  const g = node(scene, 'Motion'); g.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
  };
  const group = attach(g, 'MotionGroup', new RVMotionGroup(g));
  applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, g.userData.realvirtual.MotionGroup);
  Object.assign(group, { Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800 });
  const axes = ['Y', 'X'].map((name, i) => {
    const a = node(g, `Axis${name}`), signal = node(scene, `Setpoint${name}`);
    const axis = attach(a, 'MotionAxis', new RVMotionAxis(a));
    axis.Name = name; axis.Variable = handles ? ['first', 'second'][i] : '';
    axis.Setpoint = NodeRegistry.computeNodePath(signal);
    store.register(`Setpoint${name}`, axis.Setpoint, 0, 'PLCOutputFloat');
    return axis;
  });
  for (const [name, value] of Object.entries({ power: true, go: false, axisGo: false, resetGo: false })) {
    store.register(name, `Cell/${name}`, value, 'PLCInputBool');
  }
  resolveComponentRefs(group as unknown as Record<string, unknown>, registry);
  program.init(context); axes.forEach(axis => axis.init(context)); group.init(context); group.onSceneReady(context);
  const runtime = new RVPlcRuntime(store); runtime.setMotionScene(scene, registry);
  cleanup.push(() => { runtime.dispose(); components.reverse().forEach(c => c.dispose?.()); });
  const path = NodeRegistry.computeNodePath(p), runner = runtime.ensure(path, 'Main');
  const deploy = async () => {
    expect((await runner.deploy(code)).filter(d => d.severity === 'error')).toEqual([]);
    expect(runner.lastError).toBeNull();
  };
  await deploy();
  const kernel = runtime.motionKernel(path, 'motion')!; expect(kernel).not.toBeNull();
  const scan = (count = 1) => {
    for (let i = 0; i < count; i++) { runner.step(); runtime.stepMotion(DT); expect(runner.lastError).toBeNull(); }
  };
  const output = (instance: string, name: string) => runner.watch().get(`${instance}.${name}`);
  return { runtime, path, runner, kernel, group, axes, registry, p, store, reapply, provider, deploy, scan, output };
}

describe('axis handles through real PLC scans', () => {
  it('resolves index zero and one to one kernel and reads the corresponding group-axis positions', async () => {
    const f = await fixture();
    expect(f.runtime.motionHandle(f.path, 'FIRST')).toEqual({ kernel: f.kernel, axis: 0 });
    expect(f.runtime.motionHandle(f.path, 'second')).toEqual({ kernel: f.kernel, axis: 1 });
    expect(f.runtime.motionHandle(f.path, 'motion')).toEqual({ kernel: f.kernel, axis: null, externalAxis: null });
    f.scan(2);
    expect(f.output('p0', 'Status')).toBe(true); expect(f.output('p1', 'Status')).toBe(true);
    f.store.setMany({ go: true, resetGo: true }); f.scan(100);
    expect(f.output('reset', 'Done')).toBe(true); expect(f.output('reset', 'Error')).toBe(false);
    expect(f.output('move', 'Done')).toBe(true);
    expect(f.output('r0', 'Position')).toBe(40); expect(f.output('r1', 'Position')).toBe(30);
    f.store.set('power', false); f.scan(2);
    expect(f.output('p0', 'Status')).toBe(false); expect(f.output('p1', 'Status')).toBe(false);
  });

  it.each(['MC_MoveAbsolute', 'MC_MoveRelative', 'MC_MoveVelocity', 'MC_Halt', 'MC_Stop'])(
    'rejects %s without changing the running group command', async type => {
      const f = await fixture(type); f.scan(2); f.store.set('go', true); f.scan(5);
      const before = f.store.getFloat('SetpointY');
      f.store.set('axisGo', true); f.scan(2);
      expect(f.output('reject', 'Error')).toBe(true);
      expect(f.output('reject', 'ErrorID')).toBe(MOTION_ERROR.BINDING);
      expect(f.output('move', 'Active')).toBe(true); expect(f.output('move', 'CommandAborted')).toBe(false);
      expect(f.store.getFloat('SetpointY')).toBeGreaterThan(before);
      f.scan(100); expect(f.output('move', 'Done')).toBe(true);
      expect(f.store.getFloat('SetpointY')).toBe(40); expect(f.store.getFloat('SetpointX')).toBe(30);
    });

  it('retains legacy group behavior without any axis handle', async () => {
    const f = await fixture('MC_Halt', false); f.scan(2);
    expect(f.kernel.hasAxisHandle(0)).toBe(false);
    f.store.set('go', true); f.scan(100);
    expect(f.output('move', 'Done')).toBe(true);
    expect(f.store.getFloat('SetpointY')).toBe(40); expect(f.store.getFloat('SetpointX')).toBe(30);
  });

  it('rejects duplicate axis claims inside the same group and wrong handle kinds', async () => {
    const f = await fixture(), session = new MotionBindingSession(); cleanup.push(() => session.dispose());
    const handles = compileSt(`PROGRAM Main VAR motion : AXES_GROUP_REF; first : AXIS_REF; second : AXIS_REF; END_VAR END_PROGRAM`).program!.motionHandles!;
    const validate = () => session.validate([f.group], [{ node: f.p, handles }], f.registry);
    expect(validate().bindings[0].axisHandles.map(h => h.axisIndex)).toEqual([0, 1]);
    f.axes[1].Variable = 'FIRST';
    const duplicate = validate(); expect(duplicate.bindings).toEqual([]);
    expect(duplicate.diagnostics.some(d => d.message.includes('bound twice'))).toBe(true);
    f.axes[1].Variable = 'motion';
    expect(validate().diagnostics.some(d => d.message.includes('must name an AXIS_REF'))).toBe(true);
  });

  it('revalidates the group binding when an axis handle is called', async () => {
    const f = await fixture(); f.scan(2);
    f.group.Variable = 'other'; f.scan();
    expect(f.runtime.motionHandle(f.path, 'first')).toBeNull();
    expect(f.output('r0', 'ErrorID')).toBe(MOTION_ERROR.BINDING);
    expect(f.output('p0', 'ErrorID')).toBe(MOTION_ERROR.BINDING);
  });

  it('keeps one group writer and two replay registrations across reset and COLD redeploy', async () => {
    const f = await fixture(), writer = f.group.getSetpointWriter()!;
    const publish = vi.spyOn(writer, 'setMany'); f.scan(2);
    expect(f.reapply.size).toBe(2);
    f.store.set('go', true); f.scan(5);
    await f.runner.reset(); f.scan(2);
    expect(f.reapply.size).toBe(2); expect(f.group.getSetpointWriter()).toBe(writer);
    f.store.set('go', false); f.scan(100);
    await f.deploy(); f.scan(2);
    const next = f.runtime.motionKernel(f.path, 'motion')!;
    expect(next).not.toBe(f.kernel);
    expect(f.runtime.motionHandle(f.path, 'first')?.kernel).toBe(next);
    expect(f.reapply.size).toBe(2); expect(f.group.getSetpointWriter()).toBe(writer);
    f.store.set('go', true); publish.mockClear(); f.scan();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(Object.keys(publish.mock.calls[0][0]).sort()).toEqual(['SetpointX', 'SetpointY']);
    f.scan(100); expect(f.output('move', 'Done')).toBe(true);
  });
});
