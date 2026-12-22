// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// RED-FIRST (2534 R2-1/2/3): written before the component. Do not replace these
// behavioural assertions with source-text checks. Execution is reserved for the reviewer.
import { afterEach, expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import { samplePoseSignals } from '../src/core/engine/rv-pose-signals';
import { PoseSignalsPlugin } from '../src/features/pose-signals.body';
import { PLUGIN_ORDER } from '../src/core/rv-plugin-order';
import { TickStage } from '../src/core/rv-tick-stages';
import { SimLoopFacadeImpl } from '../src/core/facades/sim-loop-facade';
import { SimulationController } from '../src/core/viewer/rv-viewer-simulation';
import { SimulationKernel } from '../src/core/material-flow/simulation-kernel';
import { ContinuousRunner } from '../src/core/material-flow/continuous-runner';
import { CoreSubsystems, type CoreSubsystemsHost } from '../src/core/engine/rv-core-subsystems';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { resetProblemsForTests, getProblems } from '../src/core/hmi/problems-store';
import type { RVViewer } from '../src/core/rv-viewer';
import type { SetFieldOp } from '../src/core/hmi/scene/rv-scene-edits';
import { posePluginContext, poseFixture, poseRef } from './helpers/pose-signals-fixture';

afterEach(() => { resetProblemsForTests(); vi.restoreAllMocks(); });

it('R2-1 rejects shear anywhere in the source chain instead of reporting an approximate angle', () => {
  const f = poseFixture();
  f.parent.scale.set(2, 1, 1);
  f.source.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 4);
  samplePoseSignals(f.events, 'continuous');
  expect(f.store.get('Valid')).toBe(false);
  expect(getProblems().some(p => p.code === 'pose-signals-frame-not-rigid')).toBe(true);
  f.parent.scale.setScalar(0.001);
  samplePoseSignals(f.events, 'continuous');
  expect(f.store.get('Valid')).toBe(true);
  expect(f.store.get('C')).toBeCloseTo(45, 10);
  f.component.dispose();
});

it('R2-2 republishes a resting pose to a rewired target, including undo/redo and Source/Frame edits', async () => {
  const f = poseFixture(); f.source.position.x = 0.123;
  samplePoseSignals(f.events, 'continuous');
  const target = f.node('rewired'); f.registry.registerSubtreeIds(target);
  f.registry.registerNode('Cell/rewired', target);
  f.store.register('new-X', 'Cell/rewired', -1, 'PLCInputFloat');
  const original = f.config.X;
  const batches: Record<string, unknown>[] = [];
  const setMany = f.store.setMany.bind(f.store);
  const writes = vi.spyOn(f.store, 'setMany').mockImplementation((batch, now, writer) => {
    batches.push({ ...batch }); setMany(batch, now, writer);
  });
  f.config.X = poseRef('#rewired', 'PLCInputFloat');
  f.component.reapplyConfig('X');
  expect(f.store.get('new-X')).toBeCloseTo(123, 10);
  expect(batches[0]).toEqual({ 'new-X': 123, Valid: true });
  const { applyForward, applyInverse } = await import('../src/core/hmi/scene/rv-scene-executors');
  const viewer = Object.assign(f.events, { registry: f.registry, signalStore: f.store,
    currentModelRoot: f.root, markRenderDirty() {} }) as unknown as RVViewer;
  const op: SetFieldOp = { id: 'rewire-pose', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Cell/owner',
    componentType: 'PoseSignals', fieldName: 'X', value: poseRef('#rewired', 'PLCInputFloat'), prev: original };
  // The initial write above isolates per-binding invalidation. Its undo and
  // redo now run the real document executors, including schema/ref reapplication.
  await applyInverse(op, { viewer }); // undo
  f.store.createWriter('test:disturb', 'debug').set('new-X', -1);
  await applyForward(op, { viewer }); // redo
  expect(f.store.get('new-X')).toBeCloseTo(123, 10);
  f.frame.position.x = 0.1;
  f.config.Frame = 'Node'; f.config.Reference = poseRef('#frame'); f.component.reapplyConfig();
  expect(f.store.get('new-X')).toBeCloseTo(23, 10);
  f.config.Source = poseRef('#frame'); f.config.Frame = 'World'; f.component.reapplyConfig();
  expect(f.store.get('new-X')).toBeCloseTo(100, 10);
  expect(f.store.get('Valid')).toBe(true);
  writes.mockRestore();
  f.component.dispose();
});

it('R2-3 real fixedUpdate/kernel/drive pipeline: POST sees this tick; PRE sees the preceding tick without rendering', () => {
  const f = poseFixture();
  const drive = new RVDrive(f.parent); drive.Direction = DriveDirection.LinearX;
  drive.TargetSpeed = 60; drive.JogForward = true; drive.UseAcceleration = false; drive.initDrive();
  // Start with an already-running jog: RVDrive integrates the PREVIOUS tick's
  // speed before setting the next one, so a cold jog's first tick stays still.
  // The probes below must observe real source motion from their very first tick.
  drive.currentSpeed = drive.targetSpeed;
  // A frozen-local descendant is deliberately never refreshed by a render walk.
  f.source.updateMatrix(); f.source.matrixAutoUpdate = false;
  const core = new CoreSubsystems({
    isConnected: false, playback: null, logicEngine: null, ikPaths: [], replayRecordings: [],
    drives: [drive], transportManager: null, gizmoManager: { tick: () => false },
    markRenderDirty() {}, markShadowsDirty() {},
  } as unknown as CoreSubsystemsHost);
  const runner = new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }, core);
  const kernel = new SimulationKernel({ continuousRunner: runner, topology: { root: f.root } });
  const host = Object.assign(f.events, {
    logicRunState: 'active', _simTime: 0, signalStore: f.store, _kernel: kernel,
    _getKernel: () => kernel, _snapshotPrePlugins: () => [], _snapshotPostPlugins: () => [],
    _pushRenderBackendDriveValue() {},
  }) as unknown as RVViewer;
  const loop = new SimLoopFacadeImpl(host);
  Object.assign(host, { _simLoop: loop });
  const controller = new SimulationController(host);
  Object.assign(host, { _runTickCallbacks: controller._runTickCallbacks.bind(controller) });
  const plugin = new PoseSignalsPlugin();
  plugin.init(host, posePluginContext({ events: f.events, simLoop: loop, simulationMode: 'continuous' }));
  const pre: unknown[] = [], post: unknown[] = [], actual: number[] = [];
  loop.onTick(TickStage.PRE, () => pre.push(f.store.get('X')));
  loop.onTick(TickStage.POST, () => { post.push(f.store.get('X')); actual.push(f.parent.position.x * 1000); }, PLUGIN_ORDER.POSE_SIGNALS + 1);
  const initial = f.store.get('X');
  for (let i = 0; i < 4; i++) controller.fixedUpdate(1 / 60);
  expect(actual[0]).not.toBe(0);
  expect(post).toEqual(actual);
  expect(pre).toEqual([initial, ...post.slice(0, -1)]);
  expect(loop._snapshotTicks(TickStage.POST)[0].order).toBe(PLUGIN_ORDER.POSE_SIGNALS);
  plugin.dispose(); f.component.dispose();
});
