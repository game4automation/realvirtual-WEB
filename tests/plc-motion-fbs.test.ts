// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { compileSt, FB_SIGNATURES } from '@rv-private/plc/st-compiler';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import type { RVPlcRunner } from '@rv-private/plc/rv-plc-runner';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { MotionBindingSession, RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { MOTION_ERROR } from '@rv-private/plc/rv-motion-kernel';
import { createFbInstance, PlcClock } from '@rv-private/plc/rv-plc-fbs';
import { ST_MOTION_COMPLETIONS } from '@rv-private/plugins/plc/st-monarch';
import { applySchema, resolveComponentRefs, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { resetSlotAuthority, setSignalLiveControlled } from '../src/core/engine/rv-slot-authority';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off()); smoothMotionRegistry.reset();
  resetSlotAuthority(); resetProblemsForTests(); vi.restoreAllMocks();
});
const DT = 1 / 60;
const types = ['MC_Power', 'MC_Reset', 'MC_ReadActualPosition', 'MC_MoveAbsolute', 'MC_MoveRelative',
  'MC_MoveVelocity', 'MC_Halt', 'MC_Stop', 'MC_GroupEnable', 'MC_GroupDisable', 'MC_GroupReset',
  'MC_MoveLinearAbsolute', 'MC_GroupStop', 'MC_GroupReadActualPosition'];
/** Checked for signature, defaults and completion only (their handshakes live in the robot tests). */
const signatureOnlyTypes = ['MC_MoveDirectAbsolute'];
const expression: Record<string, string> = { Enable: 'sample', Execute: 'go', Position: 'target', Distance: 'distance',
  PositionX: 'target', PositionY: '0.0', PositionZ: '0.0', Velocity: 'speed', Acceleration: 'accel',
  Deceleration: 'decel', Jerk: 'jerk', Direction: 'direction', BufferMode: 'buffer' };

// Independent transcription of the binding signature table, not generated from the implementation.
const profilePorts = 'Velocity:REAL Acceleration:REAL Deceleration:REAL Jerk:REAL';
const errorPorts = 'Error:BOOL ErrorID:DINT';
const commandPorts = `Done:BOOL Busy:BOOL Active:BOOL CommandAborted:BOOL ${errorPorts}`;
const donePorts = `Done:BOOL Busy:BOOL ${errorPorts}`;
const readPorts = `Valid:BOOL Busy:BOOL ${errorPorts}`;
const expectedSignatures: Record<string, readonly [string, string]> = {
  MC_Power: ['Axis:AXIS_REF Enable:BOOL', `Status:BOOL Valid:BOOL ${errorPorts}`],
  MC_Reset: ['Axis:AXIS_REF Execute:BOOL', donePorts],
  MC_ReadActualPosition: ['Axis:AXIS_REF Enable:BOOL', `${readPorts} Position:REAL`],
  MC_MoveAbsolute: [`Axis:AXIS_REF Execute:BOOL Position:REAL ${profilePorts} Direction:INT BufferMode:INT`, commandPorts],
  MC_MoveRelative: [`Axis:AXIS_REF Execute:BOOL Distance:REAL ${profilePorts} BufferMode:INT`, commandPorts],
  MC_MoveVelocity: [`Axis:AXIS_REF Execute:BOOL ${profilePorts} Direction:INT BufferMode:INT`, `InVelocity:BOOL Busy:BOOL Active:BOOL CommandAborted:BOOL ${errorPorts}`],
  MC_Halt: ['Axis:AXIS_REF Execute:BOOL Deceleration:REAL Jerk:REAL BufferMode:INT', commandPorts],
  MC_Stop: ['Axis:AXIS_REF Execute:BOOL Deceleration:REAL Jerk:REAL', `${donePorts} CommandAborted:BOOL`],
  MC_GroupEnable: ['AxesGroup:AXES_GROUP_REF Execute:BOOL', donePorts],
  MC_GroupDisable: ['AxesGroup:AXES_GROUP_REF Execute:BOOL', donePorts],
  MC_GroupReset: ['AxesGroup:AXES_GROUP_REF Execute:BOOL', donePorts],
  MC_MoveLinearAbsolute: [`AxesGroup:AXES_GROUP_REF Execute:BOOL PositionX:REAL PositionY:REAL PositionZ:REAL ${profilePorts} BufferMode:INT Position:ARRAY[0..5] OF LREAL CoordSystem:INT OrientationMode:INT TransitionVelocity:INT TransitionMode:INT TransitionParameter:ARRAY[0..3] OF LREAL ExternalAxisMode:ENUM:MC_EXTERNAL_AXIS_MODE`, commandPorts],
  MC_GroupStop: ['AxesGroup:AXES_GROUP_REF Execute:BOOL Deceleration:REAL Jerk:REAL BufferMode:INT', commandPorts],
  MC_MoveDirectAbsolute: [`AxesGroup:AXES_GROUP_REF Execute:BOOL Position:ARRAY[0..5] OF LREAL ${profilePorts} CoordSystem:INT BufferMode:INT TransitionVelocity:INT TransitionMode:INT TransitionParameter:ARRAY[0..3] OF LREAL ExternalAxisMode:ENUM:MC_EXTERNAL_AXIS_MODE`, commandPorts],
  MC_GroupReadActualPosition: ['AxesGroup:AXES_GROUP_REF Enable:BOOL CoordSystem:INT Source:INT', `${readPorts} PositionX:REAL PositionY:REAL PositionZ:REAL Position:ARRAY[0..5] OF LREAL`],
  MC_GroupReadPosition: ['AxesGroup:AXES_GROUP_REF Enable:BOOL CoordSystem:INT Source:INT', `${readPorts} PositionX:REAL PositionY:REAL PositionZ:REAL Position:ARRAY[0..5] OF LREAL`],
};

const signatureTokens = (ports: string) => ports.match(/\S+:ARRAY\[[^\]]+\] OF \w+|\S+/g)!;
const newPortDefaults: Record<string, { inputs: Record<string, number | number[]>; outputs: Record<string, number[]> }> = {
  MC_MoveLinearAbsolute: { inputs: { Position: [0, 0, 0, 0, 0, 0], CoordSystem: 1, OrientationMode: 0,
    TransitionVelocity: 0, TransitionMode: 0, TransitionParameter: [0, 0, 0, 0] }, outputs: {} },
  MC_GroupReadActualPosition: { inputs: { CoordSystem: 1, Source: 2 }, outputs: { Position: [0, 0, 0, 0, 0, 0] } },
  MC_MoveDirectAbsolute: { inputs: { Position: [0, 0, 0, 0, 0, 0], CoordSystem: 1,
    TransitionVelocity: 0, TransitionMode: 0, TransitionParameter: [0, 0, 0, 0] }, outputs: {} },
  MC_GroupReadPosition: { inputs: { CoordSystem: 1, Source: 2 }, outputs: { Position: [0, 0, 0, 0, 0, 0] } },
};

/** Unused externals are warnings; every fixture must still deploy a usable program. */
async function deployWithoutErrors(runner: RVPlcRunner, source: string): Promise<void> {
  const diagnostics = await runner.deploy(source);
  expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  expect(runner.lastError).toBeNull();
  expect(runner.state).toBe('stopped');
}

/** Real compiler + QuickJS runner + binding session + motion kernel; no host commands in the ST path. */
async function fixture(type = 'MC_MoveAbsolute', body?: string, extraVars = '', extraExternals = '') {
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
  const attach = <T extends RVComponent>(n: Object3D, component: T) => {
    registry.register(component.constructor === RVPlcProgram ? 'PLCProgram' : component.constructor === RVMotionGroup ? 'MotionGroup' : 'MotionAxis', NodeRegistry.computeNodePath(n), component);
    components.push(component); return component;
  };
  const groupHandle = 'AxesGroup' in FB_SIGNATURES[type.toUpperCase()].inputs;
  const handlePort = groupHandle ? 'AxesGroup' : 'Axis';
  const params = Object.keys(FB_SIGNATURES[type.toUpperCase()].inputs)
    .filter(name => !Object.hasOwn(newPortDefaults[type]?.inputs ?? {}, name) && name !== 'ExternalAxisMode')
    .map(name => `${name} := ${name === handlePort ? 'motion' : expression[name]}`).join(', ');
  const code = `PROGRAM Main
VAR motion : ${groupHandle ? 'AXES_GROUP_REF' : 'AXIS_REF'}; fb : ${type};
en : ${groupHandle ? 'MC_GroupEnable' : 'MC_Power'}; ${extraVars} END_VAR
VAR_EXTERNAL ${extraExternals} power : BOOL; go : BOOL; sample : BOOL; second : BOOL; third : BOOL;
target : REAL; distance : REAL; speed : REAL; accel : REAL; decel : REAL; jerk : REAL;
direction : INT; buffer : INT; END_VAR
en(${handlePort} := motion, ${groupHandle ? 'Execute' : 'Enable'} := power);
${body ?? `fb(${params});`}
END_PROGRAM`;
  const p = node(scene, 'Program'); p.userData.realvirtual.PLCProgram = { Code: code, Active: true };
  const program = attach(p, new RVPlcProgram(p));
  const g = node(scene, 'Motion'); g.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
  };
  const group = attach(g, new RVMotionGroup(g));
  applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, g.userData.realvirtual.MotionGroup);
  Object.assign(group, { Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800 });
  const a = node(g, 'Axis'), signalNode = node(scene, 'Setpoint');
  const axis = attach(a, new RVMotionAxis(a)); axis.Name = 'X';
  axis.Setpoint = NodeRegistry.computeNodePath(signalNode); store.register('Setpoint', axis.Setpoint, 0, 'PLCOutputFloat');
  const initial = { power: true, go: false, sample: true, second: false, third: false,
    target: 10, distance: 5, speed: 0, accel: 0, decel: 0, jerk: 0, direction: 1, buffer: 0 };
  for (const [name, value] of Object.entries(initial)) store.register(name, `Cell/${name}`, value,
    typeof value === 'boolean' ? 'PLCInputBool' : ['direction', 'buffer'].includes(name) ? 'PLCInputInt' : 'PLCInputFloat');
  resolveComponentRefs(group as unknown as Record<string, unknown>, registry);
  program.init(context); axis.init(context); group.init(context); group.onSceneReady(context);
  const runtime = new RVPlcRuntime(store); runtime.setMotionScene(scene, registry);
  cleanup.push(() => { runtime.dispose(); components.reverse().forEach(c => c.dispose?.()); });
  const path = NodeRegistry.computeNodePath(p), runner = runtime.ensure(path, 'Main');
  await deployWithoutErrors(runner, code);
  const kernel = runtime.motionKernel(path, 'motion')!; expect(kernel).not.toBeNull();
  const scan = (count = 1) => { for (let n = 0; n < count; n++) { runner.step(); runtime.stepMotion(DT); expect(runner.lastError).toBeNull(); } };
  const output = (name: string, instance = 'fb') => runner.watch().get(`${instance}.${name}`);
  return { scene, registry, store, runtime, runner, kernel, provider, program, group, axis, p, g, node, attach, context, reapply,
    code, scan, output, set: (values: Partial<typeof initial>) => store.setMany(values as Record<string, number | boolean>) };
}

describe('PLCopen signatures and compiler contracts (R1-4/R1-9/R2-2)', () => {
  it.each(['MC_MoveLinearAbsolute', 'MC_MoveDirectAbsolute'])('%s exposes the additive transition ports and defaults', type => {
    const spec = FB_SIGNATURES[type.toUpperCase()];
    expect(spec.inputs).toMatchObject({ TransitionVelocity: 'INT', TransitionMode: 'INT', TransitionParameter: 'ARRAY[0..3] OF LREAL' });
    const fb = createFbInstance(type, new PlcClock());
    expect(fb.inputs()).toMatchObject({ TransitionVelocity: 0, TransitionMode: 0, TransitionParameter: [0, 0, 0, 0] });
    const completion = ST_MOTION_COMPLETIONS.find(c => c.label === type)!;
    for (const port of ['TransitionVelocity', 'TransitionMode', 'TransitionParameter']) expect(completion.insertText).toContain(`${port} :=`);
  });

  it('has desUnsuitable on no motion block, robot PTP MC_MoveDirectAbsolute included (plan-2384 Phase 4)', () => {
    expect(FB_SIGNATURES.MC_MOVEDIRECTABSOLUTE.motion).toBe(true);
    const unsuitable = Object.entries(FB_SIGNATURES).filter(([, spec]) => spec.motion && spec.desUnsuitable).map(([name]) => name);
    expect(unsuitable).toEqual([]);
  });
  it.each([...types, ...signatureOnlyTypes])('%s has retained defaults and an editor completion with every named port', type => {
    // plan-2384 Phases 1 and 4: every motion block runs in DES, none has desUnsuitable (case above).
    const spec = FB_SIGNATURES[type.toUpperCase()]; expect(spec.motion).toBe(true); expect(spec.desUnsuitable ?? false).toBe(false);
    expect(Object.entries(spec.inputs).map(([name, kind]) => `${name}:${kind}`).sort()).toEqual(signatureTokens(expectedSignatures[type][0]).sort());
    expect(Object.entries(spec.outputs).map(([name, kind]) => `${name}:${kind}`).sort()).toEqual(signatureTokens(expectedSignatures[type][1]).sort());
    const fb = createFbInstance(type, new PlcClock());
    for (const [name, kind] of Object.entries(spec.inputs)) {
      // plan-2397 Phase 3: ExternalAxisMode is part of the signature but not of the instance state until a program binds it.
      if (name === 'ExternalAxisMode') expect(Object.hasOwn(fb.inputs(), name)).toBe(false);
      else if (Object.hasOwn(newPortDefaults[type]?.inputs ?? {}, name)) expect(fb.inputs()[name]).toEqual(newPortDefaults[type].inputs[name]);
      else expect(fb.inputs()[name]).toBe(
        kind === 'BOOL' ? false : kind.endsWith('_REF') ? '' : name === 'Direction' ? 1 : 0);
    }
    for (const [name, kind] of Object.entries(spec.outputs)) {
      if (Object.hasOwn(newPortDefaults[type]?.outputs ?? {}, name)) expect(fb.outputs()[name]).toEqual(newPortDefaults[type].outputs[name]);
      else expect(fb.outputs()[name]).toBe(kind === 'BOOL' ? false : 0);
    }
    const completion = ST_MOTION_COMPLETIONS.find(c => c.label === type)!;
    expect(completion).toBeDefined();
    for (const port of Object.keys(spec.inputs)) expect(completion.insertText).toContain(`${port} :=`);
  });

  it.each([
    ['VAR a : AXIS_REF; fb : MC_MoveAbsolute; END_VAR', 'fb(Axis := a, Execute := TRUE, Position := 2.0);', true],
    ['VAR a : AXES_GROUP_REF; fb : MC_MoveAbsolute; END_VAR', 'fb(Axis := a);', false],
    ['VAR a : AXIS_REF; fb : MC_MoveAbsolute; END_VAR', 'fb();', false],
    ['VAR a : AXIS_REF; b : AXIS_REF; END_VAR', 'a := b;', false],
    ['VAR a : AXIS_REF; b : BOOL; END_VAR', 'b := a = a;', false],
    ['VAR a : AXIS_REF; n : REAL; END_VAR', 'n := a + 1;', false],
    ['VAR a : AXIS_REF; fb : MC_MoveAbsolute; END_VAR', 'fb(Axis := a, Unknown := 1);', false],
    ['VAR a : AXIS_REF; fb : MC_Stop; END_VAR', 'fb(Axis := a, BufferMode := 0);', false],
  ])('opaque handle checking: %s / %s', (decl, body, valid) => {
    const result = compileSt(`PROGRAM Main ${decl} ${body} END_PROGRAM`);
    expect(!!result.program).toBe(valid);
  });
  it.each(types)('rejects nested %s in user FUNCTION_BLOCKs', type => {
    const result = compileSt(`FUNCTION_BLOCK Wrapper VAR child : ${type}; END_VAR END_FUNCTION_BLOCK
PROGRAM Main VAR w : Wrapper; END_VAR w(); END_PROGRAM`);
    expect(result.program).toBeUndefined();
    expect(result.diagnostics.some(d => /only allowed at PROGRAM level/.test(d.message))).toBe(true);
  });
});

describe('all fourteen FBs through real scans and kernel', () => {
  it.each(types)('%s happy-path handshake', async type => {
    const f = await fixture(type); f.scan(2); f.set({ go: true }); f.scan();
    if (type.includes('ReadActualPosition')) {
      expect(f.output('Valid')).toBe(true); expect(f.output('Busy')).toBe(true);
      expect(f.output(type.startsWith('MC_Group') ? 'PositionX' : 'Position')).toBe(0);
      f.set({ sample: false }); f.scan(); expect(f.output('Valid')).toBe(false); expect(f.output('Busy')).toBe(false);
    } else if (type === 'MC_Power') {
      expect(f.output('Status')).toBe(true); expect(f.output('Valid')).toBe(true);
      f.set({ sample: false }); f.scan(2); expect(f.output('Status')).toBe(false); expect(f.output('Valid')).toBe(true);
    } else if (type === 'MC_MoveVelocity') {
      f.scan(20); expect(f.output('InVelocity')).toBe(true); expect(f.output('Busy')).toBe(true); expect(f.output('Active')).toBe(true);
      f.set({ go: false }); f.scan(); expect(f.output('InVelocity')).toBe(true);
    } else {
      expect(f.output('Busy')).toBe(true); f.scan(100);
      expect(f.output('Done')).toBe(true); expect(f.output('Busy')).toBe(false);
      if ('Active' in FB_SIGNATURES[type.toUpperCase()].outputs) expect(f.output('Active')).toBe(type === 'MC_GroupStop');
      f.set({ go: false }); f.scan(); expect(f.output('Done')).toBe(false);
    }
    expect(f.output('Error')).toBe(false); expect(f.output('ErrorID')).toBe(0);
  });

  it('samples Execute edges, retains omitted scalars and exposes a Done pulse after Execute fell', async () => {
    const f = await fixture('MC_MoveAbsolute', 'IF sample THEN fb(Axis := motion, Execute := go, Position := target); ELSE fb(Axis := motion, Execute := go); END_IF;');
    f.scan(2); f.set({ go: true }); f.scan();
    expect(f.output('Busy')).toBe(true); expect(f.output('Active')).toBe(false); // staged until scan commit
    f.scan(); expect(f.output('Active')).toBe(true);
    f.set({ go: false, target: 99, sample: false });
    let doneScans = 0;
    for (let n = 0; n < 90; n++) { f.scan(); if (f.output('Done')) doneScans++; }
    expect(doneScans).toBe(1); expect(f.store.getFloat('Setpoint')).toBe(10);
    f.set({ go: true }); f.scan(90); // retained Position=10, zero-length move
    expect(f.output('Position')).toBe(10); expect(f.output('Done')).toBe(true);
    f.set({ target: 20, sample: true }); f.scan(90); // held TRUE does not retrigger
    expect(f.store.getFloat('Setpoint')).toBe(10);
    f.set({ go: false }); f.scan(); f.set({ go: true }); f.scan(90); expect(f.store.getFloat('Setpoint')).toBe(20);
  });

  it('Enable -> Move -> Read -> Stop shares ONE handle; Aborting wins in scan order (R2-2)', async () => {
    const f = await fixture('MC_MoveLinearAbsolute', `
fb(AxesGroup := motion, Execute := go, PositionX := 100.0);
other(AxesGroup := motion, Execute := second, PositionX := 20.0);
read(AxesGroup := motion, Enable := sample);
stop(AxesGroup := motion, Execute := third);`,
    'other : MC_MoveLinearAbsolute; read : MC_GroupReadActualPosition; stop : MC_GroupStop;');
    f.scan(2); f.set({ go: true, second: true }); f.scan(2);
    expect(f.output('CommandAborted')).toBe(true); expect(f.output('Done')).toBe(false); expect(f.output('Busy')).toBe(false);
    expect(f.output('Active', 'other')).toBe(true); expect(f.output('Valid', 'read')).toBe(true);
    const actual = f.store.getFloat('Setpoint'); f.scan();
    expect(f.output('PositionX', 'read')).toBeCloseTo(actual, 9);
    expect(f.output('PositionY', 'read')).toBe(0); expect(f.output('PositionZ', 'read')).toBe(0);
    f.set({ third: true }); f.scan(3);
    expect(f.output('CommandAborted', 'other')).toBe(true); expect(f.output('Done', 'stop')).toBe(true);
    expect(f.output('Active', 'stop')).toBe(true); expect(f.kernel.state).toBe('GroupStopping');
    f.set({ third: false }); f.scan(); expect(f.kernel.state).toBe('GroupStandby');
  });

  it('buffers without Active, and runs FIFO from the actual activation position', async () => {
    const f = await fixture('MC_MoveAbsolute', `fb(Axis := motion, Execute := go, Position := 20.0);
other(Axis := motion, Execute := second, Distance := 7.0, BufferMode := mcBuffered);`, 'other : MC_MoveRelative;');
    f.scan(2); f.set({ go: true, second: true }); f.scan(2);
    expect(f.output('Busy', 'other')).toBe(true); expect(f.output('Active', 'other')).toBe(false);
    f.scan(150); expect(f.output('Done')).toBe(true); expect(f.output('Done', 'other')).toBe(true);
    expect(f.store.getFloat('Setpoint')).toBe(27);
  });

  it('re-executes a busy instance on a fresh edge without its own CommandAborted feedback', async () => {
    const f = await fixture(); f.scan(2); f.set({ go: true, target: 100 }); f.scan(10);
    f.set({ go: false }); f.scan(); f.set({ go: true, target: 20 }); f.scan(120);
    expect(f.output('Done')).toBe(true); expect(f.output('CommandAborted')).toBe(false);
    expect(f.store.getFloat('Setpoint')).toBe(20);
  });

  it('single-axis moves and reads use the declared Y coordinate rather than assuming X', async () => {
    const f = await fixture('MC_MoveAbsolute', `fb(Axis := motion, Execute := go, Position := target);
read(Axis := motion, Enable := TRUE);`, 'read : MC_ReadActualPosition;');
    f.axis.Name = 'Y'; await deployWithoutErrors(f.runner, f.code);
    f.scan(2); f.set({ go: true }); f.scan(100);
    expect(f.output('Done')).toBe(true); expect(f.output('Position', 'read')).toBe(10);
    expect(f.store.getFloat('Setpoint')).toBe(10);
  });

  it('gives CommandAborted one scan of visibility after Execute has already fallen', async () => {
    const f = await fixture('MC_MoveAbsolute', `fb(Axis := motion, Execute := go, Position := 100.0);
other(Axis := motion, Execute := second, Position := 20.0);`, 'other : MC_MoveAbsolute;');
    f.scan(2); f.set({ go: true }); f.scan(8); f.set({ go: false, second: true }); f.scan();
    f.scan(); expect(f.output('CommandAborted')).toBe(true); expect(f.output('Done')).toBe(false);
    f.scan(); expect(f.output('CommandAborted')).toBe(false);
  });

  it('keeps a healthy active move when a second request is rejected', async () => {
    const f = await fixture('MC_MoveAbsolute', `fb(Axis := motion, Execute := go, Position := 40.0);
other(Axis := motion, Execute := second, Position := target);`, 'other : MC_MoveAbsolute;');
    f.scan(2); f.set({ go: true }); f.scan(8); f.set({ second: true, target: 2e6 }); f.scan(120);
    expect(f.output('ErrorID', 'other')).toBe(MOTION_ERROR.LIMIT);
    expect(f.output('Done')).toBe(true); expect(f.output('CommandAborted')).toBe(false);
    expect(f.store.getFloat('Setpoint')).toBe(40);
  });

  it('supports negative/current velocity directions and does not interpret zero velocity as a stop', async () => {
    const f = await fixture('MC_MoveVelocity'); f.scan(2); f.set({ go: true, direction: 3 }); f.scan(20);
    expect(f.output('InVelocity')).toBe(true); const position = f.store.getFloat('Setpoint'); expect(position).toBeLessThan(0);
    f.set({ go: false }); f.scan(); f.set({ go: true, direction: 4 }); f.scan(20);
    expect(f.store.getFloat('Setpoint')).toBeLessThan(position); expect(f.output('InVelocity')).toBe(true);
  });

  it('runs buffered successors to velocity only after controlled rundown', async () => {
    const f = await fixture('MC_MoveVelocity', `fb(Axis := motion, Execute := go);
other(Axis := motion, Execute := second, Position := 20.0, BufferMode := mcBuffered);`, 'other : MC_MoveAbsolute;');
    f.scan(2); f.set({ go: true }); f.scan(15); expect(f.output('InVelocity')).toBe(true);
    f.set({ second: true }); f.scan(); expect(f.output('Busy', 'other')).toBe(true); expect(f.output('Active', 'other')).toBe(false);
    f.scan(120); expect(f.output('CommandAborted')).toBe(true); expect(f.output('InVelocity')).toBe(false);
    expect(f.output('Done', 'other')).toBe(true); expect(f.store.getFloat('Setpoint')).toBe(20);
  });

  it('Halt can be displaced, whereas Stop rejects new moves until its held Execute falls', async () => {
    const f = await fixture('MC_MoveAbsolute', `fb(Axis := motion, Execute := go, Position := target);
halt(Axis := motion, Execute := second);
stop(Axis := motion, Execute := third);`, 'halt : MC_Halt; stop : MC_Stop;');
    f.scan(2); f.set({ go: true, target: 100 }); f.scan(10);
    f.set({ second: true }); f.scan(); f.set({ go: false }); f.scan(); f.set({ go: true, target: 20 }); f.scan(100);
    expect(f.store.getFloat('Setpoint')).toBe(20); expect(f.output('Done')).toBe(true);
    f.set({ third: true }); f.scan(3); expect(f.output('Done', 'stop')).toBe(true);
    f.set({ go: false }); f.scan(); f.set({ go: true, target: 40 }); f.scan(2);
    expect(f.output('ErrorID')).toBe(MOTION_ERROR.STATE); expect(f.store.getFloat('Setpoint')).toBe(20);
    f.set({ third: false, go: false }); f.scan(); f.set({ go: true }); f.scan(100);
    expect(f.output('Done')).toBe(true); expect(f.store.getFloat('Setpoint')).toBe(40);
  });

  it('reports CommandAborted when a later Aborting move displaces Halt during braking', async () => {
    const f = await fixture('MC_MoveAbsolute', `fb(Axis := motion, Execute := go, Position := 100.0);
halt(Axis := motion, Execute := second);
other(Axis := motion, Execute := third, Position := 20.0);`, 'halt : MC_Halt; other : MC_MoveAbsolute;');
    f.scan(2); f.set({ go: true }); f.scan(10); f.set({ second: true, third: true }); f.scan(2);
    expect(f.output('CommandAborted', 'halt')).toBe(true); expect(f.output('Done', 'halt')).toBe(false);
    f.scan(100); expect(f.output('Done', 'other')).toBe(true);
  });

  it('performs at most one host round trip per MC instance per scan, including loop calls', async () => {
    const f = await fixture('MC_MoveAbsolute', 'FOR i := 1 TO 4 DO fb(Axis := motion, Execute := go, Position := target); END_FOR;', 'i : INT;');
    f.scan(2); const submit = vi.spyOn(f.kernel, 'moveAbsolute');
    const resolve = vi.spyOn(f.runtime, 'motionKernel');
    f.set({ go: true }); f.scan(); expect(submit).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(2); // en + fb, never four fb invocations
    expect(f.provider.opsOf('stepInto')).toHaveLength(1);
  });
});

describe('motion errors, binding, authority and runtime boundary', () => {
  it.each(['MC_MoveAbsolute', 'MC_MoveLinearAbsolute'])('%s requires Power/GroupEnable', async type => {
    const f = await fixture(type); f.set({ power: false, go: true }); f.scan(2);
    expect(f.output('Error')).toBe(true); expect(f.output('ErrorID')).toBe(MOTION_ERROR.DISABLED);
    expect(f.output('Busy')).toBe(false); expect(f.store.getFloat('Setpoint')).toBe(0);
  });
  it.each([
    ['MC_MoveAbsolute', { target: 2e6 }, MOTION_ERROR.LIMIT],
    ['MC_MoveAbsolute', { accel: -1 }, MOTION_ERROR.PARAMETER],
    ['MC_MoveAbsolute', { buffer: 2 }, MOTION_ERROR.BUFFER_MODE],
    ['MC_MoveVelocity', { direction: 2 }, MOTION_ERROR.BUFFER_MODE],
    ['MC_GroupStop', { buffer: 1 }, MOTION_ERROR.BUFFER_MODE],
  ] as const)('%s rejects invalid parameters without moving', async (type, values, code) => {
    const f = await fixture(type); f.scan(2); f.set({ ...values, go: true }); f.scan(2);
    expect(f.output('ErrorID')).toBe(code); expect(f.store.getFloat('Setpoint')).toBe(0);
    f.set({ go: false }); f.scan(); expect(f.output('Error')).toBe(false);
  });
  it.each(['MC_Reset', 'MC_GroupReset'])('%s clears a forced ErrorStop once the cause is gone', async type => {
    const f = await fixture(type); f.scan(2); f.store.forceSignal('Setpoint', 7); f.scan();
    expect(f.kernel.errorId).toBe(MOTION_ERROR.FORCED); f.store.unforce('Setpoint');
    f.set({ go: true }); f.scan(2); expect(f.output('Done')).toBe(true); expect(f.kernel.errorId).toBe(0);
    expect(f.kernel.readPosition().x).toBe(7);
  });
  it('rejects outward continuous velocity at an axis bound rather than staying Busy without moving', async () => {
    const f = await fixture('MC_MoveVelocity'); f.axis.Max = 0;
    await deployWithoutErrors(f.runner, f.code); f.scan(2); f.set({ go: true }); f.scan(2);
    expect(f.output('ErrorID')).toBe(MOTION_ERROR.LIMIT); expect(f.output('Busy')).toBe(false);
    expect(f.store.getFloat('Setpoint')).toBe(0);
  });
  it('reports provider failures and invalid configured feedback', async () => {
    const f = await fixture(); f.scan(2); f.set({ go: true }); f.scan();
    vi.spyOn(f.provider, 'stepInto').mockReturnValue(-100); f.scan(2);
    expect(f.output('ErrorID')).toBe(MOTION_ERROR.PROVIDER); expect(f.kernel.state).toBe('GroupErrorStop');
    const read = await fixture('MC_ReadActualPosition'); read.axis.Feedback = 'Cell/Actual';
    read.store.register('Actual', 'Cell/Actual', NaN, 'PLCInputFloat');
    // Rebuild from the current component configuration, as a COLD deployment does.
    await deployWithoutErrors(read.runner, read.code); read.scan(2);
    expect(read.output('Valid')).toBe(false); expect(read.output('ErrorID')).toBe(MOTION_ERROR.FEEDBACK);
  });
  it('refuses unbound, dangling and multiply-bound handles at deploy and invalidated bindings at runtime', async () => {
    const f = await fixture(); f.group.Variable = 'missing';
    expect((await f.runner.deploy(f.code)).some(d => /unbound/.test(d.message))).toBe(true);
    f.group.Variable = 'motion'; f.g.userData.realvirtual.MotionGroup.Program.address = '#absent';
    expect((await f.runner.deploy(f.code)).some(d => /owning PLCProgram/.test(d.message))).toBe(true);
    f.g.userData.realvirtual.MotionGroup.Program.address = '#program';
    const otherNode = f.node(f.scene, 'Other'), other = f.attach(otherNode, new RVMotionGroup(otherNode));
    otherNode.userData.realvirtual.MotionGroup = { ...f.g.userData.realvirtual.MotionGroup };
    other.Variable = 'motion'; other.init(f.context);
    const session = new MotionBindingSession(); cleanup.push(() => session.dispose());
    const result = session.validate([f.group, other], [{ node: f.p, handles: [{ name: 'motion', kind: 'AXIS' }] }], f.registry);
    expect(result.diagnostics.some(d => /bound twice/.test(d.message))).toBe(true);
    otherNode.removeFromParent(); await deployWithoutErrors(f.runner, f.code); f.scan(2);
    f.group.Variable = 'other'; f.set({ go: true }); f.scan(); expect(f.output('ErrorID')).toBe(MOTION_ERROR.BINDING);
    expect(getProblems().length).toBeGreaterThan(0);
  });
  it('reports ownership conflicts with visible refusal for both programs (O1, 8005)', async () => {
    const f = await fixture();
    const other = f.node(f.scene, 'OtherProgram'); other.userData.realvirtual.PLCProgram = { Code: f.code, Active: true };
    f.attach(other, new RVPlcProgram(other));
    const session = new MotionBindingSession(); cleanup.push(() => session.dispose());
    const result = session.validate([f.group], [f.p, other].map(node => ({ node, handles: [{ name: 'motion', kind: 'AXIS' as const }] })),
      f.registry, [{ group: f.group, program: other, variable: 'motion' }]);
    expect(result.bindings).toEqual([]); expect(result.diagnostics.some(d => /Two programs claim/.test(d.message))).toBe(true);
    expect(getProblems().some(p => p.detail.includes(String(MOTION_ERROR.CONFLICT)) && /Neither may move/.test(p.detail))).toBe(true);
    expect(MOTION_ERROR.CONFLICT).toBe(0x8005);
    expect(f.provider.createCount).toBe(0); expect(f.store.getFloat('Setpoint')).toBe(0);
  });
  it('keeps a late binding pending until the target placement is ready (node-identity 8)', async () => {
    const f = await fixture();
    const resolve = vi.spyOn(f.group, 'resolveProgram').mockReturnValue({ node: null, pending: true });
    const diagnostics = await f.runner.deploy(f.code);
    expect(diagnostics.filter(d => d.severity === 'error').map(d => d.message)).toEqual([
      expect.stringMatching(/pending.*placement/i),
    ]);
    expect(diagnostics.some(d => /unbound|no owning PLCProgram/.test(d.message))).toBe(false);
    expect(f.runner.state).toBe('error');
    expect(f.runtime.motionKernel(NodeRegistry.computeNodePath(f.p), 'motion')).toBeNull();
    resolve.mockRestore(); await deployWithoutErrors(f.runner, f.code);
    f.scan(2); f.set({ go: true }); f.scan(100); expect(f.store.getFloat('Setpoint')).toBe(10);
  });
  it('live binding suppresses every kernel write, reconnect replay syncs without replaying a command (O3)', async () => {
    const f = await fixture(); f.scan(2); f.set({ go: true, target: 100 }); f.scan(10);
    setSignalLiveControlled('Setpoint', true); f.store.set('Setpoint', 75);
    const writer = vi.spyOn(f.group.getSetpointWriter()!, 'setMany'); f.scan(2);
    expect(writer).not.toHaveBeenCalled(); expect(f.output('ErrorID')).toBe(MOTION_ERROR.FORCED);
    f.store.set('Setpoint', 90); f.reapply.reapplyAll(); expect(f.kernel.readPosition().x).toBe(90);
    resetSlotAuthority(); f.scan(); expect(writer).not.toHaveBeenCalled(); expect(f.store.getFloat('Setpoint')).toBe(90);
  });
  it('offers no command or authored field capable of writing motion runtime state (O2)', async () => {
    const f = await fixture(); ensureEditorCommandsRegistered();
    for (const descriptor of commandRegistry.list()) expect(JSON.stringify({ id: descriptor.id, args: descriptor.argsSchema }))
      .not.toMatch(/(?:MotionGroup|MotionAxis).*(?:runtime|command|position|state)/i);
    for (const field of ['state', 'position', 'command']) expect(RVMotionGroup.schema).not.toHaveProperty(field);
    const before = f.kernel.readPosition();
    applySchema(f.group as unknown as Record<string, unknown>, RVMotionGroup.schema, { state: 'GroupMoving', position: 500, command: 'move' });
    expect(f.kernel.readPosition()).toEqual(before); expect(f.provider.createCount).toBe(0);
    expect('move' in f.group).toBe(false); expect('setPosition' in f.group).toBe(false);
  });
  it('refuses direct event-driven scans without the DES motion cycle (D5) before any MC command', async () => {
    const f = await fixture(); await f.runner.run(); f.runner.scanAt(0);
    expect(f.runner.lastError).toContain('D5'); expect(f.provider.createCount).toBe(0);
    // plan-2384: no motion block is statically DES-unsuitable (robot PTP since Phase 4); the missing cycle is the D5 here.
    const findings = f.runtime.desUnsuitable().flatMap(program => program.findings);
    expect(findings.every(finding => finding.rule === 'D5')).toBe(true);
  });
});


it('stores motion members without issuing a command and starts only at the call', async () => {
  const f = await fixture('MC_MoveAbsolute', 'fb.Axis := motion; fb.Execute := TRUE; fb.Position := 100.0; IF go THEN fb(); END_IF;');
  f.scan();
  expect(f.output('Execute')).toBe(true);
  expect(f.output('Busy')).toBe(false);
  f.set({ go: true }); f.scan();
  expect(f.output('Busy')).toBe(true);
  expect(f.output('Position')).toBe(100);
});

it('revalidates a retained motion handle at each parameterless call', async () => {
  const f = await fixture('MC_MoveAbsolute', 'IF RV_FirstScan THEN fb.Axis := motion; END_IF; fb.Execute := go; fb.Position := 10.0; fb();', '', 'RV_FirstScan : BOOL;');
  f.scan(); f.set({ go: true }); f.scan();
  expect(f.output('Busy')).toBe(true);
  f.group.Variable = 'other'; f.scan();
  expect(f.output('ErrorID')).toBe(MOTION_ERROR.BINDING);
});

it('defers motion Axis validation until call after setInput', () => {
  const resolve = vi.fn(() => null);
  const fb = createFbInstance('MC_MOVEABSOLUTE', new PlcClock(), { resolve });
  fb.setInput('Execute', true); fb.setInput('Position', 100); fb.setInput('Axis', 'invalid');
  expect(resolve).not.toHaveBeenCalled();
  expect(fb.outputs().Error).toBe(false);
  expect(fb.call({})).toMatchObject({ Error: true, ErrorID: MOTION_ERROR.BINDING });
  expect(resolve).toHaveBeenCalledWith('invalid');
});
