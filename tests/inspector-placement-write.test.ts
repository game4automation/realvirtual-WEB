// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { placementWriteGuard, placementWriteReady, setPlacementGuardImportForTests } from '../src/core/hmi/placement-write-loader';

beforeEach(() => { setPlacementGuardImportForTests(); });
afterEach(() => {
  setPlacementGuardImportForTests(); setActiveEditTarget(null);
  localStorage.clear(); vi.restoreAllMocks();
});

function editTarget() {
  return { available: true, setField: vi.fn(), unsetField: vi.fn(),
    withTransaction: vi.fn(async (_label: string, fn: () => Promise<void>) => fn()) } satisfies EditTarget;
}

function fixture(data: Record<string, Record<string, unknown>>) {
  const node = new Object3D(); node.name = 'Holder'; node.userData.realvirtual = data;
  const plugin = new RvExtrasEditorPlugin();
  const viewer = { currentModelRoot: node, documentOpenId: 1,
    registry: { getNode: () => node }, scene: { children: [node] } };
  (plugin as unknown as { _viewer: unknown })._viewer = viewer;
  const target = editTarget(); setActiveEditTarget(target);
  return { plugin, node, viewer, target };
}

it('keeps ordinary edits and whole-node resets synchronous before any placement guard is loaded', async () => {
  const load = vi.fn(() => import('../src/core/hmi/placement-write-guards'));
  setPlacementGuardImportForTests(load);
  const retry = vi.fn();
  for (const [type, data, changes] of [
    ['Drive', { TargetSpeed: 999 }, { TargetSpeed: undefined }],
    ['Sensor', { UseRaycast: true }, { UseRaycast: false }],
    ['AssetReference', { assetId: 'tool' }, { path: 'replacement.glb' }],
    ['AssetOverrides', { byAddress: { '#axis': { Drive: { TargetSpeed: 999 } } } }, { byAddress: undefined }],
    ['AssetOverrides', {}, { byAddress: { '#axis': { Drive: { metadata: { AssetReference: { enabled: false } } } } } }],
    ['AssetOverrides', {}, { byAddress: { '#axis': { AssetReference: { assetId: 'other' } } } }],
  ] as const) {
    expect(placementWriteReady(type, data, changes, null, retry)).toBe(true);
    expect(placementWriteGuard(type, data, changes)).toBeUndefined();
  }
  const f = fixture({ Drive: { TargetSpeed: 100 }, Sensor: { UseRaycast: false } });
  expect(f.plugin.updateOverlayField('Holder', 'Drive', 'TargetSpeed', 999)).toBe(true);
  expect(f.target.setField).toHaveBeenCalledWith('Holder', 'Drive', 'TargetSpeed', 999, 100);
  expect(f.plugin.updateOverlayField('Holder', 'Sensor', 'UseRaycast', true)).toBe(true);
  expect(f.target.setField).toHaveBeenCalledWith('Holder', 'Sensor', 'UseRaycast', true, false);
  f.plugin.resetNode('Holder');
  // These observations precede any await: neither the edit nor the reset is deferred.
  expect(f.target.withTransaction).toHaveBeenCalledOnce();
  expect(f.target.unsetField).toHaveBeenCalledTimes(2);
  expect(f.target.unsetField).toHaveBeenCalledWith('Holder', 'Drive', 'TargetSpeed', 999);
  expect(f.target.unsetField).toHaveBeenCalledWith('Holder', 'Sensor', 'UseRaycast', true);
  expect(f.plugin.getSnapshot().overlay?.nodes.Holder).toBeUndefined();
  expect(f.plugin.lastRefusal).toBeNull();
  expect(load).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(retry).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
});

it('does not mark a matching Inspector field in a newly opened document after delayed import rejection', async () => {
  let reject!: (reason: Error) => void;
  const pending = new Promise<never>((_resolve, no) => { reject = no; });
  const load = vi.fn(() => import('../src/core/hmi/placement-write-guards')).mockReturnValueOnce(pending);
  setPlacementGuardImportForTests(load);
  // This exercises the Inspector's write callback without mounting its dialog.
  const f = fixture({ AssetOverrides: { byAddress: {} } });
  const { plugin, viewer, target: origin } = f;
  const next = editTarget();
  const value = { '#socket': { AssetReference: { enabled: false } } };
  expect(plugin.updateOverlayField('Holder', 'AssetOverrides', 'byAddress', value)).toBe(false);
  const failed = placementWriteGuard('AssetOverrides', {}, { byAddress: value });
  const node = new Object3D(); node.name = 'Holder';
  node.userData.realvirtual = { AssetOverrides: { byAddress: {} } };
  viewer.currentModelRoot = node; viewer.documentOpenId++;
  viewer.registry.getNode = () => node;
  viewer.scene.children = [node]; setActiveEditTarget(next);
  reject(new Error('offline'));
  await expect(failed).rejects.toThrow('offline');
  expect(plugin.getFieldEditState('Holder', 'AssetOverrides', 'byAddress')).toBeUndefined();
  expect(plugin.lastRefusal).toBeNull();
  expect(next.setField).not.toHaveBeenCalled(); expect(origin.setField).not.toHaveBeenCalled();
  expect(node.userData.realvirtual.AssetOverrides.byAddress).toEqual({});
  // The failed import was cleared even though its refusal was dropped. The
  // next document's own edit loads validation again and gets its own refusal.
  expect(plugin.updateOverlayField('Holder', 'AssetOverrides', 'byAddress', value)).toBe(false);
  await placementWriteGuard('AssetOverrides', {}, { byAddress: value });
  expect(load).toHaveBeenCalledTimes(2);
  expect(plugin.getFieldEditState('Holder', 'AssetOverrides', 'byAddress')).toMatchObject({
    kind: 'error', reason: expect.stringContaining('placement.setEnabled'),
  });
  expect(next.setField).not.toHaveBeenCalled(); expect(origin.setField).not.toHaveBeenCalled();
});
