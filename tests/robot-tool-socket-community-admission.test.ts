// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, afterEach, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { placementWriteGuard } from '../src/core/hmi/placement-write-loader';
import '../src/core/hmi/component-commands';
import { toolSocketWriteFixture } from './helpers/robot-tool-socket-write-fixture';

afterEach(() => { setActiveEditTarget(null); localStorage.clear(); });

it.each(['none', 'inner', 'carried'] as const)('Community generic edits keep ToolSocket protection without feature or renderer activation (%s)', async placed => {
  expect(fieldRendererRegistry.getRenderer('RobotIK', 'ToolSocket')).toBeNull();
  const f = toolSocketWriteFixture(placed), plugin = new RvExtrasEditorPlugin();
  (plugin as unknown as { _viewer: unknown })._viewer = f.viewer;
  const setField = vi.fn(), unsetField = vi.fn(), withTransaction = vi.fn();
  setActiveEditTarget({ available: true, setField, unsetField, withTransaction });
  await placementWriteGuard('RobotIK', {}, { ToolSocket: null });
  for (const value of [
    { type: 'ComponentReference', componentType: 'AssetSocket', address: 'other#socket' },
    { type: 'ComponentReference', componentType: 'AssetSocket', address: '#plain' },
    'Socket',
  ]) {
    expect(plugin.updateOverlayField(f.path, 'RobotIK', 'ToolSocket', value)).toBe(false);
    expect(plugin.lastRefusal).toMatch(/tool-socket-(?:same-file|target-required|address-required|own-document)/);
  }
  if (placed !== 'none') {
    expect(plugin.updateOverlayField(f.path, 'RobotIK', 'ToolSocket', null)).toBe(false);
    plugin.resetField(f.path, 'RobotIK', 'ToolSocket');
    expect(plugin.lastRefusal).toContain('tool-socket-own-document');
  }
  f.robot.userData.realvirtual.AssetOverrides = {};
  let patch: Record<string, unknown> = { byAddress: { '#robot': { RobotIK_2: { ToolSocket: null } } } };
  for (let depth = 0; depth < 5; depth++) patch = { byAddress: { '#nested': { AssetOverrides_2: patch } } };
  expect(plugin.updateOverlayField(f.path, 'AssetOverrides', 'byAddress', patch.byAddress)).toBe(false);
  expect(plugin.lastRefusal).toContain('tool-socket-own-document');
  expect(setField).not.toHaveBeenCalled();
  expect(unsetField).not.toHaveBeenCalled();
  expect(withTransaction).not.toHaveBeenCalled();
});
