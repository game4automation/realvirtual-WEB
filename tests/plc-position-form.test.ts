// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { compileSt, FB_SIGNATURES } from '@rv-private/plc/st-compiler';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { MOTION_ERROR } from '@rv-private/plc/rv-motion-kernel';
import { createFbInstance, PlcClock } from '@rv-private/plc/rv-plc-fbs';
import { ST_FB_TYPES, ST_MOTION_COMPLETIONS } from '@rv-private/plugins/plc/st-monarch';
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

/** Real compiler, QuickJS bridge, binding session and kernel, as in plc-motion-fbs. */
async function fixture(body: string, declarations = '', feedback = false, names = ['Y', 'X', 'Z']) {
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
VAR motion : AXES_GROUP_REF; en : MC_GroupEnable;
pose : ARRAY[0..5] OF LREAL; ${declarations} END_VAR
VAR_EXTERNAL go, sample : BOOL; target : REAL; coord, source : INT; END_VAR
en(AxesGroup := motion, Execute := TRUE);
${body} END_PROGRAM`;
  const p = node(scene, 'Program'); p.userData.realvirtual.PLCProgram = { Code: code, Active: true };
  const program = attach(p, 'PLCProgram', new RVPlcProgram(p));
  const g = node(scene, 'Motion'); g.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
  };
  const group = attach(g, 'MotionGroup', new RVMotionGroup(g));
  applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, g.userData.realvirtual.MotionGroup);
  Object.assign(group, { Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800 });
  const axes = names.map(name => {
    const a = node(g, `Axis${name}`);
    const axis = attach(a, 'MotionAxis', new RVMotionAxis(a));
    axis.Name = name;
    axis.Setpoint = NodeRegistry.computeNodePath(node(scene, `Setpoint${name}`));
    store.register(`Setpoint${name}`, axis.Setpoint, 0, 'PLCOutputFloat');
    if (feedback) {
      axis.Feedback = NodeRegistry.computeNodePath(node(scene, `Feedback${name}`));
      store.register(`Feedback${name}`, axis.Feedback, 0, 'PLCInputFloat');
    }
    return axis;
  });
  const initial = { go: false, sample: true, target: 10, coord: 1, source: 2 };
  for (const [name, value] of Object.entries(initial)) store.register(name, `Cell/${name}`, value,
    typeof value === 'boolean' ? 'PLCInputBool' : name === 'target' ? 'PLCInputFloat' : 'PLCInputInt');
  resolveComponentRefs(group as unknown as Record<string, unknown>, registry);
  program.init(context); axes.forEach(axis => axis.init(context)); group.init(context); group.onSceneReady(context);
  const runtime = new RVPlcRuntime(store); runtime.setMotionScene(scene, registry);
  cleanup.push(() => { runtime.dispose(); components.reverse().forEach(c => c.dispose?.()); });
  const path = NodeRegistry.computeNodePath(p), runner = runtime.ensure(path, 'Main');
  const deploy = async () => {
    expect((await runner.deploy(code)).filter(d => d.severity === 'error')).toEqual([]);
    expect(runner.lastError).toBeNull(); runner.setOnlineView(true);
  };
  await deploy();
  const scan = (count = 1) => {
    for (let n = 0; n < count; n++) { runner.step(); runtime.stepMotion(1 / 60); expect(runner.lastError).toBeNull(); }
  };
  const watch = (key: string) => runner.watch().get(key);
  const positions = () => names.map(name => store.getFloat(`Setpoint${name}`));
  const set = (values: Partial<typeof initial>) => store.setMany(values as Record<string, number | boolean>);
  return { runner, runtime, store, provider, scan, watch, positions, set, deploy };
}

const moveDecl = 'fb : MC_MoveLinearAbsolute;';
const poseWrites = 'pose[0] := target; pose[1] := -4.0; pose[2] := 3.0; pose[3] := 91.0; pose[4] := 92.0; pose[5] := 93.0;';

describe('position forms through real PLC scans', () => {
  it.each([0, 1])('array and scalar inputs produce identical XYZ setpoint sequences in coordinate system %i', async coord => {
    const array = await fixture(`${poseWrites} fb(AxesGroup := motion, Execute := go, Position := pose, CoordSystem := coord);`, moveDecl);
    const legacy = await fixture('fb(AxesGroup := motion, Execute := go, PositionX := target, PositionY := -4.0, PositionZ := 3.0, CoordSystem := coord);', moveDecl);
    array.set({ coord }); legacy.set({ coord }); array.scan(2); legacy.scan(2);
    array.set({ go: true }); legacy.set({ go: true });
    const a: number[][] = [], b: number[][] = [];
    for (let i = 0; i < 100; i++) { array.scan(); legacy.scan(); a.push(array.positions()); b.push(legacy.positions()); }
    expect(a).toEqual(b); expect(a[0]).not.toEqual(a[a.length - 1]);
    [-4, 10, 3].forEach((value, i) => expect(a[a.length - 1][i]).toBeCloseTo(value, 9));
    expect(array.watch('fb.Done')).toBe(true); expect(legacy.watch('fb.Done')).toBe(true);
    expect(array.watch('fb.CoordSystem')).toBe(coord);
    expect(array.runner.varMeta!.varTypes['fb.Position[5]']).toBe('LREAL');
    expect(array.runner.varMeta!.varTypes['fb.Position[6]']).toBeUndefined();
  });

  it.each(['array', 'legacy'])('retains omitted %s input through parameterless repeats and a new Execute edge', async form => {
    const input = form === 'array' ? 'Position := pose' : 'PositionX := target';
    const f = await fixture(`pose[0] := target;
      IF sample THEN fb(AxesGroup := motion, Execute := go, ${input});
      ELSE fb.Execute := go; fb(); END_IF;`, moveDecl);
    f.scan(2); f.set({ go: true }); f.scan(2);
    f.set({ sample: false, target: 99, go: false }); f.scan(100);
    expect(f.positions()).toEqual([0, 10, 0]);
    expect(f.watch(form === 'array' ? 'fb.Position[0]' : 'fb.PositionX')).toBe(10);
    f.set({ go: true }); f.scan(3);
    expect(f.watch('fb.Done')).toBe(true); expect(f.positions()).toEqual([0, 10, 0]);
  });

  it('copies Position before later array and FB input mutations, including buffered activation', async () => {
    const f = await fixture(`pose[0] := target;
      fb(AxesGroup := motion, Execute := go, Position := pose);
      pose[0] := 99.0; fb.Position[0] := 77.0;
      queued(AxesGroup := motion, Execute := go, Position := pose, BufferMode := 1);
      pose[0] := 123.0; queued.Position[0] := 88.0;`, `${moveDecl} queued : MC_MoveLinearAbsolute;`);
    f.scan(2); f.set({ go: true }); f.scan(2);
    expect(f.watch('fb.Position[0]')).toBe(77); expect(f.watch('queued.Position[0]')).toBe(88);
    f.scan(180);
    expect(f.watch('fb.Done')).toBe(true); expect(f.watch('queued.Done')).toBe(true);
    expect(f.positions()).toEqual([0, 99, 0]);
    expect(f.watch('fb.Position[0]')).toBe(77); expect(f.watch('queued.Position[0]')).toBe(88);
  });

  it('uses indexed writes before the first call and preserves the static form across COLD deploy', async () => {
    const f = await fixture('fb.Position[2] := 5.0; fb(AxesGroup := motion, Execute := go);', moveDecl);
    for (let i = 0; i < 2; i++) {
      f.scan(2); f.set({ go: true }); f.scan(100);
      expect(f.positions()).toEqual([0, 0, 5]); expect(f.watch('fb.Done')).toBe(true);
      f.set({ go: false }); await f.deploy();
    }
  });

  it('uses declaration initialization and later indexed writes with omitted Position', async () => {
    const f = await fixture('fb.Position[0] := target; fb(AxesGroup := motion, Execute := go);',
      'fb : MC_MoveLinearAbsolute := (Position := pose);');
    expect(f.watch('fb.Position[5]')).toBe(0);
    f.scan(2); f.set({ go: true }); f.scan(100);
    expect(f.watch('fb.Done')).toBe(true); expect(f.positions()).toEqual([0, 10, 0]);
  });

  it.each([-1, 2, 3, 4, 5, 6])('rejects unsupported CoordSystem %i without creating a motion profile', async coord => {
    const f = await fixture(`pose[0] := 20.0;
      fb(AxesGroup := motion, Execute := go, Position := pose, CoordSystem := coord);`, moveDecl);
    f.scan(2); f.set({ coord, go: true }); f.scan(10);
    expect(f.watch('fb.Error')).toBe(true); expect(f.watch('fb.ErrorID')).toBe(MOTION_ERROR.COORD_SYSTEM);
    expect(f.watch('fb.Busy')).toBe(false); expect(f.positions()).toEqual([0, 0, 0]);
    expect(f.provider.createCount).toBe(0);
    f.set({ go: false, coord: 1 }); f.scan(); f.set({ go: true }); f.scan(100);
    expect(f.watch('fb.Error')).toBe(false); expect(f.watch('fb.Done')).toBe(true);
    expect(f.positions()).toEqual([0, 20, 0]);
  });

  it('validates CoordSystem for the scalar form and retains the selected system when omitted', async () => {
    const f = await fixture(`IF sample THEN fb.CoordSystem := coord; END_IF;
      fb(AxesGroup := motion, Execute := go, PositionX := target);`, moveDecl);
    f.set({ coord: 2 }); f.scan(2); f.set({ sample: false, coord: 1, go: true }); f.scan(10);
    expect(f.watch('fb.CoordSystem')).toBe(2); expect(f.watch('fb.ErrorID')).toBe(MOTION_ERROR.COORD_SYSTEM);
    expect(f.positions()).toEqual([0, 0, 0]); expect(f.provider.createCount).toBe(0);
    f.set({ sample: true, go: false }); f.scan(); f.set({ sample: false, go: true }); f.scan(100);
    expect(f.watch('fb.Error')).toBe(false); expect(f.watch('fb.Done')).toBe(true);
    expect(f.positions()).toEqual([0, 10, 0]);
  });

  it('rejects mixed inputs in the compiler before deployment', () => {
    const result = compileSt(`PROGRAM Main VAR motion : AXES_GROUP_REF; pose : ARRAY[0..5] OF LREAL;
      fb : MC_MoveLinearAbsolute; END_VAR fb.Position[0] := 5.0;
      fb(AxesGroup := motion, PositionX := 1.0); END_PROGRAM`);
    expect(result.program).toBeUndefined();
    expect(result.diagnostics.some(d => d.message === 'use either Position or PositionX/Y/Z')).toBe(true);
  });

  it('offers a compilable completion choice for both Move input forms', () => {
    const completion = ST_MOTION_COMPLETIONS.find(c => c.label === 'MC_MoveLinearAbsolute')!;
    for (const form of ['legacy', 'array']) {
      const body = completion.insertText
        .replace(/\$\{\d+\|([^}]+)\|\}/g, (_match, choices: string) =>
          choices.split(/(?<!\\),/)[form === 'array' ? 1 : 0].replace(/\\,/g, ','))
        .replace(/\$\{\d+:([^}]+)\}/g, (_match, value: string) => value)
        .replace(/^motion\(/, 'fb(').replace('AxesGroup := axis', 'AxesGroup := group');
      const result = compileSt(`PROGRAM Main VAR group : AXES_GROUP_REF; pose : ARRAY[0..5] OF LREAL;
        transitionParameter : ARRAY[0..3] OF LREAL; fb : MC_MoveLinearAbsolute; END_VAR ${body} END_PROGRAM`);
      expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      expect(result.program!.fbInstances[0].positionForm).toBe(form === 'array' ? 'array' : undefined);
    }
  });

  it('offers a compilable completion for MC_MoveDirectAbsolute', () => {
    const completion = ST_MOTION_COMPLETIONS.find(c => c.label === 'MC_MoveDirectAbsolute')!;
    const body = completion.insertText.replace(/\$\{\d+:([^}]+)\}/g, (_match, value: string) => value)
      .replace(/^motion\(/, 'fb(').replace('AxesGroup := axis', 'AxesGroup := group');
    const result = compileSt(`PROGRAM Main VAR group : AXES_GROUP_REF; pose : ARRAY[0..5] OF LREAL;
      transitionParameter : ARRAY[0..3] OF LREAL; fb : MC_MoveDirectAbsolute; END_VAR ${body} END_PROGRAM`);
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });

  it('discards a staged array command when a later statement fails in the same scan', async () => {
    const f = await fixture('pose[0] := target; fb(AxesGroup := motion, Execute := go, Position := pose); IF go THEN x := 1.0 / divisor; END_IF;',
      `${moveDecl} x, divisor : LREAL;`);
    f.scan(2); f.set({ go: true }); f.runner.step();
    expect(f.runner.state).toBe('error'); expect(f.runner.lastError).not.toBeNull();
    f.runtime.stepMotion(1 / 60);
    expect(f.positions()).toEqual([0, 0, 0]); expect(f.provider.createCount).toBe(0);
  });
});

describe('group position readers', () => {
  it.each([0, 1])('both names expose both forms, six bounded Watch elements and defaults (CoordSystem %i)', async coord => {
    const f = await fixture(`fb(AxesGroup := motion, Execute := go, PositionX := target, PositionY := -4.0, PositionZ := 3.0);
      old(AxesGroup := motion, Enable := sample, CoordSystem := coord);
      alias(AxesGroup := motion, Enable := sample, CoordSystem := coord);
      x := alias.Position[0]; y := alias.Position[1]; z := alias.Position[2];
      sx := alias.PositionX; sy := alias.PositionY; sz := alias.PositionZ;`,
    `${moveDecl} old : MC_GroupReadActualPosition; alias : MC_GroupReadPosition; x, y, z, sx, sy, sz : LREAL;`);
    f.set({ coord }); f.scan(2); f.set({ go: true }); f.scan(100);
    for (const name of ['old', 'alias']) {
      expect(f.watch(`${name}.Valid`)).toBe(true); expect(f.watch(`${name}.Source`)).toBe(2);
      expect(f.watch(`${name}.Position`)).toBeUndefined();
      expect(f.watch(`${name}.Position[-1]`)).toBeUndefined(); expect(f.watch(`${name}.Position[6]`)).toBeUndefined();
      [10, -4, 3, 0, 0, 0].forEach((value, i) => {
        const actual = f.watch(`${name}.Position[${i}]`);
        if (value === 0) expect(actual).toBe(0);
        else expect(actual).toBeCloseTo(value, 9);
      });
      ['X', 'Y', 'Z'].forEach((c, i) => expect(f.watch(`${name}.Position${c}`)).toBeCloseTo([10, -4, 3][i], 9));
      expect(f.runner.varMeta!.varTypes[`${name}.Source`]).toBe('INT');
      expect(f.runner.varMeta!.varTypes[`${name}.Position[5]`]).toBe('LREAL');
      expect(f.runner.varMeta!.varTypes[`${name}.Position[6]`]).toBeUndefined();
    }
    for (const keys of [['x', 'y', 'z'], ['sx', 'sy', 'sz']]) {
      keys.forEach((k, i) => expect(f.watch(k)).toBeCloseTo([10, -4, 3][i], 9));
    }
    // plan-2384 Phase 2: array ports are part of the runner snapshot (no motion blocker).
    expect(f.runner.snapshotProblems(f.runner.snapshotState())).toEqual([]);
    f.set({ sample: false }); f.scan();
    expect(f.watch('alias.Valid')).toBe(false);
    expect(Array.from({ length: 6 }, (_, i) => f.watch(`alias.Position[${i}]`))).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it.each(['MC_GroupReadActualPosition', 'MC_GroupReadPosition'])('%s selects feedback, commanded and set values', async type => {
    const f = await fixture(`fb(AxesGroup := motion, Execute := go, PositionX := target);
      read(AxesGroup := motion, Enable := TRUE, Source := source);
      defaults(AxesGroup := motion, Enable := TRUE);`, `${moveDecl} read, defaults : ${type};`, true);
    f.scan(2); f.set({ go: true }); f.scan(100);
    f.store.setMany({ FeedbackX: 42, FeedbackY: -4, FeedbackZ: 8 }); f.scan();
    const values = (inst: string) => Array.from({ length: 6 }, (_, i) => f.watch(`${inst}.Position[${i}]`));
    expect(values('read')).toEqual([42, -4, 8, 0, 0, 0]);
    expect(values('defaults')).toEqual(values('read')); expect(f.watch('defaults.CoordSystem')).toBe(1);
    for (const source of [0, 1]) {
      f.set({ source }); f.scan(); expect(values('read')).toEqual([10, 0, 0, 0, 0, 0]);
      expect(f.watch('read.Error')).toBe(false);
    }
    f.set({ source: 2 }); f.scan(); expect(values('read')).toEqual([42, -4, 8, 0, 0, 0]);
    // The setpoint sources must not inspect invalid feedback channels.
    f.store.set('FeedbackX', NaN); f.set({ source: 0 }); f.scan(); expect(f.watch('read.Valid')).toBe(true);
    f.set({ source: 2 }); f.scan(); expect(f.watch('read.ErrorID')).toBe(MOTION_ERROR.FEEDBACK);
  });

  it.each([0, 1, 2])('Source %i falls back to setpoints with no Feedback and zeroes unassigned coordinates', async source => {
    const f = await fixture(`fb(AxesGroup := motion, Execute := go, PositionX := target, PositionY := 5.0, PositionZ := 6.0);
      read(AxesGroup := motion, Enable := TRUE, Source := source);`, `${moveDecl} read : MC_GroupReadPosition;`, false, ['X']);
    f.set({ source }); f.scan(2); f.set({ go: true }); f.scan(100);
    expect(Array.from({ length: 6 }, (_, i) => f.watch(`read.Position[${i}]`))).toEqual([10, 0, 0, 0, 0, 0]);
  });

  it.each(['MC_GroupReadActualPosition', 'MC_GroupReadPosition'])('%s reports COORD_SYSTEM and clears both output forms', async type => {
    const f = await fixture('read(AxesGroup := motion, Enable := TRUE, CoordSystem := coord);', `read : ${type};`);
    f.scan(2);
    for (const coord of [-1, 2, 3, 4, 5, 6]) {
      f.set({ coord }); f.scan();
      expect(f.watch('read.ErrorID')).toBe(MOTION_ERROR.COORD_SYSTEM); expect(f.watch('read.Valid')).toBe(false);
      expect(Array.from({ length: 6 }, (_, i) => f.watch(`read.Position[${i}]`))).toEqual([0, 0, 0, 0, 0, 0]);
      expect(['X', 'Y', 'Z'].map(c => f.watch(`read.Position${c}`))).toEqual([0, 0, 0]);
    }
    expect(f.positions()).toEqual([0, 0, 0]); expect(f.provider.createCount).toBe(0);
  });

  it.each(['MC_GroupReadActualPosition', 'MC_GroupReadPosition'])('%s retains Source across parameterless reads and validates unknown sources', async type => {
    const f = await fixture(`fb(AxesGroup := motion, Execute := go, PositionX := target);
      IF sample THEN read(AxesGroup := motion, Enable := TRUE, Source := source); ELSE read(); END_IF;`,
    `${moveDecl} read : ${type};`, true);
    f.set({ source: 0 }); f.scan(2); f.set({ go: true }); f.scan(100);
    f.store.set('FeedbackX', 42); f.set({ source: 2, sample: false }); f.scan();
    expect(f.watch('read.Source')).toBe(0); expect(f.watch('read.Position[0]')).toBe(10);
    f.set({ sample: true }); f.scan(); expect(f.watch('read.Position[0]')).toBe(42);
    for (const source of [-1, 3]) {
      f.set({ source }); f.scan();
      expect(f.watch('read.ErrorID')).toBe(MOTION_ERROR.PARAMETER); expect(f.watch('read.Valid')).toBe(false);
      expect(f.watch('read.Position[0]')).toBe(0); expect(f.watch('read.PositionX')).toBe(0);
    }
    f.set({ source: 1 }); f.scan();
    expect(f.watch('read.Valid')).toBe(true); expect(f.watch('read.Error')).toBe(false);
    expect(f.watch('read.Position[0]')).toBe(10);
  });

  it('registers the alias with the same signature, retained defaults, completion and array-aware snapshot', () => {
    expect(FB_SIGNATURES.MC_GROUPREADPOSITION).toEqual(FB_SIGNATURES.MC_GROUPREADACTUALPOSITION);
    expect(ST_FB_TYPES).toContain('MC_GROUPREADPOSITION');
    const completion = ST_MOTION_COMPLETIONS.find(c => c.label === 'MC_GroupReadPosition');
    expect(completion).toBeDefined();
    for (const port of ['AxesGroup', 'Enable', 'CoordSystem', 'Source']) expect(completion!.insertText).toContain(`${port} :=`);
    const fb = createFbInstance('MC_GroupReadPosition', new PlcClock());
    expect(fb.inputs()).toEqual({ AxesGroup: '', Enable: false, CoordSystem: 1, Source: 2 });
    expect(fb.outputs()).toEqual({ Valid: false, Busy: false, Error: false, ErrorID: 0,
      PositionX: 0, PositionY: 0, PositionZ: 0, Position: [0, 0, 0, 0, 0, 0] });
    expect(fb.captureState().s.Position).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
