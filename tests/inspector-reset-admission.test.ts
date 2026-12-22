// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { registerPalletYardSchema } from '../src/plugins/models/PalletYard/yard-schema';
import '../src/core/hmi/scene-settings-commands';

registerPalletYardSchema();
afterEach(() => { setActiveEditTarget(null); localStorage.clear(); });

function fixture(data: Record<string, Record<string, unknown>>) {
  const node = new Object3D(); node.name = 'Holder'; node.userData.realvirtual = data;
  const plugin = new RvExtrasEditorPlugin();
  const viewer = { registry: { getNode: () => node }, scene: { children: [node] } };
  (plugin as unknown as { _viewer: unknown })._viewer = viewer;
  const unsetField = vi.fn(), withTransaction = vi.fn(async (_label: string, fn: () => Promise<void>) => fn());
  const target: EditTarget = { available: true, setField() {}, unsetField, withTransaction };
  setActiveEditTarget(target);
  return { plugin, node, target, unsetField, withTransaction };
}

it.each(['field', 'component', 'node'] as const)('refuses an invalid PalletYard %s reset synchronously before overlay pruning or ops', reset => {
  const f = fixture({ Drive: { TargetSpeed: 100 }, PalletYard: { ShippingDurationSec: 1500 } });
  expect(f.plugin.updateOverlayField('Holder', 'Drive', 'TargetSpeed', 400)).toBe(true);
  expect(f.plugin.updateOverlayField('Holder', 'PalletYard', 'ShippingEverySec', 2000)).toBe(true);
  const overlay = structuredClone(f.plugin.getSnapshot().overlay);
  const extras = structuredClone(f.node.userData.realvirtual);
  if (reset === 'field') f.plugin.resetField('Holder', 'PalletYard', 'ShippingEverySec');
  else if (reset === 'component') f.plugin.resetComponent('Holder', 'PalletYard');
  else f.plugin.resetNode('Holder');
  // The default cycle is 1200 s; the authored pause of 1500 s stays.
  expect(f.plugin.lastRefusal).toContain('A pause must be shorter than its cycle');
  expect(f.plugin.getSnapshot().overlay).toEqual(overlay);
  expect(f.node.userData.realvirtual).toEqual(extras);
  expect(f.unsetField).not.toHaveBeenCalled();
  expect(f.withTransaction).not.toHaveBeenCalled();
});

it.each(['field', 'component', 'node'] as const)('refuses a command-owned SceneSettings %s reset before issuing an op', reset => {
  const f = fixture({ SceneSettings: { fixedTimeStepHz: 100 } });
  // A loaded overlay can predate ownership registration. Reset must still use
  // that field's registered command, just like an ordinary write.
  const state = f.plugin as unknown as { _overlay: unknown };
  state._overlay = {
    $schema: 'rv-extras-overlay/1.0', $source: 'property-inspector',
    nodes: { Holder: { SceneSettings: { fixedTimeStepHz: 100 } } },
  };
  // Direct fixture assignment does not rebuild the cached React snapshot.
  // A refusal notifies the field error, so compare with the actual loaded state.
  const loadedOverlay = state._overlay;
  const overlay = structuredClone(loadedOverlay);
  if (reset === 'field') f.plugin.resetField('Holder', 'SceneSettings', 'fixedTimeStepHz');
  else if (reset === 'component') f.plugin.resetComponent('Holder', 'SceneSettings');
  else f.plugin.resetNode('Holder');
  expect(f.plugin.lastRefusal).toContain('scene.setFixedTimeStepHz');
  expect(state._overlay).toBe(loadedOverlay);
  expect(state._overlay).toEqual(overlay);
  expect(f.plugin.getSnapshot().overlay).toEqual(overlay);
  expect(f.node.userData.realvirtual.SceneSettings.fixedTimeStepHz).toBe(100);
  expect(f.unsetField).not.toHaveBeenCalled();
  expect(f.withTransaction).not.toHaveBeenCalled();
});
