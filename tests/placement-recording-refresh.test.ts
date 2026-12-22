// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { placementCommandFixture, type PlacementCommandFixture } from './helpers/placement-command-fixture';
import { RVDrivesPlayback } from '../src/core/engine/rv-drives-playback';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SensorDataRecorder } from '../src/core/engine/rv-sensor-recorder';
import { AABB } from '../src/core/engine/rv-aabb';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SensorRecorderPlugin } from '../src/plugins/sensor-recorder-plugin';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';

let w: PlacementCommandFixture | undefined;
let plugin: SensorRecorderPlugin | undefined;
afterEach(() => { plugin?.dispose(); plugin = undefined; w?.dispose(); w = undefined; vi.restoreAllMocks(); resetProblemsForTests(); });

it('ignores superseded sensor handles even when they share the live sensor node and address', () => {
  const root = new Object3D(); root.name = 'Document'; setNodeId(root, 'document');
  const node = new Object3D(); node.name = 'Sensor'; setNodeId(node, 'sensor'); root.add(node);
  const registry = new NodeRegistry(), path = NodeRegistry.computeNodePath(node);
  registry.registerDocument(root); registry.registerNode(path, node);
  const old = new RVSensor(node, new AABB()), fresh = new RVSensor(node, new AABB()), recorder = new SensorDataRecorder();
  registry.register('Sensor', path, old); recorder.setSensors([old], registry);
  const series = recorder.series[0], address = series.address;
  expect(address).toBeTruthy();
  registry.register('Sensor', path, fresh);
  Object.defineProperty(old, 'occupied', { get() { throw new Error('superseded sensor sampled'); } });
  recorder.refreshSensors([old, fresh], registry);
  expect(recorder.series).toEqual([series]); expect(series.sensor).toBe(fresh); expect(series.address).toBe(address);
  fresh.occupied = true; recorder.sample(0.1); expect(series.state.last()).toBe(1);
});

it('waits for scene readiness before refreshing from sensor or placement notifications', async () => {
  const root = new Object3D(); root.name = 'Document'; setNodeId(root, 'document');
  const node = new Object3D(); node.name = 'Sensor'; setNodeId(node, 'sensor'); root.add(node);
  const registry = new NodeRegistry(), path = NodeRegistry.computeNodePath(node);
  registry.registerDocument(root); registry.registerNode(path, node);
  const sensor = new RVSensor(node, new AABB()); registry.register('Sensor', path, sensor);
  let changed: () => void = () => { throw new Error('No sensor listener'); };
  let added: () => void = () => { throw new Error('No placement listener'); };
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const viewer = { registry, transportManager: { sensors: [sensor], onSensorsChanged(callback: () => void) {
    changed = callback; return () => undefined;
  } }, whenSceneReady: () => gate, on(event: string, callback: () => void) {
    if (event === 'layout-content-added') added = callback;
    return () => undefined;
  } } as unknown as RVViewer;
  plugin = new SensorRecorderPlugin(); plugin.onModelLoaded({} as LoadResult, viewer);
  changed(); added();
  expect(plugin.recorder.series).toEqual([]);
  ready(); await viewer.whenSceneReady();
  expect(plugin.recorder.series.map(series => series.sensor)).toEqual([sensor]);
});

it('keeps retired handles parked when sensor notifications precede registry removal and stale inventories arrive later', async () => {
  const root = new Object3D(); root.name = 'Document'; setNodeId(root, 'document');
  const node = new Object3D(); node.name = 'Sensor'; setNodeId(node, 'sensor'); root.add(node);
  const registry = new NodeRegistry(), path = NodeRegistry.computeNodePath(node);
  registry.registerDocument(root); registry.registerNode(path, node);
  const retired = new RVSensor(node, new AABB()), fresh = new RVSensor(node, new AABB());
  registry.register('Sensor', path, retired);
  let changed: (added: readonly RVSensor[], removed: readonly RVSensor[]) => void = () => { throw new Error('No listener'); };
  const transportManager = { sensors: [retired], onSensorsChanged(callback: typeof changed) {
    changed = callback; return () => { changed = () => undefined; };
  } };
  const viewer = { registry, transportManager, whenSceneReady: () => Promise.resolve(), on: () => () => undefined } as unknown as RVViewer;
  plugin = new SensorRecorderPlugin(); plugin.onModelLoaded({} as LoadResult, viewer);
  await viewer.whenSceneReady();
  const series = plugin.recorder.series[0], address = series.address;
  transportManager.sensors = []; changed([], [retired]);
  expect(series.sensor).toBeNull();
  Object.defineProperty(retired, 'occupied', { get() { throw new Error('retired sensor sampled'); } });
  transportManager.sensors = [retired]; changed([retired], []);
  expect(series.sensor).toBeNull(); plugin.onFixedUpdatePost(0.1);
  registry.register('Sensor', path, fresh);
  transportManager.sensors = [retired, fresh]; changed([fresh], []);
  expect(series.sensor === fresh).toBe(true); expect(series.address).toBe(address);
  fresh.occupied = true; plugin.onFixedUpdatePost(0.1);
  expect(series.state.toArray()).toEqual([Number.NaN, 1]);
});

it('parks recording targets on removal and samples/plays fresh instances after enable without losing addresses', async () => {
  w = await placementCommandFixture({ asset: asset => {
    const node = new Object3D(); node.name = 'Axis'; setNodeId(node, 'axis');
    node.userData.realvirtual = { ...node.userData.realvirtual, Drive: { Direction: 'LinearX' }, Sensor: { UseRaycast: false } }; asset.add(node);
  } });
  const viewer = w.viewer, registry = viewer.registry!;
  const path = registry.getPathForNode(w.node('axis', 'p')!)!;
  const drive = registry.getByPath<RVDrive>('Drive', path)!;
  const sensor = registry.getByPath<RVSensor>('Sensor', path)!;
  sensor.occupied = true;
  plugin = new SensorRecorderPlugin();
  plugin.onModelLoaded({} as LoadResult, viewer);
  await viewer.whenSceneReady();
  const series = plugin.recorder.series.find(s => s.sensor === sensor)!;
  expect(series).toBeTruthy();
  const address = series.address;
  plugin.onFixedUpdatePost(0.1); expect(series.state.last()).toBe(1);
  const recording = { fixedDeltaTime: 0.02, numberFrames: 2, driveCount: 1,
    drives: [{ id: 0, path }], positions: [12, 34] };
  const playback = new RVDrivesPlayback(recording, registry); viewer.playback = playback;
  expect(playback.play()).toBe(true); expect(drive.currentPosition).toBe(12);
  expect(await w.run(false)).toMatchObject({ ok: true });
  expect(series.sensor).toBeNull(); expect(series.address).toBe(address);
  expect(playback.boundDrives).toEqual([null]); expect(recording.drives[0].path).toBe(path);
  // Any subsequent sample or playback access to the disposed targets fails this test.
  Object.defineProperty(sensor, 'occupied', { configurable: true, get() { throw new Error('disposed sensor sampled'); } });
  Object.defineProperty(drive, 'currentPosition', { configurable: true, get() { throw new Error('disposed drive read'); },
    set() { throw new Error('disposed drive written'); } });
  plugin.onFixedUpdatePost(0.1); expect(series.state.last()).toBeNaN();
  playback.seekToPercent(1); playback.update(0.02);
  expect(await w.run(true)).toMatchObject({ ok: true });
  const freshSensor = registry.getByPath<RVSensor>('Sensor', path)!;
  const freshDrive = registry.getByPath<RVDrive>('Drive', path)!;
  // toBe's mismatch diagnostics try deep equality even for a successful `.not`;
  // that would read the deliberately trapped getters without taking a sample.
  expect(freshSensor === sensor).toBe(false); expect(freshDrive === drive).toBe(false);
  expect(series.sensor).toBe(freshSensor); expect(series.address).toBe(address);
  freshSensor.occupied = true; plugin.onFixedUpdatePost(0.1); expect(series.state.last()).toBe(1);
  expect(playback.boundDrives).toEqual([freshDrive]);
  playback.seekToPercent(1); expect(freshDrive.currentPosition).toBe(34);
  expect(series.state.toArray()).toEqual([1, Number.NaN, 1]);
  plugin.dispose();
  expect(plugin.recorder.series).toEqual([]);
  // Disposed plugins must not reattach through their late hooks.
  expect(await w.run(false)).toMatchObject({ ok: true });
  expect(await w.run(true)).toMatchObject({ ok: true });
  expect(plugin.recorder.series).toEqual([]);
});

it('refreshes playback of document-owned reference-root drives that are recreated while OFF', async () => {
  w = await placementCommandFixture({ document: (_doc, p) => {
    p.userData.realvirtual.Drive = { Direction: 'LinearX' };
  } });
  const registry = w.viewer.registry!, path = registry.getPathForNode(w.node()!)!;
  const playback = new RVDrivesPlayback({ fixedDeltaTime: 0.02, numberFrames: 1, driveCount: 1,
    drives: [{ id: 0, path }], positions: [27] }, registry);
  w.viewer.playback = playback;
  let previous = playback.boundDrives[0];
  expect(previous).toBeTruthy();
  for (const enabled of [false, true]) {
    expect(await w.run(enabled)).toMatchObject({ ok: true });
    const current = registry.getByPath<RVDrive>('Drive', path)!;
    expect(current).toBeTruthy(); expect(current).not.toBe(previous);
    expect(playback.boundDrives).toEqual([current]);
    expect(playback.play()).toBe(true); expect(current.currentPosition).toBe(27);
    previous = current;
  }
});
