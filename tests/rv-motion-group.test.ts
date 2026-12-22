// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MotionBindingSession, RVMotionAxis, RVMotionGroup, findMotionWriterConflicts, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { compileSt } from '@rv-private/plc/st-compiler';
import { register as registerPlcFeature } from '@rv-private/features/plc.register';
import { applySchema, getTypesWithCapability, getSignalSlotFields, resolveComponentRefs, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { bareStringReferenceRefusal, referenceTargetOf } from '../src/core/hmi/rv-reference-field';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { RVMotionKernel, MOTION_ERROR, type LinearAbsoluteRequest } from '@rv-private/plc/rv-motion-kernel';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';
import { resetSmoothMotionDegradation, smoothMotionRegistry, type SmoothMotionProvider } from '../src/core/engine/rv-smooth-motion-port';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { setSignalLiveControlled, resetSlotAuthority, makeSlotId, registerSlotChannel, claimBound, claimForced } from '../src/core/engine/rv-slot-authority';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { PLUGIN_ORDER } from '../src/core/rv-plugin-order';
import { TickStage } from '../src/core/rv-tick-stages';
import { WasmSmoothMotionProvider } from '@rv-private/smooth-motion/rv-smooth-motion-provider';
import { createTestViewer, type TestSignalStore } from './helpers/test-viewer';
import { getPlcRuntime } from '../src/core/plc-control';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { RVPlcRunnerOptions } from '@rv-private/plc/rv-plc-runner';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  resetProblemsForTests(); resetSlotAuthority(); smoothMotionRegistry.reset(); resetSmoothMotionDegradation(); vi.restoreAllMocks();
});
const code = 'PROGRAM Main VAR motion : AXES_GROUP_REF; END_VAR END_PROGRAM';

function fixture() {
  registerMotionComponents(); registerPlcProgramComponent();
  const scene = new Scene(); scene.name = 'Cell';
  const registry = new NodeRegistry(), store = new SignalStore();
  const components: RVComponent[] = [];
  const reapply = new SignalReapplyRegistry();
  const context = { registry, signalStore: store, scene, root: scene, expectSceneReady: true, reapply } as unknown as ComponentContext;
  const session = new MotionBindingSession();
  cleanup.push(() => { session.dispose(); for (const component of components) component.dispose?.(); });
  function node(parent: Object3D, name: string, id = name, occurrence = '') {
    const n = new Object3D(); n.name = name; parent.add(n); setNodeId(n, id);
    registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n, occurrence);
    return n;
  }
  function attach<T extends RVComponent>(n: Object3D, type: string, component: T) {
    registry.register(type, NodeRegistry.computeNodePath(n), component); components.push(component); return component;
  }
  function cell(parent = scene as Object3D, occurrence = '', rootGroup = false) {
    const programNode = node(parent, 'Program', 'program', occurrence);
    programNode.userData.realvirtual.PLCProgram = { Code: code, Active: true };
    const program = attach(programNode, 'PLCProgram', new RVPlcProgram(programNode));
    const groupNode = rootGroup ? parent : node(parent, 'Motion', 'group', occurrence);
    groupNode.userData.realvirtual.MotionGroup = { Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion' };
    const group = attach(groupNode, 'MotionGroup', new RVMotionGroup(groupNode));
    applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, groupNode.userData.realvirtual.MotionGroup);
    const axisNode = node(groupNode, 'Axis', 'axis', occurrence);
    axisNode.userData.realvirtual.MotionAxis = { Name: 'X' };
    const axis = attach(axisNode, 'MotionAxis', new RVMotionAxis(axisNode)); axis.Name = 'X';
    const signalNode = node(parent, 'Setpoint', 'setpoint', occurrence);
    signalNode.userData.realvirtual.PLCOutputFloat = { Name: `${occurrence || 'root'}.X` };
    const signal = `${occurrence || 'root'}.X`, signalPath = NodeRegistry.computeNodePath(signalNode);
    store.register(signal, signalPath, 0, 'PLCOutputFloat');
    axisNode.userData.realvirtual.MotionAxis.Setpoint = { type: 'ComponentReference', address: '#setpoint', componentType: 'PLCOutputFloat' };
    applySchema(axis as unknown as Record<string, unknown>, RVMotionAxis.schema, axisNode.userData.realvirtual.MotionAxis);
    resolveComponentRefs(axis as unknown as Record<string, unknown>, registry);
    resolveComponentRefs(group as unknown as Record<string, unknown>, registry);
    program.init(context); axis.init(context); group.init(context);
    axis.onSceneReady(context); group.onSceneReady(context);
    return { program, group, axis, signal, signalPath };
  }
  function validate(cells: ReturnType<typeof cell>[], extra: Parameters<MotionBindingSession['validate']>[3] = []) {
    return session.validate(cells.map(c => c.group), cells.map(c => ({ node: c.program.node,
      handles: compileSt(c.program.node.userData.realvirtual.PLCProgram.Code).program?.motionHandles ?? [] })), registry, extra);
  }
  return { scene, registry, store, components, context, node, attach, cell, validate, session, reapply };
}

const DT = 1 / 60;
const limits = { velocity: 40, acceleration: 200, deceleration: 80, jerk: 800 };
const move = (x: number, y = 0, z = 0, bufferMode = 0): LinearAbsoluteRequest => ({ x, y, z, ...limits, bufferMode });

async function motionFixture(provider: SmoothMotionProvider | null = new FakeSmoothMotionProvider(), threeAxes = false,
  source = code, options: RVPlcRunnerOptions = {}) {
  if (provider) smoothMotionRegistry.register(provider); else smoothMotionRegistry.reset();
  const f = fixture(), c = f.cell();
  f.store.register('D', NodeRegistry.computeNodePath(f.node(f.scene, 'D')), 0, 'PLCOutputInt');
  c.program.node.userData.realvirtual.PLCProgram.Code = source;
  Object.assign(c.group, { Velocity: limits.velocity, Acceleration: limits.acceleration,
    Deceleration: limits.deceleration, Jerk: limits.jerk });
  if (threeAxes) for (const name of ['Y', 'Z']) {
    const n = f.node(c.group.node, `Axis${name}`);
    const axis = f.attach(n, 'MotionAxis', new RVMotionAxis(n)); axis.Name = name;
    const signal = f.node(f.scene, `Setpoint${name}`);
    axis.Setpoint = NodeRegistry.computeNodePath(signal);
    f.store.register(name, axis.Setpoint, 0, 'PLCOutputFloat');
    axis.init(f.context); axis.onSceneReady(f.context);
  }
  const runtime = new RVPlcRuntime(f.store, options); cleanup.push(() => runtime.dispose());
  runtime.setMotionScene(f.scene, f.registry);
  const path = NodeRegistry.computeNodePath(c.program.node);
  const runner = runtime.ensure(path, 'Main');
  expect(await runner.deploy(source)).toEqual([]);
  const kernel = runtime.motionKernel(path, 'motion')!; expect(kernel).not.toBeNull(); kernel.enable();
  return { ...f, ...c, runtime, runner, path, kernel };
}

function finish(f: Awaited<ReturnType<typeof motionFixture>>, id: number, samples: number[][] = [], max = 4000): void {
  for (let n = 0; n < max && ['pending', 'active'].includes(f.kernel.command(id)!.status); n++) {
    f.runtime.stepMotion(DT);
    samples.push([f.store.getFloat(f.signal), f.store.getFloat('Y'), f.store.getFloat('Z')]);
  }
  expect(f.kernel.command(id)?.status).toBe('done');
}

/** Backward differences of set-points, including rest samples at both ends. */
function expectSampledLimits(samples: number[][], velocity: number, acceleration: number, jerk?: number): void {
  let previous = samples;
  for (const limit of [velocity, acceleration, jerk]) {
    if (limit === undefined) break;
    const differences = previous.slice(1).map((p, i) => p.map((value, c) => (value - previous[i][c]) / DT));
    expect(Math.max(...differences.map(p => Math.hypot(...p)))).toBeLessThanOrEqual(limit * 1.001 + 1e-6);
    previous = differences;
  }
}

async function recordedCore(ctx: { skip: (note?: string) => void }): Promise<FakeSmoothMotionProvider | null> {
  const provider = new WasmSmoothMotionProvider();
  if (!await provider.load()) { ctx.skip(`Protected motion core unavailable: ${provider.failureDetail}`); return null; }
  return new FakeSmoothMotionProvider(provider);
}

describe('Cartesian motion kernel and core protocol (3b)', () => {
  it('runs continuous velocity through the same core with a nonzero endpoint velocity', async () => {
    const provider = new FakeSmoothMotionProvider(), f = await motionFixture(provider);
    const id = f.kernel.moveVelocity({ ...limits, bufferMode: 0 });
    for (let n = 0; n < 90; n++) f.runtime.stepMotion(DT);
    expect(provider.opsOf('setTarget')[0].args).toEqual([1e6, limits.velocity]);
    expect(f.kernel.command(id)).toMatchObject({ status: 'active', inVelocity: true });
    expect(f.kernel.axisState).toBe('ContinuousMotion');
    expect(f.store.getFloat(f.signal)).toBeCloseTo(60, 8);
    const next = f.kernel.moveAbsolute(100, { ...limits, bufferMode: 0 });
    expect(f.kernel.command(id)?.status).toBe('aborted'); finish(f, next);
    expect(f.kernel.readPosition().x).toBe(100);
  });

  it('reaches and holds velocity with sampled acceleration/jerk bounds', async ctx => {
    const provider = await recordedCore(ctx); if (!provider) return;
    const f = await motionFixture(provider), samples = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const id = f.kernel.moveVelocity({ ...limits, bufferMode: 0 });
    for (let n = 0; n < 180; n++) { f.runtime.stepMotion(DT); samples.push([f.store.getFloat(f.signal), 0, 0]); }
    expect(f.kernel.command(id)).toMatchObject({ status: 'active', inVelocity: true });
    const tail = samples.slice(-20);
    for (let n = 1; n < tail.length; n++) expect((tail[n][0] - tail[n - 1][0]) / DT).toBeCloseTo(limits.velocity, 7);
    const replacement = f.kernel.moveAbsolute(200, { ...limits, bufferMode: 0 });
    expect(f.kernel.command(id)?.status).toBe('aborted'); finish(f, replacement, samples);
    expectSampledLimits(samples, limits.velocity, Math.min(limits.acceleration, limits.deceleration), limits.jerk);
  });

  it('forms relative targets at buffered activation and after the Aborting braking stage', async () => {
    const f = await motionFixture();
    const first = f.kernel.moveAbsolute(20, { ...limits, bufferMode: 0 });
    const relative = f.kernel.moveRelative(7, { ...limits, bufferMode: 1 });
    expect(f.kernel.command(relative)?.status).toBe('pending'); finish(f, first); finish(f, relative);
    expect(f.kernel.readPosition().x).toBe(27);
    f.kernel.moveAbsolute(200, { ...limits, bufferMode: 0 });
    f.runtime.stepMotion(DT);
    const atRequest = f.kernel.readPosition().x;
    const aborting = f.kernel.moveRelative(-3, { ...limits, bufferMode: 0 });
    finish(f, aborting);
    expect(f.kernel.readPosition().x).toBeCloseTo(atRequest - 3, 8);
  });

  it('drains successors already queued behind a buffered velocity or Halt command', async () => {
    const f = await motionFixture();
    const first = f.kernel.moveAbsolute(10, { ...limits, bufferMode: 0 });
    const velocity = f.kernel.moveVelocity({ ...limits, bufferMode: 1 });
    const last = f.kernel.moveAbsolute(20, { ...limits, bufferMode: 1 });
    finish(f, first); finish(f, last); expect(f.kernel.command(velocity)?.status).toBe('aborted');
    const next = f.kernel.moveAbsolute(30, { ...limits, bufferMode: 0 });
    const halt = f.kernel.halt(0, 0, 1);
    const after = f.kernel.moveAbsolute(40, { ...limits, bufferMode: 1 });
    finish(f, next); finish(f, after); expect(f.kernel.command(halt)?.status).toBe('done');
    expect(f.kernel.readPosition().x).toBe(40);
  });

  it('uses the actual stopped position for a relative replacement, with bounded braking', async ctx => {
    const provider = await recordedCore(ctx); if (!provider) return;
    const f = await motionFixture(provider), samples = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    f.kernel.moveAbsolute(200, { ...limits, bufferMode: 0 });
    for (let n = 0; n < 15; n++) { f.runtime.stepMotion(DT); samples.push([f.store.getFloat(f.signal), 0, 0]); }
    const requestedAt = f.kernel.readPosition().x;
    const id = f.kernel.moveRelative(10, { ...limits, bufferMode: 0 });
    for (let n = 0; n < 1000 && provider.opsOf('setTarget').length < 3; n++) {
      f.runtime.stepMotion(DT); samples.push([f.store.getFloat(f.signal), 0, 0]);
    }
    expect(provider.opsOf('setTarget')).toHaveLength(3);
    const activatedAt = f.kernel.readPosition().x; expect(activatedAt).toBeGreaterThan(requestedAt);
    // The protected core finishes within its endpoint tolerance (millimetres).
    finish(f, id, samples); expect(Math.abs(f.kernel.readPosition().x - (activatedAt + 10))).toBeLessThan(1e-5);
    expectSampledLimits(samples, 40, 80, 800);
  });

  it('Halt brakes to standstill and can be aborted; Stop keeps its interlock', async ctx => {
    const provider = await recordedCore(ctx); if (!provider) return;
    const f = await motionFixture(provider);
    const samples = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    f.kernel.moveVelocity({ ...limits, bufferMode: 0 });
    for (let n = 0; n < 60; n++) { f.runtime.stepMotion(DT); samples.push([f.store.getFloat(f.signal), 0, 0]); }
    const halt = f.kernel.halt();
    expect(f.kernel.axisState).toBe('DiscreteMotion'); finish(f, halt, samples);
    expectSampledLimits(samples, 40, 80, 800);
    expect(f.kernel.axisState).toBe('Standby');
    f.kernel.moveVelocity({ ...limits, bufferMode: 0 });
    for (let n = 0; n < 30; n++) f.runtime.stepMotion(DT);
    const interrupted = f.kernel.halt(); f.runtime.stepMotion(DT);
    const next = f.kernel.moveAbsolute(100, { ...limits, bufferMode: 0 });
    expect(f.kernel.command(interrupted)?.status).toBe('aborted'); finish(f, next);
    f.kernel.moveVelocity({ ...limits, bufferMode: 0 });
    for (let n = 0; n < 30; n++) f.runtime.stepMotion(DT);
    const stop = f.kernel.stop();
    f.kernel.releaseStop(stop); // Execute falls before rest; still interlocked now
    expect(f.kernel.command(f.kernel.moveAbsolute(0, { ...limits, bufferMode: 0 }))?.errorId).toBe(MOTION_ERROR.STATE);
    finish(f, stop); f.kernel.releaseStop(stop);
    expect(f.kernel.axisState).toBe('Standby');
  });
  it('uses one scalar profile for a 3-D line and reaches its exact endpoint', async () => {
    const provider = new FakeSmoothMotionProvider(), f = await motionFixture(provider, true);
    const id = f.kernel.moveLinearAbsolute(move(3, 4, 12));
    const samples: number[][] = []; finish(f, id, samples);
    expect(provider.opsOf('setTarget')[0].args).toEqual([13, 0]);
    expect(provider.opsOf('configure')[0].args).toEqual([40, 80, 800]);
    for (const [x, y, z] of samples) { expect(y).toBeCloseTo(x * 4 / 3, 9); expect(z).toBeCloseTo(x * 4, 9); }
    expect(f.kernel.readPosition()).toEqual({ x: 3, y: 4, z: 12, errorId: 0 });
    expect(provider.opsOf('stepInto')).toHaveLength(samples.length);
    expect(f.store.getWriterInventory().filter(w => w.signal === f.signal).map(w => w.writerId))
      .toEqual(['component:MotionGroup:#group']);
  });

  it('applies Offset/Sign once, rejects logical bounds without clamping, and reads feedback inversely', async () => {
    const f = fixture(), c = f.cell(); c.axis.Offset = 10; c.axis.Sign = -1; c.axis.Min = -5; c.axis.Max = 5;
    f.store.set(c.signal, 10);
    smoothMotionRegistry.register(new FakeSmoothMotionProvider());
    const kernel = c.group.createMotionTask(() => {})!; cleanup.push(() => kernel.dispose()); kernel.enable();
    const bad = kernel.moveLinearAbsolute(move(6)); expect(kernel.command(bad)?.errorId).toBe(MOTION_ERROR.LIMIT);
    expect(f.store.getFloat(c.signal)).toBe(10); expect(kernel.state).toBe('GroupStandby');
    const id = kernel.moveLinearAbsolute(move(3));
    for (let n = 0; n < 100 && kernel.command(id)?.status !== 'done'; n++) kernel.step(DT);
    expect(f.store.getFloat(c.signal)).toBeCloseTo(7, 9); expect(kernel.readPosition().x).toBeCloseTo(3, 9);
    const actual = f.node(f.scene, 'Actual'); const feedback = NodeRegistry.computeNodePath(actual);
    f.store.register('Actual', feedback, 8, 'PLCInputFloat'); c.axis.Feedback = feedback;
    const read = c.group.createMotionTask(() => {})!; cleanup.push(() => read.dispose());
    expect(read.readPosition()).toEqual({ x: 2, y: 0, z: 0, errorId: 0 });
    f.store.set('Actual', NaN); expect(read.readPosition().errorId).toBe(MOTION_ERROR.FEEDBACK);
  });

  it('uses trapezoid fallback with bounded speed/acceleration and exactly one shared warning per model', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = await motionFixture(null), id = f.kernel.moveLinearAbsolute(move(120));
    const samples: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; finish(f, id, samples);
    for (let n = 0; n < 3; n++) samples.push([120, 0, 0]);
    expectSampledLimits(samples, 40, 80);
    finish(f, f.kernel.moveLinearAbsolute(move(0)));
    // A second task shares the same global degradation latch as Drive.
    const second = f.group.createMotionTask(() => {})!; cleanup.push(() => second.dispose()); second.enable();
    const again = second.moveLinearAbsolute(move(1)); for (let n = 0; n < 120; n++) second.step(DT);
    expect(second.command(again)?.status).toBe('done');
    expect(warn.mock.calls.filter(c => String(c[0]).includes('[smooth-motion]'))).toHaveLength(1);
    expect(f.kernel.errorId).toBe(0);
    resetSmoothMotionDegradation(); finish(f, f.kernel.moveLinearAbsolute(move(1)));
    expect(warn.mock.calls.filter(c => String(c[0]).includes('[smooth-motion]'))).toHaveLength(2);
  });

  it('buffers FIFO until standstill and later Aborting calls abort active and queued commands in scan order', async () => {
    const f = await motionFixture();
    const a = f.kernel.moveLinearAbsolute(move(4)), b = f.kernel.moveLinearAbsolute(move(8, 0, 0, 1));
    expect(f.kernel.command(b)?.status).toBe('pending'); finish(f, a);
    expect(f.kernel.command(b)?.status).toBe('active'); finish(f, b);
    expect(f.store.getFloat(f.signal)).toBeCloseTo(8, 9);
    f.kernel.beginScan();
    const first = f.kernel.moveLinearAbsolute(move(100));
    const queued = f.kernel.moveLinearAbsolute(move(200, 0, 0, 1));
    const last = f.kernel.moveLinearAbsolute(move(-10));
    expect(f.kernel.command(first)?.status).toBe('pending');
    f.kernel.commitScan();
    expect(f.kernel.command(first)?.status).toBe('aborted'); expect(f.kernel.command(queued)?.status).toBe('aborted');
    finish(f, last); expect(f.store.getFloat(f.signal)).toBeCloseTo(-10, 9);
  });

  it('holds the Stop interlock until release, including Execute falling before standstill', async () => {
    const f = await motionFixture(null); f.kernel.moveLinearAbsolute(move(100));
    for (let i = 0; i < 20; i++) f.runtime.stepMotion(DT);
    const stop = f.kernel.stop(80, 800);
    expect(f.kernel.command(f.kernel.moveLinearAbsolute(move(-1)))?.errorId).toBe(MOTION_ERROR.STATE);
    finish(f, stop); expect(f.kernel.state).toBe('GroupStopping');
    f.kernel.releaseStop(stop); expect(f.kernel.state).toBe('GroupStandby');
    f.kernel.moveLinearAbsolute(move(100)); for (let i = 0; i < 20; i++) f.runtime.stepMotion(DT);
    const early = f.kernel.stop(); f.kernel.releaseStop(early); finish(f, early);
    expect(f.kernel.state).toBe('GroupStandby');
  });

  it('rejects bad parameters/buffer modes without disturbing a healthy active command; disable holds immediately', async () => {
    const f = await motionFixture(), active = f.kernel.moveLinearAbsolute(move(100));
    const invalid: [LinearAbsoluteRequest, number][] = [
      [{ ...move(1), velocity: -1 }, MOTION_ERROR.PARAMETER], [{ ...move(NaN) }, MOTION_ERROR.PARAMETER],
      [move(1, 0, 0, 2), MOTION_ERROR.BUFFER_MODE], [move(2e6), MOTION_ERROR.LIMIT],
    ];
    for (const [request, error] of invalid) expect(f.kernel.command(f.kernel.moveLinearAbsolute(request))?.errorId).toBe(error);
    expect(f.kernel.command(active)?.status).toBe('active');
    f.runtime.stepMotion(DT); const held = f.store.getFloat(f.signal); f.kernel.disable();
    for (let n = 0; n < 20; n++) f.runtime.stepMotion(DT);
    expect(f.store.getFloat(f.signal)).toBe(held); expect(f.kernel.command(active)?.status).toBe('aborted');
    expect(f.kernel.command(f.kernel.moveLinearAbsolute(move(0)))?.errorId).toBe(MOTION_ERROR.DISABLED);
  });

  it('frees provider handles and replay registrations on dispose/model clear, idempotently', async () => {
    const provider = new FakeSmoothMotionProvider(), f = await motionFixture(provider);
    f.kernel.moveLinearAbsolute(move(100)); expect(provider.liveContexts).toBe(1); expect(f.reapply.size).toBe(1);
    f.runtime.clear(); f.runtime.clear(); expect(provider.liveContexts).toBe(0); expect(f.reapply.size).toBe(0);
    expect(provider.destroyCount).toBe(1);
  });

  it('discards uncommitted requests after a real guest scan error and continues braking the old task', async () => {
    let kernel: RVMotionKernel | null = null, pending = 0;
    const source = `PROGRAM Main VAR motion : AXES_GROUP_REF; END_VAR
      VAR_EXTERNAL D : INT; Q : INT; END_VAR Q := 10 / D; END_PROGRAM`;
    const f = await motionFixture(null, false, source, { motionLifecycle: event => {
      if (event === 'scan-begin') pending = kernel!.moveLinearAbsolute(move(-100));
    } });
    kernel = f.kernel; const old = kernel.moveLinearAbsolute(move(100));
    for (let n = 0; n < 15; n++) f.runtime.stepMotion(DT);
    const before = f.store.getFloat(f.signal); await f.runner.run(); f.runtime.tick(DT);
    expect(f.runner.state).toBe('error'); expect(kernel.command(pending)?.status).toBe('aborted');
    expect(kernel.command(old)?.status).toBe('error');
    for (let n = 0; n < 100; n++) f.runtime.stepMotion(DT);
    expect(f.store.getFloat(f.signal)).toBeGreaterThan(before); expect(kernel.state).toBe('GroupErrorStop');
  });

  it('never clamps an out-of-range braking path, and reports provider failures without changing backend', async () => {
    const f = await motionFixture(null); f.axis.Max = 5;
    // Rebuild the task against the tighter authored limit for this boundary test.
    const bounded = f.group.createMotionTask(() => {})!; cleanup.push(() => bounded.dispose()); bounded.enable();
    const old = bounded.moveLinearAbsolute(move(5)); for (let n = 0; n < 9; n++) bounded.step(DT);
    const next = bounded.moveLinearAbsolute({ ...move(0), deceleration: 10 });
    expect(bounded.command(old)?.status).toBe('aborted');
    for (let n = 0; n < 500; n++) { bounded.step(DT); expect(f.store.getFloat(f.signal)).toBeLessThanOrEqual(5); }
    expect(bounded.command(next)?.errorId).toBe(MOTION_ERROR.LIMIT); expect(bounded.state).toBe('GroupErrorStop');
    const provider = new FakeSmoothMotionProvider(), real = await motionFixture(provider);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const active = real.kernel.moveLinearAbsolute(move(100)); real.runtime.stepMotion(DT);
    vi.spyOn(provider, 'stepInto').mockReturnValueOnce(-100); real.runtime.stepMotion(DT);
    expect(real.kernel.errorId).toBe(MOTION_ERROR.PROVIDER); expect(real.kernel.command(active)?.errorId).toBe(MOTION_ERROR.PROVIDER);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('sampled protected-core limits through the recording fake', () => {
  it('holds velocity/acceleration/jerk for A != D and a 3-D straight line', async ctx => {
    const provider = await recordedCore(ctx); if (!provider) return;
    const f = await motionFixture(provider, true);
    const samples = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const id = f.kernel.moveLinearAbsolute(move(30, 40, 120)); finish(f, id, samples);
    samples.push([30, 40, 120], [30, 40, 120], [30, 40, 120]);
    expectSampledLimits(samples, 40, Math.min(200, 80), 800);
    expect(Math.hypot(f.kernel.readPosition().x - 30, f.kernel.readPosition().y - 40, f.kernel.readPosition().z - 120)).toBeLessThan(1e-5);
    expect(provider.opsOf('configure')[0].args).toEqual([40, 80, 800]);
  });

  for (const [label, target] of [['abort during acceleration', [100, 0, 0]], ['direction change', [0, 80, 0]],
    ['reversal', [-80, 0, 0]]] as const) it(`brakes before ${label}, with bounded finite differences`, async ctx => {
    const provider = await recordedCore(ctx); if (!provider) return;
    const f = await motionFixture(provider, true), samples = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const old = f.kernel.moveLinearAbsolute(move(200));
    for (let i = 0; i < 9; i++) { f.runtime.stepMotion(DT); samples.push([f.store.getFloat(f.signal), 0, 0]); }
    const next = f.kernel.moveLinearAbsolute(move(target[0], target[1], target[2]));
    expect(f.kernel.command(old)?.status).toBe('aborted'); expect(f.kernel.state).toBe('GroupStopping');
    const planCount = provider.opsOf('setState').length;
    let sawRest = false;
    for (let i = 0; i < 4000 && f.kernel.command(next)?.status !== 'done'; i++) {
      const wasStopping = f.kernel.state === 'GroupStopping';
      f.runtime.stepMotion(DT); samples.push([f.store.getFloat(f.signal), f.store.getFloat('Y'), f.store.getFloat('Z')]);
      if (wasStopping && f.kernel.state === 'GroupMoving') {
        sawRest = true;
        const seed = provider.opsOf('setState').at(-1)!; expect(seed.args).toEqual([0, 0, 0]);
        expect(provider.opsOf('setState').length).toBe(planCount + 1);
      }
    }
    expect(sawRest).toBe(true); expect(f.kernel.command(next)?.status).toBe('done');
    samples.push([...target], [...target], [...target]); expectSampledLimits(samples, 40, 80, 800);
  });

  for (const cause of ['stop', 'error', 'cold', 'removed'] as const) it(`continues a bounded stop after ${cause}`, async ctx => {
    const provider = await recordedCore(ctx); if (!provider) return;
    const f = await motionFixture(provider), samples = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    f.kernel.moveLinearAbsolute(move(200));
    for (let n = 0; n < 9; n++) { f.runtime.stepMotion(DT); samples.push([f.store.getFloat(f.signal), 0, 0]); }
    const before = f.store.getFloat(f.signal);
    if (cause === 'stop') f.runner.stop();
    if (cause === 'error') f.runner.failDes('scan failed');
    if (cause === 'cold') expect(await f.runner.deploy(code)).toEqual([]);
    if (cause === 'removed') { f.group.node.removeFromParent(); f.group.dispose(); }
    expect(f.kernel.state).toMatch(/GroupStopping|GroupErrorStop/);
    for (let n = 0; n < 200; n++) { f.runtime.stepMotion(DT); samples.push([f.store.getFloat(f.signal), 0, 0]); }
    const held = f.store.getFloat(f.signal); expect(held).toBeGreaterThan(before);
    for (let n = 0; n < 10; n++) f.runtime.stepMotion(DT);
    expect(f.store.getFloat(f.signal)).toBe(held); expectSampledLimits(samples, 40, 80, 800);
    if (cause === 'removed') expect(provider.liveContexts).toBe(0);
    if (cause === 'error') expect(f.kernel.state).toBe('GroupErrorStop');
  });
});

describe('motion authority, deployment and plugin stage', () => {
  it('suspends a forced set-point until reset and does not brake against force', async () => {
    const f = await motionFixture(); const id = f.kernel.moveLinearAbsolute(move(100)); f.runtime.stepMotion(DT);
    f.store.forceSignal(f.signal, 50); f.runtime.stepMotion(DT);
    expect(f.kernel.state).toBe('GroupErrorStop'); expect(f.kernel.errorId).toBe(MOTION_ERROR.FORCED);
    expect(f.kernel.command(id)?.status).toBe('error'); expect(f.store.getFloat(f.signal)).toBe(50);
    f.store.unforce(f.signal); for (let i = 0; i < 10; i++) f.runtime.stepMotion(DT);
    expect(f.store.getFloat(f.signal)).toBe(50); expect(f.kernel.errorId).toBe(MOTION_ERROR.FORCED);
    expect(f.kernel.command(f.kernel.reset())?.status).toBe('done'); expect(f.kernel.readPosition().x).toBe(50);
    // Force and release while paused still latch the fault without a tick.
    f.store.forceSignal(f.signal, 60); f.store.unforce(f.signal);
    expect(f.kernel.errorId).toBe(MOTION_ERROR.FORCED);
  });

  it('recognises slot force and live channel binding, writes nothing, and synchronises after reconnect replay', async () => {
    const f = await motionFixture(); f.kernel.moveLinearAbsolute(move(100)); f.runtime.stepMotion(DT);
    const slot = makeSlotId('cell', 'Axis', 'Drive_FollowPosition', 'Position');
    registerSlotChannel(slot, f.signal as Parameters<typeof registerSlotChannel>[1]); claimBound(slot);
    setSignalLiveControlled(f.signal, true); f.store.set(f.signal, 75);
    const writes = vi.spyOn(f.store, 'setMany'); writes.mockClear();
    f.runtime.stepMotion(DT); f.reapply.reapplyAll();
    expect(writes).not.toHaveBeenCalled(); expect(f.store.getFloat(f.signal)).toBe(75);
    // The binding manager publishes synced values BEFORE rule-7 replay.
    f.store.set(f.signal, 90); f.reapply.reapplyAll(); expect(f.kernel.readPosition().x).toBe(90);
    resetSlotAuthority(); f.runtime.stepMotion(DT); expect(writes).not.toHaveBeenCalled();
    f.kernel.reset(); expect(f.kernel.readPosition().x).toBe(90);
    claimForced(slot); registerSlotChannel(slot, f.signal as Parameters<typeof registerSlotChannel>[1]);
    f.runtime.stepMotion(DT); expect(f.kernel.errorId).toBe(MOTION_ERROR.FORCED);
  });

  it('blocks program/group and group/group collisions at real deploy before sandbox creation', async () => {
    const f = await motionFixture();
    const conflicting = `PROGRAM Main VAR motion : AXES_GROUP_REF; END_VAR
      VAR_EXTERNAL output : REAL; (* @signal: root.X *) END_VAR output := 1.0; END_PROGRAM`;
    expect((await f.runner.deploy(conflicting)).some(d => /writer conflict|both write/.test(d.message))).toBe(true);
    expect(f.runner.state).toBe('error'); expect(getProblems().some(p => /32773/.test(p.detail))).toBe(true);
    const secondNode = f.node(f.scene, 'SecondGroup');
    secondNode.userData.realvirtual.MotionGroup = { Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'other' };
    const second = f.attach(secondNode, 'MotionGroup', new RVMotionGroup(secondNode)); second.Variable = 'other';
    const n = f.node(secondNode, 'SecondAxis'); const axis = f.attach(n, 'MotionAxis', new RVMotionAxis(n));
    axis.Name = 'X'; axis.Setpoint = f.signalPath; axis.init(f.context); second.init(f.context);
    const source = code.replace('END_VAR', 'other : AXES_GROUP_REF; END_VAR');
    expect((await f.runner.deploy(source)).some(d => /writer conflict/.test(d.message))).toBe(true);
    expect(f.runner.state).toBe('error');
  });

  it('executes two placements of the same file independently through separate occurrence tasks', async () => {
    const f = fixture();
    const left = f.node(f.scene, 'Left', 'left'), right = f.node(f.scene, 'Right', 'right');
    left.userData._layoutId = 'left'; right.userData._layoutId = 'right';
    const a = f.cell(left, 'left'), b = f.cell(right, 'right');
    f.registry.registerDocument(f.scene); f.registry.registerOccurrence(left, 'left'); f.registry.registerOccurrence(right, 'right');
    const runtime = new RVPlcRuntime(f.store); cleanup.push(() => runtime.dispose()); runtime.setMotionScene(f.scene, f.registry);
    smoothMotionRegistry.register(new FakeSmoothMotionProvider());
    const ap = NodeRegistry.computeNodePath(a.program.node), bp = NodeRegistry.computeNodePath(b.program.node);
    expect(await runtime.ensure(ap, 'A').deploy(code)).toEqual([]); expect(await runtime.ensure(bp, 'B').deploy(code)).toEqual([]);
    const ak = runtime.motionKernel(ap, 'motion')!, bk = runtime.motionKernel(bp, 'motion')!;
    expect(ak).not.toBe(bk); ak.enable(); bk.enable(); ak.moveLinearAbsolute(move(10)); bk.moveLinearAbsolute(move(-20));
    for (let n = 0; n < 120; n++) runtime.stepMotion(DT);
    expect(f.store.getFloat(a.signal)).toBeCloseTo(10, 9); expect(f.store.getFloat(b.signal)).toBeCloseTo(-20, 9);
    expect(f.store.getWriterInventory().map(w => w.writerId)).toEqual(['component:MotionGroup:left#group', 'component:MotionGroup:right#group']);
  });

  async function pluginFixture() {
    const f = fixture(), c = f.cell(), viewer = createTestViewer();
    viewer._setSignalStore(f.store as unknown as TestSignalStore);
    // The PLC plugin defers the derived-group verdict until the scene is ready (Private 1ea90002);
    // this fixture's scene is complete from the start.
    Object.assign(viewer, { scene: f.scene, registry: f.registry, signalReapply: f.reapply, connectionState: 'Disconnected',
      whenSceneReady: () => Promise.resolve() });
    const provider = new FakeSmoothMotionProvider(); smoothMotionRegistry.register(provider);
    const plugin = new PlcPlugin(); plugin.init(viewer as unknown as RVViewer); cleanup.push(() => plugin.dispose());
    plugin.onModelLoaded({} as LoadResult, viewer as unknown as RVViewer); await plugin.whenProgramsReady();
    const runtime = getPlcRuntime() as RVPlcRuntime;
    const path = NodeRegistry.computeNodePath(c.program.node), runner = runtime.program(path)!;
    const kernel = runtime.motionKernel(path, 'motion')!; expect(kernel).not.toBeNull(); kernel.enable();
    return { ...f, ...c, viewer, plugin, runtime, runner, kernel, provider };
  }

  it('registers motion once AFTER the scan and BEFORE SIM Drive_FollowPosition consumers', async () => {
    const f = await pluginFixture(), order: string[] = [];
    const scan = vi.spyOn(f.runner, 'tick'); scan.mockImplementation(() => { order.push('scan'); f.kernel.moveLinearAbsolute(move(10)); });
    const step = vi.spyOn(f.kernel, 'step'); step.mockImplementation(dt => { order.push('motion'); RVMotionKernel.prototype.step.call(f.kernel, dt); });
    f.viewer.simLoop.onTick(TickStage.SIM, () => { order.push('drive'); expect(f.store.getFloat(f.signal)).toBeGreaterThan(0); });
    f.viewer._tickOnce(DT); expect(order).toEqual(['scan', 'motion', 'drive']); expect(step).toHaveBeenCalledTimes(1);
    expect(PLUGIN_ORDER.PLC_MOTION).toBeGreaterThan(PLUGIN_ORDER.PLC_RUNTIME);
    f.runner.stop(); scan.mockRestore(); f.viewer._tickOnce(DT); expect(step).toHaveBeenCalledTimes(2);
    f.plugin.dispose(); f.viewer._tickOnce(DT); expect(step).toHaveBeenCalledTimes(2);
  });

  for (const paused of [false, true]) it(`hard-resets synchronously in the viewer reset pass (paused=${paused})`, async () => {
    const f = await pluginFixture(); f.kernel.moveLinearAbsolute(move(100)); f.viewer._tickOnce(DT);
    expect(f.store.getFloat(f.signal)).toBeGreaterThan(0); expect(f.provider.liveContexts).toBe(1);
    const drive = { position: 123, reset() {
      // The plugin must clear profiles in the event pass BEFORE Drive.reset.
      expect(f.kernel.state).toBe('GroupDisabled'); expect(f.provider.liveContexts).toBe(0);
      this.position = 0;
    } };
    f.viewer.drives.push(drive);
    if (paused) f.viewer.setSimulationPaused('test', true);
    f.viewer.resetSimulation();
    expect(f.store.getFloat(f.signal)).toBe(0); expect(f.kernel.readPosition().x).toBe(0);
    f.runtime.stepMotion(DT); drive.position = f.store.getFloat(f.signal); expect(drive.position).toBe(0);
    await f.plugin.whenResetSettled(); expect(f.kernel.state).toBe('GroupDisabled');
  });
});

describe('MotionGroup / MotionAxis authored configuration', () => {
  it('declares standard editors, positive motion limits, physical units and typed signal slots', () => {
    registerMotionComponents();
    expect(getTypesWithCapability('authorable')).toEqual(expect.arrayContaining(['MotionGroup', 'MotionAxis']));
    expect(referenceTargetOf('MotionGroup', 'Program')).toEqual({ kind: 'component', componentType: 'PLCProgram' });
    expect(bareStringReferenceRefusal('MotionGroup', 'Program', 'Cell/Program')).toMatch(/bare string/);
    expect(RVMotionGroup.schema.Kind).toMatchObject({ type: 'enum', default: 'Cartesian' });
    expect(RVMotionGroup.schema.Velocity).toMatchObject({ type: 'number', unit: 'mm/s', default: 500 });
    for (const name of ['Velocity', 'Acceleration', 'Deceleration', 'Jerk']) expect(RVMotionGroup.schema[name].min).toBeGreaterThan(0);
    expect(RVMotionGroup.schema.Acceleration.unit).toBe('mm/s2'); expect(RVMotionGroup.schema.Jerk.unit).toBe('mm/s3');
    expect(getSignalSlotFields('MotionAxis').map(s => [s.field, s.signal])).toEqual([
      ['Setpoint', 'PLCOutputFloat'], ['Feedback', 'PLCInputFloat'], ['Velocity', 'PLCInputFloat'],
    ]);
    expect(RVMotionAxis.schema.Min).toMatchObject({ unit: 'mm', default: -1e6 });
    expect(RVMotionAxis.schema.Max.default).toBe(1e6);
    expect(RVMotionAxis.schema.Sign).toMatchObject({ type: 'enum', default: 1, enumMap: { '1': 1, '-1': -1 } });
    // Axes is the authored structured list (plan-2669); the other fields use standard scalar/reference editors.
    expect(Object.entries(RVMotionGroup.schema).filter(([, d]) => d.type === 'json' || d.type === 'componentRefArray')
      .map(([name]) => name)).toEqual(['Axes']);
    for (const name of ['JointVelocity', 'JointAcceleration', 'JointJerk']) expect(RVMotionGroup.schema).not.toHaveProperty(name);
  });

  it('collects descendant axes, excluding a nested MotionGroup subtree', () => {
    const f = fixture(), c = f.cell();
    const intermediary = f.node(c.group.node, 'Children');
    const yn = f.node(intermediary, 'Y');
    const y = f.attach(yn, 'MotionAxis', new RVMotionAxis(yn));
    const nestedNode = f.node(c.group.node, 'Nested');
    f.attach(nestedNode, 'MotionGroup', new RVMotionGroup(nestedNode));
    const zn = f.node(nestedNode, 'Z'); f.attach(zn, 'MotionAxis', new RVMotionAxis(zn));
    expect(c.group.collectAxes(f.registry)).toEqual([c.axis, y]);
  });

  it('reports duplicate names, missing set-points and invalid axis limits, and retires repaired findings', () => {
    const f = fixture(), c = f.cell();
    const n = f.node(c.group.node, 'Duplicate');
    const axis = f.attach(n, 'MotionAxis', new RVMotionAxis(n)); axis.Name = 'X'; axis.Min = 10; axis.Max = -10;
    axis.init(f.context); c.group.reapplyConfig();
    const detail = getProblems().map(p => p.detail).join('\n');
    expect(detail).toMatch(/Duplicate MotionAxis Name/); expect(detail).toMatch(/PLCOutputFloat Setpoint/); expect(detail).toMatch(/Min < Max/);
    axis.Name = 'Y'; axis.Setpoint = c.signalPath; axis.Min = -100; axis.Max = 100;
    axis.reapplyConfig(); expect(getProblems()).toEqual([]);
  });

  it('has no owner-name fallback and performs no signal write without an owning program', () => {
    const f = fixture(), c = f.cell();
    c.group.node.userData.realvirtual.MotionGroup.Program = { type: 'ComponentReference', address: '#missing', componentType: 'PLCProgram' };
    c.program.Name = 'missing'; c.group.reapplyConfig();
    expect(f.validate([c]).bindings).toEqual([]);
    expect(getProblems().some(p => /no owning PLCProgram/.test(p.detail))).toBe(true);
    expect(f.store.get(c.signal)).toBe(0); expect(f.store.getWriterInventory()).toEqual([]);
  });

  it('uses the persisted NodeId address after a program rename', () => {
    const f = fixture(), c = f.cell(); c.program.node.name = 'Renamed';
    expect(c.group.resolveProgram(f.registry).node).toBe(c.program.node);
    expect(f.validate([c]).bindings).toHaveLength(1);
  });

  it('accepts optional PLC float input feedback and refuses a drive/output or dangling feedback', () => {
    const f = fixture(), c = f.cell();
    const n = f.node(f.scene, 'Actual');
    const path = NodeRegistry.computeNodePath(n);
    f.store.register('Actual', path, 0, 'PLCInputFloat');
    c.axis.Feedback = path;
    expect(c.group.configurationDiagnostics(f.registry)).toEqual([]);
    c.axis.Feedback = c.signalPath;
    expect(c.group.configurationDiagnostics(f.registry).some(d => d.reason === 'feedback')).toBe(true);
    c.axis.Feedback = null;
    c.axis.node.userData.realvirtual.MotionAxis.Feedback = { type: 'ComponentReference', address: '#gone', componentType: 'PLCInputFloat' };
    expect(c.group.configurationDiagnostics(f.registry).some(d => d.reason === 'feedback')).toBe(true);
  });
});

describe('motion ownership and deploy binding', () => {
  it('keeps a late program pending and resolves its address after the placement materialises', () => {
    const f = fixture(), c = f.cell();
    const late = f.node(f.scene, 'Late', 'late'); late.userData._layoutId = 'late';
    f.registry.registerDocument(f.scene);
    c.group.node.userData.realvirtual.MotionGroup.Program.address = 'late#program';
    expect(c.group.resolveProgram(f.registry)).toEqual({ node: null, pending: true });
    const pending = f.validate([c]); expect(pending.pending).toBe(true); expect(pending.bindings).toEqual([]);
    expect(getProblems().some(p => /no owning|unbound|must name/.test(p.detail))).toBe(false);
    const n = f.node(late, 'Program', 'program', 'late');
    f.attach(n, 'PLCProgram', new RVPlcProgram(n)); f.registry.registerOccurrence(late, 'late');
    const resolved = f.session.validate([c.group], [{ node: n, handles: [{ name: 'motion', kind: 'AXES_GROUP' }] }], f.registry);
    expect(resolved.pending).toBe(false); expect(resolved.diagnostics).toEqual([]); expect(resolved.bindings).toHaveLength(1);
  });

  it('refuses both programs claiming the same group and leaves set-points unchanged (O1)', () => {
    const f = fixture(), c = f.cell();
    const n = f.node(f.scene, 'OtherProgram');
    const other = f.attach(n, 'PLCProgram', new RVPlcProgram(n));
    const result = f.session.validate([c.group], [{ node: c.program.node, handles: [{ name: 'motion', kind: 'AXES_GROUP' }] },
      { node: other.node, handles: [{ name: 'motion', kind: 'AXES_GROUP' }] }], f.registry,
    [{ group: c.group, program: other.node, variable: 'motion' }]);
    expect(result.bindings).toEqual([]);
    expect(getProblems().some(p => /Two programs claim/.test(p.detail))).toBe(true);
    expect(f.store.get(c.signal)).toBe(0); expect(f.store.getWriterInventory()).toEqual([]);
  });

  it('binds a case-insensitive variable once and rejects wrong, unbound and doubly bound handles', () => {
    const f = fixture(), c = f.cell(); c.group.Variable = 'MOTION';
    expect(f.validate([c]).bindings[0]).toMatchObject({ program: c.program.node, variable: 'motion', kind: 'AXES_GROUP', runtimeKey: '#group' });
    c.group.Variable = 'missing';
    expect(f.validate([c]).diagnostics.map(d => d.message).join('\n')).toMatch(/unbound/);
    const n = f.node(f.scene, 'SecondGroup', 'group-two'); n.userData.realvirtual.MotionGroup = structuredClone(c.group.node.userData.realvirtual.MotionGroup);
    const second = f.attach(n, 'MotionGroup', new RVMotionGroup(n)); second.Variable = 'motion'; second.init(f.context);
    c.group.Variable = 'motion';
    const result = f.session.validate([c.group, second], [{ node: c.program.node, handles: [{ name: 'motion', kind: 'AXES_GROUP' }] }], f.registry);
    expect(result.bindings).toEqual([]); expect(result.diagnostics.some(d => /bound twice/.test(d.message))).toBe(true);
  });

  it('only binds AXIS_REF to exactly one axis', () => {
    const f = fixture(), c = f.cell(); c.program.node.userData.realvirtual.PLCProgram.Code = code.replace('AXES_GROUP_REF', 'AXIS_REF');
    expect(f.validate([c]).bindings[0].kind).toBe('AXIS');
    const n = f.node(c.group.node, 'Y'); const y = f.attach(n, 'MotionAxis', new RVMotionAxis(n));
    y.Name = 'Y'; y.Setpoint = c.signalPath; y.init(f.context);
    expect(f.validate([c]).bindings).toEqual([]);
    expect(getProblems().some(p => /exactly one axis/.test(p.detail))).toBe(true);
  });

  it('deploys through the real runtime guard and reports an unbound handle before sandbox creation', async () => {
    const f = fixture(), c = f.cell(), runtime = new RVPlcRuntime(f.store); cleanup.push(() => runtime.dispose());
    runtime.setMotionScene(f.scene, f.registry);
    const runner = runtime.ensure(NodeRegistry.computeNodePath(c.program.node), 'Main');
    c.group.Variable = 'missing';
    const diagnostics = await runner.deploy(code);
    expect(diagnostics.some(d => /unbound/.test(d.message))).toBe(true); expect(runner.state).toBe('error');
    c.group.Variable = 'motion';
    expect(await runner.deploy(code)).toEqual([]); expect(runner.state).toBe('stopped');
    expect(f.store.getWriterInventory()).toEqual([]);
    c.group.Variable = 'missing'; await runner.deploy(code);
    runtime.clear(); expect(getProblems()).toEqual([]);
  });
});

describe('motion occurrence identity, writer declaration and teardown', () => {
  it('uses the source root occurrence when a placement maps the content root onto its reference node', () => {
    const f = fixture();
    const left = f.node(f.scene, 'Left', 'left'), right = f.node(f.scene, 'Right', 'right');
    left.userData._layoutId = 'left'; right.userData._layoutId = 'right';
    const a = f.cell(left, 'left', true), b = f.cell(right, 'right', true);
    f.registry.registerDocument(f.scene);
    f.registry.registerOccurrence(left, 'left', { contentRootId: 'group' });
    f.registry.registerOccurrence(right, 'right', { contentRootId: 'group' });
    expect(f.validate([a, b]).bindings.map(binding => binding.runtimeKey)).toEqual(['left#group', 'right#group']);
    expect(a.group.getSetpointWriter()!.writerId).toBe('component:MotionGroup:left#group');
    expect(b.group.getSetpointWriter()!.writerId).toBe('component:MotionGroup:right#group');
  });

  it('keeps two placements of the same file independent, including nested occurrence chains', () => {
    const f = fixture();
    const left = f.node(f.scene, 'Left', 'left'), right = f.node(f.scene, 'Right', 'right');
    left.userData._layoutId = 'left'; right.userData._layoutId = 'right';
    const ln = f.node(left, 'Nested', 'nested', 'left'), rn = f.node(right, 'Nested', 'nested', 'right');
    ln.userData._layoutNestedOf = 'left'; rn.userData._layoutNestedOf = 'right';
    const a = f.cell(ln, 'left/nested'), b = f.cell(rn, 'right/nested');
    f.registry.registerDocument(f.scene); f.registry.registerOccurrence(left, 'left'); f.registry.registerOccurrence(right, 'right');
    f.registry.registerOccurrence(ln, 'left/nested'); f.registry.registerOccurrence(rn, 'right/nested');
    expect(f.validate([a, b]).bindings.map(binding => binding.runtimeKey)).toEqual(['left/nested#group', 'right/nested#group']);
    expect(f.store.getWriterInventory()).toEqual([]);
    const aw = a.group.getSetpointWriter()!, bw = b.group.getSetpointWriter()!;
    expect(a.group.getSetpointWriter()).toBe(aw); expect(aw).not.toBe(bw);
    aw.set(a.signal, 10); bw.set(b.signal, 20);
    expect(f.store.get(a.signal)).toBe(10); expect(f.store.get(b.signal)).toBe(20);
    expect(f.store.getWriterInventory().map(w => w.writerId)).toEqual([
      'component:MotionGroup:left/nested#group', 'component:MotionGroup:right/nested#group',
    ]);
    a.group.dispose(); expect(a.group.runtimeKey).toBeNull(); expect(a.group.getSetpointWriter()).toBeNull();
    expect(b.group.getSetpointWriter()).toBe(bw);
  });

  it('detects group/group and program/group writer collisions using canonical external signal names', () => {
    const compiled = compileSt('PROGRAM Main VAR_EXTERNAL Out : REAL; (* @signal: Cell.X *) END_VAR Out := 1.0; END_PROGRAM').program!;
    const programs = [{ id: '#program', written: new Set(compiled.externals.filter(e => e.written).map(e => e.signalName ?? e.name)) }];
    const groups = [{ id: 'left#group', setpoints: ['Cell.X'] }, { id: 'right#group', setpoints: ['Cell.X', 'Cell.Y'] }];
    expect(findMotionWriterConflicts(programs, groups)).toEqual([{ signal: 'Cell.X', writers: ['group:left#group', 'group:right#group', 'program:#program'] }]);
    expect(findMotionWriterConflicts([], groups)).toHaveLength(1);
    expect(findMotionWriterConflicts(programs, [{ id: 'right#group', setpoints: ['Cell.Y'] }])).toEqual([]);
    expect(findMotionWriterConflicts(programs, [])).toEqual([]);
  });

  it('exposes authored config only; no registered command descriptor targets motion runtime state (O2)', () => {
    ensureEditorCommandsRegistered();
    const descriptors = commandRegistry.list(); expect(descriptors.length).toBeGreaterThan(0);
    for (const descriptor of descriptors) {
      const declared = JSON.stringify({ id: descriptor.id, args: descriptor.argsSchema, label: descriptor.label });
      expect(declared).not.toMatch(/(?:MotionGroup|MotionAxis|motionGroup|motionAxis).*(?:runtime|position|velocity|state|command)/i);
      // O2 forbids commands on motion RUNTIME state. Authoring commands (scope 'authoring', e.g. motion.connectFollower from
      // plan-2688 P2) write authored scene data through the document and are allowed, like editor-scoped ones.
      if (!descriptor.readOnly && descriptor.scope !== 'editor' && descriptor.scope !== 'authoring') expect(descriptor.id).not.toMatch(/^motion(?:group|axis)?[.:]/i);
    }
    const authoredGroupFields = Object.keys(RVMotionGroup.schema);
    expect(authoredGroupFields).toContain('WorkObject');
    expect(authoredGroupFields).toHaveLength(16);
    expect(authoredGroupFields).toEqual(['Kind', 'Axes', 'Frame', 'Velocity', 'Acceleration', 'Deceleration', 'Jerk', 'Program', 'Variable',
      'Kinematics', 'WorkObject', 'WorldFrame', 'PoseConvention', 'IgnoreJointDynamicsOnLin', 'RequireReachableTargets', 'AngularVelocity']);
    expect(Object.keys(RVMotionAxis.schema)).toEqual(['Name', 'Setpoint', 'Feedback', 'Min', 'Max', 'Offset', 'Sign', 'Variable', 'Unit', 'ReadOnly', 'MaxVelocity', 'Velocity']);
    expect(RVMotionAxis.schema.ReadOnly).toMatchObject({ type: 'boolean', default: false });
    expect(RVMotionAxis.schema.MaxVelocity).toMatchObject({ type: 'number', default: 1000, unit: 'mm/s' });
    expect(RVMotionAxis.schema.Velocity).toMatchObject({ type: 'componentRef', signal: 'PLCInputFloat' });
    const f = fixture(), c = f.cell();
    const key = c.group.runtimeKey;
    applySchema(c.group as unknown as Record<string, unknown>, RVMotionGroup.schema, { runtimeKey: '#other', writer: {} });
    expect(c.group.runtimeKey).toBe(key); expect(f.store.getWriterInventory()).toEqual([]);
  });

  it('reads legacy Joint fields without mutation and preserves them through GLB save/reopen', async () => {
    registerMotionComponents();
    const root = new Group(); root.name = 'Legacy';
    const extras = { Kind: 'Robot', JointVelocity: 12, JointAcceleration: 34, JointJerk: 56 };
    root.userData.realvirtual = { MotionGroup: { ...extras } };
    const loader = new GLTFLoader();
    const first = await loader.parseAsync(await objectToGlb(root), '');
    const node = first.scene.getObjectByName('Legacy')!;
    const group = new RVMotionGroup(node);
    applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, node.userData.realvirtual.MotionGroup);
    expect('JointVelocity' in group).toBe(false);
    expect(node.userData.realvirtual.MotionGroup).toEqual(extras);
    const reopened = await loader.parseAsync(await objectToGlb(first.scene), '');
    expect(reopened.scene.getObjectByName('Legacy')!.userData.realvirtual.MotionGroup).toEqual(extras);
  });

  it('a baked MotionAxis-only model activates PLC and reports the orphan, then disposes its finding', async () => {
    const use = vi.fn(), viewer = { use } as unknown as RVViewer;
    const features = new FeatureLoader(viewer); Object.assign(viewer, { features }); await registerPlcFeature(viewer);
    const root = new Group(); root.name = 'Cell';
    const n = new Group(); n.name = 'Axis'; n.userData.realvirtual = { MotionAxis: { Name: 'X' } }; root.add(n);
    const result = await loadGLB('motion-axis.glb', new Scene(), { data: await objectToGlb(root), features,
      loadKinematicsSidecar: false, bakeRegistry: new BakeRegistry(), bakePickPort: createPickBuildPort({ createWorker: () => null }) });
    expect(features.isActive('plc')).toBe(true);
    // One activation registers exactly the PLC plugin, the MotionTarget edit owner (plan-2726; its point kind
    // registers only behind robot.pointGizmo), its motion-target overlay (plan-2425) and grid preview (plan-2404 2b), each once.
    expect(use.mock.calls.map(call => call[0].id)).toEqual(['plc', 'motion-target-edit', 'motion-target-overlay', 'motion-target-grid-preview']);
    expect(getProblems().some(p => /MotionAxis outside a MotionGroup/.test(p.detail))).toBe(true);
    for (const { instance } of result.registry.getAll<RVMotionAxis>('MotionAxis')) instance.dispose();
    expect(getProblems()).toEqual([]);
  });
});
