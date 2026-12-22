// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { MotionBindingSession, RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { compileSt } from '@rv-private/plc/st-compiler';
import { MOTION_ERROR } from '@rv-private/plc/rv-motion-kernel';
import { applySchema, getSchemaDefaults, resolveComponentRefs, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import schema from '../schema/v1/rv-odt.json';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(dispose => dispose());
  smoothMotionRegistry.reset(); resetSlotAuthority(); resetProblemsForTests(); vi.restoreAllMocks();
});

const source = `PROGRAM Main
VAR motion : AXES_GROUP_REF; first : AXIS_REF; second : AXIS_REF;
  en : MC_GroupEnable; move : MC_MoveLinearAbsolute;
  add0 : MC_AddAxisToGroup; add1 : MC_AddAxisToGroup;
  p0 : MC_Power; p1 : MC_Power; r0 : MC_ReadActualPosition; r1 : MC_ReadActualPosition;
END_VAR
VAR_EXTERNAL go : BOOL; END_VAR
p0(Axis := first, Enable := TRUE); p1(Axis := second, Enable := TRUE);
add0(AxesGroup := motion, Axis := first, Execute := TRUE);
add1(AxesGroup := motion, Axis := second, Execute := TRUE);
en(AxesGroup := motion, Execute := TRUE);
move(AxesGroup := motion, Execute := go, PositionX := 30.0, PositionY := 40.0);
r0(Axis := first, Enable := TRUE); r1(Axis := second, Enable := TRUE);
END_PROGRAM`;

/** Real compiler, binding session and QuickJS runner; axis order intentionally differs from X/Y. */
function fixture(code = source) {
  registerMotionComponents(); registerPlcProgramComponent();
  smoothMotionRegistry.register(new FakeSmoothMotionProvider());
  const scene = new Scene(); scene.name = 'Cell';
  const registry = new NodeRegistry(), store = new SignalStore(), reapply = new SignalReapplyRegistry();
  const context = { registry, signalStore: store, reapply, root: scene, scene, expectSceneReady: true } as unknown as ComponentContext;
  const components: RVComponent[] = [];
  const node = (parent: Object3D, name: string) => {
    const n = new Object3D(); n.name = name; parent.add(n); setNodeId(n, name.toLowerCase());
    registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n, ''); return n;
  };
  const attach = <T extends RVComponent>(n: Object3D, type: string, component: T) => {
    registry.register(type, NodeRegistry.computeNodePath(n), component); components.push(component); return component;
  };
  const p = node(scene, 'Program'); p.userData.realvirtual.PLCProgram = { Code: code, Active: true };
  const program = attach(p, 'PLCProgram', new RVPlcProgram(p));
  const g = node(scene, 'Motion'); g.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
  };
  const group = attach(g, 'MotionGroup', new RVMotionGroup(g));
  applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, g.userData.realvirtual.MotionGroup);
  Object.assign(group, { Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800 });
  const axes = ['Y', 'X'].map((name, index) => {
    const a = node(g, `Axis${name}`), signal = node(scene, `Setpoint${name}`);
    a.userData.realvirtual.MotionAxis = { Name: name, Variable: ['first', 'second'][index],
      Setpoint: { type: 'ComponentReference', address: `#setpoint${name.toLowerCase()}`, componentType: 'PLCOutputFloat' } };
    const axis = attach(a, 'MotionAxis', new RVMotionAxis(a));
    store.register(`Setpoint${name}`, NodeRegistry.computeNodePath(signal), 0, 'PLCOutputFloat');
    applySchema(axis as unknown as Record<string, unknown>, RVMotionAxis.schema, a.userData.realvirtual.MotionAxis);
    resolveComponentRefs(axis as unknown as Record<string, unknown>, registry);
    return axis;
  });
  store.register('go', 'Cell/go', false, 'PLCInputBool');
  resolveComponentRefs(group as unknown as Record<string, unknown>, registry);
  program.init(context); axes.forEach(axis => axis.init(context)); group.init(context); group.onSceneReady(context);
  const session = new MotionBindingSession(), runtime = new RVPlcRuntime(store);
  runtime.setMotionScene(scene, registry);
  cleanup.push(() => { runtime.dispose(); session.dispose(); components.reverse().forEach(component => component.dispose?.()); });
  const path = NodeRegistry.computeNodePath(p), runner = runtime.ensure(path, 'Main');
  const validate = () => session.validate([group], [{ node: p, handles: compileSt(code).program!.motionHandles! }], registry);
  const deploy = () => runner.deploy(code);
  const deployOk = async () => { expect(await deploy()).toEqual([]); expect(runner.lastError).toBeNull(); };
  const edit = (axis: RVMotionAxis, fields: Partial<Pick<RVMotionAxis, 'Variable' | 'Unit'>>) => {
    Object.assign(axis.node.userData.realvirtual.MotionAxis, fields);
    applySchema(axis as unknown as Record<string, unknown>, RVMotionAxis.schema, axis.node.userData.realvirtual.MotionAxis);
    resolveComponentRefs(axis as unknown as Record<string, unknown>, registry);
    axis.reapplyConfig();
  };
  const scan = (count = 1) => {
    for (let i = 0; i < count; i++) { runner.step(); runtime.stepMotion(1 / 60); expect(runner.lastError).toBeNull(); }
  };
  const output = (instance: string, field: string) => runner.watch().get(`${instance}.${field}`);
  return { group, axes, registry, store, runtime, path, runner, validate, deploy, deployOk, edit, scan, output };
}

describe('MotionAxis schema and deploy diagnostics', () => {
  it('declares defaults, enum and axis-unit signal slots without object-typed fields', () => {
    registerMotionComponents();
    expect(getSchemaDefaults('MotionAxis')).toMatchObject({ Variable: '', Unit: 'mm' });
    const axis = new RVMotionAxis(new Object3D());
    expect(axis.Variable).toBe(''); expect(axis.Unit).toBe('mm');
    expect(RVMotionAxis.schema.Variable).toEqual({ type: 'string', default: '' });
    expect(RVMotionAxis.schema.Unit).toEqual({ type: 'enum', default: 'mm', enumMap: { mm: 'mm', deg: 'deg' } });
    expect(schema.$defs.MotionAxis.properties.Setpoint.description).toContain('in the axis unit (`Unit`)');
    expect(schema.$defs.MotionAxis.properties.Feedback.description).toContain('in the axis unit (`Unit`)');
    for (const descriptor of Object.values(RVMotionAxis.schema)) expect(descriptor.type).not.toBe('object');
    applySchema(axis as unknown as Record<string, unknown>, RVMotionAxis.schema, { Variable: 'joint', Unit: 'deg' });
    expect(axis.Variable).toBe('joint'); expect(axis.Unit).toBe('deg');
  });

  it.each(['missing', 'motion'])('reports deploy-axis-variable for %s and refuses the real deploy', async variable => {
    const f = fixture(); f.edit(f.axes[0], { Variable: variable });
    const result = f.validate(); expect(result.bindings).toEqual([]);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ node: f.axes[0].node, reason: 'deploy-axis-variable' }));
    expect(getProblems().some(problem => problem.id.endsWith(':deploy-axis-variable'))).toBe(true);
    expect((await f.deploy()).some(d => d.severity === 'error' && d.message.includes('MotionAxis.Variable'))).toBe(true);
    expect(f.store.getWriterInventory()).toEqual([]);
  });

  it('refreshes axis-unit diagnostics and blocks deployment until Cartesian units are restored', async () => {
    const f = fixture(); f.edit(f.axes[0], { Unit: 'deg' });
    expect(f.group.configurationDiagnostics(f.registry)).toContainEqual(expect.objectContaining({ node: f.axes[0].node, reason: 'axis-unit' }));
    expect(getProblems().some(problem => problem.code === 'motion-configuration' && problem.id.endsWith(':axis-unit'))).toBe(true);
    expect(f.validate().bindings).toEqual([]);
    expect((await f.deploy()).some(d => d.severity === 'error' && d.message.includes('MotionAxis.Unit'))).toBe(true);
    f.edit(f.axes[0], { Unit: 'mm' });
    expect(f.group.configurationDiagnostics(f.registry)).toEqual([]);
    await f.deployOk();
    expect(getProblems().some(problem => problem.id.includes('axis-unit'))).toBe(false);
  });

  it('refuses two axes claiming the same case-insensitive variable', async () => {
    const f = fixture(); f.edit(f.axes[1], { Variable: 'FIRST' });
    expect(f.validate().bindings).toEqual([]);
    expect(getProblems().some(problem => problem.detail.includes("'first' is bound twice"))).toBe(true);
    expect((await f.deploy()).some(d => d.severity === 'error' && d.message.includes('bound twice'))).toBe(true);
  });

  it('refuses a variable claimed by both an axis and its group', async () => {
    const f = fixture(); f.edit(f.axes[0], { Variable: 'MOTION' });
    const result = f.validate(); expect(result.bindings).toEqual([]);
    expect(result.diagnostics.some(d => d.message.includes("'motion' is bound twice"))).toBe(true);
    expect((await f.deploy()).some(d => d.severity === 'error' && d.message.includes('bound twice'))).toBe(true);
  });
});

describe('MotionAxis deploy lifecycle', () => {
  it('keeps a moving task and its handles until redeploy, then uses the new axis assignment', async () => {
    const f = fixture(); await f.deployOk(); f.scan(2);
    const kernel = f.runtime.motionKernel(f.path, 'motion')!;
    expect(f.group.pendingRedeploy).toBe(false);
    f.store.set('go', true); f.scan(5);
    expect(f.output('move', 'Active')).toBe(true);
    const before = f.store.getFloat('SetpointY');
    f.edit(f.axes[0], { Variable: 'second', Unit: 'deg' });
    f.edit(f.axes[1], { Variable: 'first' });
    expect(f.group.pendingRedeploy).toBe(true);
    expect(getProblems().some(problem => problem.id.endsWith(':axis-unit'))).toBe(true);
    f.scan(2);
    expect(f.runtime.motionKernel(f.path, 'motion')).toBe(kernel);
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel, axis: 0 });
    expect(f.output('move', 'Active')).toBe(true); expect(f.output('move', 'CommandAborted')).toBe(false);
    expect(f.store.getFloat('SetpointY')).toBeGreaterThan(before);
    f.scan(100);
    expect(f.output('move', 'Done')).toBe(true);
    expect(f.output('r0', 'Position')).toBe(40); expect(f.output('r1', 'Position')).toBe(30);
    f.edit(f.axes[0], { Unit: 'mm' }); f.store.set('go', false); f.scan(2);
    await f.deployOk(); expect(f.group.pendingRedeploy).toBe(false); f.scan(2);
    const next = f.runtime.motionKernel(f.path, 'motion')!; expect(next).not.toBe(kernel);
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel: next, axis: 1 });
    expect(f.output('r0', 'Position')).toBe(30); expect(f.output('r1', 'Position')).toBe(40);
  });

  it('copies fields at deploy even when no task has been requested yet', async () => {
    const f = fixture(); await f.deployOk();
    const capture = vi.spyOn(f.group, 'captureMotionConfiguration');
    f.edit(f.axes[0], { Variable: 'missing', Unit: 'deg' });
    expect(f.group.pendingRedeploy).toBe(true);
    const kernel = f.runtime.motionKernel(f.path, 'motion')!; expect(kernel).not.toBeNull();
    expect(capture).not.toHaveBeenCalled();
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel, axis: 0 });
    f.scan(2); f.store.set('go', true); f.scan(100);
    expect(f.output('move', 'Done')).toBe(true);
    expect((await f.deploy()).some(d => d.severity === 'error')).toBe(true);
    expect(f.group.pendingRedeploy).toBe(true);
  });

  it('clears the model pending flag when authored values return to the deployed values', async () => {
    const f = fixture(); await f.deployOk();
    f.edit(f.axes[0], { Unit: 'deg' }); expect(f.group.pendingRedeploy).toBe(true);
    f.edit(f.axes[0], { Unit: 'mm' }); expect(f.group.pendingRedeploy).toBe(false);
    f.edit(f.axes[0], { Variable: '' }); expect(f.group.pendingRedeploy).toBe(true);
    f.edit(f.axes[0], { Variable: 'first' }); expect(f.group.pendingRedeploy).toBe(false);
    expect(getProblems()).toEqual([]);
  });

  it('still stops the running task when MotionGroup.Variable changes', async () => {
    const f = fixture(); await f.deployOk(); f.scan(2);
    const kernel = f.runtime.motionKernel(f.path, 'motion')!;
    f.store.set('go', true); f.scan(5);
    const stop = vi.spyOn(kernel, 'lifecycleStop');
    f.group.Variable = 'other'; f.group.reapplyConfig(); f.scan();
    expect(stop).toHaveBeenCalledWith('cold');
    expect(f.runtime.motionHandle(f.path, 'first')).toBeNull();
    expect(f.output('r0', 'ErrorID')).toBe(MOTION_ERROR.BINDING);
    expect(f.group.pendingRedeploy).toBe(false);
    f.scan(100); expect(kernel.atStandstill).toBe(true);
    expect(f.store.getFloat('SetpointY')).toBeLessThan(40);
  });
});
