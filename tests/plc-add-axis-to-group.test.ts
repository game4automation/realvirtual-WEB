// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { MOTION_ERROR } from '@rv-private/plc/rv-motion-kernel';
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

/** Real compiler, QuickJS bridge and runtime; axis-list order deliberately differs from XYZ. */
async function fixture(options: { foreign?: boolean; handles?: boolean; secondIdent?: number; identifiers?: boolean; reject?: string; arrayInput?: boolean } = {}) {
  const { foreign = false, handles = true, secondIdent = 1, identifiers = true, reject = 'MC_Halt', arrayInput = false } = options;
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
VAR motion : AXES_GROUP_REF; en : MC_GroupEnable; move : MC_MoveLinearAbsolute; quotient : REAL;
${arrayInput ? 'pose : ARRAY[0..5] OF LREAL;' : ''}
${handles ? `first : AXIS_REF; second : AXIS_REF; add0 : MC_AddAxisToGroup; add1 : MC_AddAxisToGroup;
p0 : MC_Power; p1 : MC_Power; r0 : MC_ReadActualPosition; r1 : MC_ReadActualPosition;
reset : MC_Reset; reject : ${reject};` : ''}
${foreign ? 'foreignGroup : AXES_GROUP_REF; foreignAxis : AXIS_REF; wrong : MC_AddAxisToGroup;' : ''}
END_VAR
VAR_EXTERNAL power : BOOL; addFirst : BOOL; addSecond : BOOL; enable : BOOL; go : BOOL;
axisGo : BOOL; resetGo : BOOL; trip : BOOL; divisor : REAL; END_VAR
${handles ? `p0(Axis := first, Enable := power); p1(Axis := second, Enable := power);
add0(AxesGroup := motion, Axis := first, Execute := addFirst${identifiers ? ', IdentInGroup := 0' : ''});
add1(AxesGroup := motion, Axis := second, Execute := addSecond${identifiers ? `, IdentInGroup := ${secondIdent}` : ''});
reset(Axis := second, Execute := resetGo);` : ''}
${foreign ? 'wrong(AxesGroup := motion, Axis := foreignAxis, Execute := axisGo);' : ''}
en(AxesGroup := motion, Execute := enable);
${arrayInput ? `pose[0] := 30.0; pose[1] := 40.0;
move(AxesGroup := motion, Execute := go, Position := pose);
pose[0] := 99.0; move.Position[1] := 88.0;`
  : 'move(AxesGroup := motion, Execute := go, PositionX := 30.0, PositionY := 40.0);'}
${handles ? `r0(Axis := first, Enable := TRUE); r1(Axis := second, Enable := TRUE);
reject(Axis := first, Execute := axisGo);` : ''}
IF trip THEN quotient := 1.0 / divisor; END_IF;
END_PROGRAM`;
  const p = node(scene, 'Program'); p.userData.realvirtual.PLCProgram = { Code: code, Active: true };
  const program = attach(p, 'PLCProgram', new RVPlcProgram(p));
  const groups: RVMotionGroup[] = [], axes: RVMotionAxis[] = [];
  const makeGroup = (name: string, variable: string, coordinates: string[], variables: string[]) => {
    const g = node(scene, name); g.userData.realvirtual.MotionGroup = {
      Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: variable,
    };
    const group = attach(g, 'MotionGroup', new RVMotionGroup(g)); groups.push(group);
    applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, g.userData.realvirtual.MotionGroup);
    Object.assign(group, { Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800 });
    coordinates.forEach((coordinate, index) => {
      const a = node(g, `Axis${coordinate}`), signal = node(scene, `${name}Setpoint${coordinate}`);
      const axis = attach(a, 'MotionAxis', new RVMotionAxis(a)); axes.push(axis);
      axis.Name = coordinate; axis.Variable = variables[index] ?? ''; axis.Setpoint = NodeRegistry.computeNodePath(signal);
      store.register(`${name}Setpoint${coordinate}`, axis.Setpoint, 0, 'PLCOutputFloat');
    });
    return group;
  };
  const group = makeGroup('Motion', 'motion', ['Y', 'X'], handles ? ['first', 'second'] : []);
  if (foreign) makeGroup('Other', 'foreignGroup', ['X'], ['foreignAxis']);
  for (const [name, value] of Object.entries({ power: true, addFirst: true, addSecond: true, enable: true,
    go: false, axisGo: false, resetGo: false, trip: false, divisor: 0 })) {
    store.register(name, `Cell/${name}`, value, typeof value === 'boolean' ? 'PLCInputBool' : 'PLCInputFloat');
  }
  for (const candidate of groups) resolveComponentRefs(candidate as unknown as Record<string, unknown>, registry);
  program.init(context); axes.forEach(axis => axis.init(context));
  groups.forEach(candidate => { candidate.init(context); candidate.onSceneReady(context); });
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
  return { runtime, path, runner, kernel, group, store, provider, reapply, deploy, scan, output };
}

describe('MC_AddAxisToGroup through real PLC scans', () => {
  it.each([true, false])('adds both axes, then enables, powers and reads them (identifiers=%s)', async identifiers => {
    const f = await fixture({ identifiers }); f.scan(2);
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel: f.kernel, axis: 0 });
    expect(f.runtime.motionHandle(f.path, 'second')).toEqual({ kernel: f.kernel, axis: 1 });
    for (const instance of ['add0', 'add1', 'en']) {
      expect(f.output(instance, 'Done')).toBe(true); expect(f.output(instance, 'Error')).toBe(false);
    }
    expect(f.output('add0', 'Active')).toBeUndefined(); expect(f.output('add0', 'CommandAborted')).toBeUndefined();
    expect(f.output('p0', 'Status')).toBe(true); expect(f.output('p1', 'Status')).toBe(true);
    f.store.setMany({ go: true, resetGo: true }); f.scan(100);
    expect(f.output('reset', 'Done')).toBe(true); expect(f.output('move', 'Done')).toBe(true);
    expect(f.output('r0', 'Position')).toBe(40); expect(f.output('r1', 'Position')).toBe(30);
    f.store.set('power', false); f.scan(2);
    expect(f.output('p0', 'Status')).toBe(false); expect(f.output('p1', 'Status')).toBe(false);
  });

  it('requires the missing axis and a fresh Enable edge after completing membership', async () => {
    const f = await fixture(); f.store.set('addSecond', false); f.scan(2);
    expect(f.output('en', 'ErrorID')).toBe(MOTION_ERROR.MEMBERSHIP); expect(f.kernel.state).toBe('GroupDisabled');
    f.store.setMany({ addSecond: true, enable: false }); f.scan(2);
    f.store.set('enable', true); f.scan(2);
    expect(f.output('en', 'Done')).toBe(true); expect(f.output('en', 'Error')).toBe(false);
  });

  it('requires power even after every axis has been added', async () => {
    const f = await fixture(); f.store.set('power', false); f.scan(2);
    expect(f.output('add0', 'Done')).toBe(true); expect(f.output('add1', 'Done')).toBe(true);
    expect(f.output('en', 'ErrorID')).toBe(MOTION_ERROR.MEMBERSHIP);
    f.store.setMany({ power: true, enable: false }); f.scan();
    f.store.set('enable', true); f.scan(2); expect(f.output('en', 'Done')).toBe(true);
  });

  it('rejects a second Execute on the same axis without faulting the enabled group', async () => {
    const f = await fixture(); f.scan(2); f.store.set('addFirst', false); f.scan();
    f.store.set('addFirst', true); f.scan(2);
    expect(f.output('add0', 'ErrorID')).toBe(MOTION_ERROR.MEMBERSHIP);
    expect(f.kernel.state).toBe('GroupStandby'); expect(f.kernel.errorId).toBe(0);
  });

  it('rejects duplicate explicit IdentInGroup zero without binding the second axis', async () => {
    const f = await fixture({ secondIdent: 0 }); f.scan(2);
    expect(f.output('add0', 'Done')).toBe(true);
    expect(f.output('add1', 'ErrorID')).toBe(MOTION_ERROR.MEMBERSHIP);
    expect(f.output('en', 'ErrorID')).toBe(MOTION_ERROR.MEMBERSHIP);
  });

  it('resolves both handles and rejects a foreign axis without changing either group', async () => {
    const f = await fixture({ foreign: true }); f.scan(2);
    const foreign = f.runtime.motionHandle(f.path, 'foreignAxis')!.kernel;
    expect(foreign).not.toBe(f.kernel);
    f.store.set('axisGo', true); f.scan(2);
    expect(f.output('wrong', 'ErrorID')).toBe(MOTION_ERROR.FOREIGN_AXIS);
    expect(f.kernel.state).toBe('GroupStandby'); expect(foreign.state).toBe('GroupDisabled');
    expect(foreign.command(foreign.addAxisToGroup(foreign, 0))?.status).toBe('done');
  });

  it('revalidates the group binding through both handle ports', async () => {
    const f = await fixture(); f.scan(2);
    f.group.Variable = 'other'; f.store.set('addFirst', false); f.scan();
    f.store.set('addFirst', true); f.scan(2);
    expect(f.output('add0', 'ErrorID')).toBe(MOTION_ERROR.BINDING);
    expect(f.output('r0', 'ErrorID')).toBe(MOTION_ERROR.BINDING);
  });

  it('leaves no membership, identifier, power or motion behind when the guest scan fails', async () => {
    const f = await fixture(), writer = f.group.getSetpointWriter()!;
    const publish = vi.spyOn(writer, 'setMany');
    f.store.setMany({ trip: true, go: true }); f.runner.step(); f.runtime.stepMotion(DT);
    expect(f.runner.lastError).toMatch(/Division by zero/);
    expect(f.kernel.axisPowered(0)).toBe(false); expect(f.kernel.axisPowered(1)).toBe(false);
    expect(publish).not.toHaveBeenCalled();
    expect(f.store.getFloat('MotionSetpointX')).toBe(0); expect(f.store.getFloat('MotionSetpointY')).toBe(0);
    expect(f.kernel.command(f.kernel.addAxisToGroup(f.kernel, 1, 0))?.status).toBe('done');
    expect(f.kernel.command(f.kernel.addAxisToGroup(f.kernel, 0, 1))?.status).toBe('done');
  });

  it('discards AddAxis and an array move together after a guest failure, then accepts a clean redeploy', async () => {
    const f = await fixture({ arrayInput: true }), writer = f.group.getSetpointWriter()!;
    const publish = vi.spyOn(writer, 'setMany');
    f.store.setMany({ trip: true, go: true }); f.runner.step();
    expect(f.runner.state).toBe('error'); expect(f.runner.lastError).toMatch(/Division by zero/);
    for (let i = 0; i < 5; i++) f.runtime.stepMotion(DT);
    // A failed guest scan faults the task, but none of its staged requests may take effect.
    expect(f.kernel.state).toBe('GroupErrorStop'); expect(f.kernel.errorId).toBe(MOTION_ERROR.STATE);
    expect(f.kernel.axisPowered(0)).toBe(false); expect(f.kernel.axisPowered(1)).toBe(false);
    expect(f.provider.createCount).toBe(0); expect(publish).not.toHaveBeenCalled();
    expect(f.store.getFloat('MotionSetpointX')).toBe(0); expect(f.store.getFloat('MotionSetpointY')).toBe(0);
    // Swap the identifiers to prove that neither membership nor identifier reservations leaked.
    expect(f.kernel.command(f.kernel.addAxisToGroup(f.kernel, 1, 0))?.status).toBe('done');
    expect(f.kernel.command(f.kernel.addAxisToGroup(f.kernel, 0, 1))?.status).toBe('done');

    f.store.setMany({ trip: false, go: false }); await f.deploy(); f.scan(2);
    expect(f.output('add0', 'Done')).toBe(true); expect(f.output('add1', 'Done')).toBe(true);
    expect(f.output('en', 'Done')).toBe(true);
    f.store.set('go', true); f.scan(100);
    expect(f.output('move', 'Done')).toBe(true);
    // The committed command owns its array despite the subsequent guest mutations.
    expect(f.store.getFloat('MotionSetpointX')).toBe(30); expect(f.store.getFloat('MotionSetpointY')).toBe(40);
  });

  it.each(['MC_MoveAbsolute', 'MC_MoveRelative', 'MC_MoveVelocity', 'MC_Halt', 'MC_Stop'])(
    'rejects %s on an added axis while the group keeps moving', async reject => {
      const f = await fixture({ reject }); f.scan(2); f.store.set('go', true); f.scan(5);
      const before = f.store.getFloat('MotionSetpointY'); f.store.set('axisGo', true); f.scan(2);
      expect(f.output('reject', 'ErrorID')).toBe(MOTION_ERROR.BINDING);
      expect(f.output('move', 'Active')).toBe(true); expect(f.output('move', 'CommandAborted')).toBe(false);
      expect(f.store.getFloat('MotionSetpointY')).toBeGreaterThan(before);
      f.scan(100); expect(f.output('move', 'Done')).toBe(true);
    });

  it('keeps legacy groups without axis handles usable', async () => {
    const f = await fixture({ handles: false }); f.scan(2);
    expect(f.output('en', 'Done')).toBe(true); f.store.set('go', true); f.scan(100);
    expect(f.output('move', 'Done')).toBe(true);
    expect(f.store.getFloat('MotionSetpointY')).toBe(40); expect(f.store.getFloat('MotionSetpointX')).toBe(30);
  });

  it('rebuilds membership on hard reset and COLD with exactly one writer per setpoint', async () => {
    const f = await fixture(), writer = f.group.getSetpointWriter()!;
    const publish = vi.spyOn(writer, 'setMany'); f.scan(2);
    const expectOneWriter = () => {
      expect(writer.writerId.startsWith('component:MotionGroup:')).toBe(true);
      for (const signal of ['MotionSetpointX', 'MotionSetpointY']) {
        expect(f.store.getWriterInventory().filter(entry => entry.signal === signal).map(entry => entry.writerId))
          .toEqual([writer.writerId]);
      }
    };
    expect(f.reapply.size).toBe(2); f.store.set('go', true); f.scan(5);
    expectOneWriter();
    await f.runner.reset();
    expect(f.kernel.axisPowered(0)).toBe(false);
    f.store.setMany({ go: false, addFirst: false, addSecond: false }); f.scan(2);
    expect(f.output('en', 'ErrorID')).toBe(MOTION_ERROR.MEMBERSHIP);
    f.store.setMany({ addFirst: true, addSecond: true, enable: false }); f.scan(2);
    f.store.set('enable', true); f.scan(2); expect(f.output('en', 'Done')).toBe(true);
    expect(f.reapply.size).toBe(2); expect(f.group.getSetpointWriter()).toBe(writer);
    await f.deploy();
    const next = f.runtime.motionKernel(f.path, 'motion')!;
    expect(next).not.toBe(f.kernel); expect(next.axisPowered(0)).toBe(false);
    f.store.setMany({ addFirst: false, addSecond: false }); f.scan(2);
    expect(f.output('en', 'ErrorID')).toBe(MOTION_ERROR.MEMBERSHIP);
    f.store.setMany({ addFirst: true, addSecond: true, enable: false }); f.scan(2);
    f.store.set('enable', true); f.scan(2); expect(f.output('en', 'Done')).toBe(true);
    expect(f.reapply.size).toBe(2); expect(f.group.getSetpointWriter()).toBe(writer);
    expect(f.runtime.motionHandle(f.path, 'first')?.kernel).toBe(next);
    f.store.set('go', true); publish.mockClear(); f.scan();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(Object.keys(publish.mock.calls[0][0]).sort()).toEqual(['MotionSetpointX', 'MotionSetpointY']);
    expectOneWriter();
    f.scan(100); expect(f.output('move', 'Done')).toBe(true);
  });
});
