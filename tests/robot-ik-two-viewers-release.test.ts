// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { addressedRobotBytes } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer } from './helpers/nested-placement-fixture';
import type { TestViewerHandle } from './helpers/create-test-viewer';

const events = [
  'layout-content-added', 'layout-content-removed', 'placements-materialized',
  'editor-structure-changed', 'component-reloaded', 'component-field-changed',
  'model-cleared',
] as const;
const handles: TestViewerHandle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.dispose();
  vi.restoreAllMocks();
});

function listenerCounts(viewer: RVViewer): number[] {
  // Follow external-axis-declaration-cache.node.test.ts: the emitter has no
  // public count API. Only the bus membership is inspected, never robot fields.
  const listeners = (viewer as unknown as { listeners: Map<string, Set<unknown>> }).listeners;
  return events.map(event => listeners.get(event)?.size ?? 0);
}

function robotIn(viewer: RVViewer): RVRobotIK {
  const robots = viewer.registry!.getAll<RVRobotIK>('RobotIK');
  expect(robots).toHaveLength(1);
  const robot = robots[0].instance;
  expect(robot.getAxisDrives()).toHaveLength(6);
  expect(robot.getPaths()).toHaveLength(1);
  return robot;
}

function expectRegistryReleased(robot: RVRobotIK, registry: NonNullable<RVViewer['registry']>): void {
  // An empty registry alone could make getPaths() return []. Prove that the
  // disposed robot no longer queries its former registry at all.
  const query = vi.spyOn(registry, 'getAll');
  try {
    expect(robot.getPaths()).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  } finally {
    query.mockRestore();
  }
}

it('releases RobotIK subscriptions across sequential viewers and repeated model loads', async () => {
  const bytes = await addressedRobotBytes();
  const { h: a } = await bootRealLoaderViewer();
  handles.push(a);
  const load = async (viewer: RVViewer) => {
    // In-memory GLB bytes keep both viewers on the real loader without network.
    await viewer.loadModel('robot-ik-two-viewers.glb', { data: bytes.slice(0) });
    await viewer.whenSceneReady();
    // Scene readiness starts lazy feature activation; await installation as well so
    // cold and cached chunks contribute the same per-viewer subscribers.
    await viewer.features.ensureForTrigger('scene:ready');
    // plan-2523: the viewer's ModelSettingPlacementOwner starts once, lazily after the first
    // model-loaded (dynamic import), and listens to the same events. Let it start before
    // counting, so every count includes that one per-viewer subscriber and only robots vary.
    await import('../src/core/engine/rv-model-setting-placement');
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  await load(a.viewer);
  const robotA = robotIn(a.viewer);
  const registryA = a.viewer.registry!;
  const countsA = listenerCounts(a.viewer);
  for (const count of countsA) expect(count).toBeGreaterThan(0);
  const disposeA = vi.spyOn(robotA, 'dispose');

  // Call the actual viewer method directly so a teardown exception fails here.
  a.viewer.dispose();
  expect(disposeA).toHaveBeenCalled();
  expect(listenerCounts(a.viewer)).toEqual(events.map(() => 0));
  expectRegistryReleased(robotA, registryA);
  disposeA.mockClear();

  // B is deliberately created only after A has finished disposal.
  const { h: b } = await bootRealLoaderViewer();
  handles.push(b);
  expect(b.viewer).not.toBe(a.viewer);
  await load(b.viewer);
  const robotB = robotIn(b.viewer);
  expect(robotB).not.toBe(robotA);
  expect(listenerCounts(b.viewer)).toEqual(countsA);
  const registryB = b.viewer.registry!;
  const disposeB = vi.spyOn(robotB, 'dispose');

  a.viewer.emit('model-cleared');
  expect(disposeA).not.toHaveBeenCalled();
  expect(disposeB).not.toHaveBeenCalled();
  expect(robotB.getPaths()).toHaveLength(1);

  // Loading the identical model again exercises real model replacement.
  await load(b.viewer);
  expect(disposeB).toHaveBeenCalled();
  expectRegistryReleased(robotB, registryB);
  const replacement = robotIn(b.viewer);
  expect(replacement).not.toBe(robotB);
  expect(listenerCounts(b.viewer)).toEqual(countsA);
  disposeB.mockClear();
  const disposeReplacement = vi.spyOn(replacement, 'dispose');

  a.viewer.emit('model-cleared');
  expect(disposeA).not.toHaveBeenCalled();
  expect(disposeB).not.toHaveBeenCalled();
  expect(disposeReplacement).not.toHaveBeenCalled();
  // model-cleared is a subscribed event with a public, observable effect.
  b.viewer.emit('model-cleared');
  expect(disposeReplacement).toHaveBeenCalledTimes(1);
  expect(disposeB).not.toHaveBeenCalled();
  expect(disposeA).not.toHaveBeenCalled();
  expectRegistryReleased(replacement, b.viewer.registry!);
  expect(listenerCounts(a.viewer)).toEqual(events.map(() => 0));

  // Dispose B directly too, so teardown failures cannot be swallowed by the handle.
  b.viewer.dispose();
  expect(listenerCounts(b.viewer)).toEqual(events.map(() => 0));
}, 120_000);
