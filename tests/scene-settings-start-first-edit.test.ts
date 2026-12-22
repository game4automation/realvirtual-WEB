// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { sceneSettingsStartFixture, startSettingsBlock } from './helpers/scene-settings-start-fixture';
import { materialise, rootComponentsBeforeOps, type SetRootComponentFieldOp } from '../src/core/hmi/scene/rv-scene-edits';
import { SCENE_SETTINGS_PATCH_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';

afterEach(() => vi.restoreAllMocks());

describe('first SceneSettings start edit (plan-2563 R2-2/3)', () => {
  it.each([{}, { gridSizeMm: 250 }])('undo preserves a SceneSettings block that existed in the basis: %j', async settings => {
    const f = await sceneSettingsStartFixture({ SceneSettings: settings });
    // The untouched bake (plan-2523 may add its legacy grid default to an old file).
    const baseline = startSettingsBlock(await f.bake());
    await f.patch({ StartMode: 'hmi' });
    await f.store.document.undo();
    expect(f.viewer.currentModelRoot!.userData.realvirtual.SceneSettings).toEqual(settings);
    expect(startSettingsBlock(await f.bake())).toEqual(baseline);
    for (const field of f.fields) expect(baseline ?? {}).not.toHaveProperty(field);
  });

  it.each(['ui', 'mcp'] as const)('%s: enables atomically, undo restores field absence, redo persists', async origin => {
    const f = await sceneSettingsStartFixture();
    // The untouched bake: only plan-2523's legacy grid save default, no start/sharing field.
    const baseline = startSettingsBlock(await f.bake());
    expect(await f.patch({ StartMode: 'hmi' }, origin)).toMatchObject({ ok: true, value: { changed: true } });
    expect(f.store.document.opCount).toBe(1);
    expect(f.settings()).toMatchObject({ StartMode: 'hmi', StartEnabled: true });
    expect(materialise(f.store.document.ops).rootComponents).toEqual({ SceneSettings: { StartMode: 'hmi', StartEnabled: true }, removeEmpty: { SceneSettings: true } });
    const basis = rootComponentsBeforeOps(JSON.parse(JSON.stringify(f.store.document.ops)));
    expect(basis.SceneSettings).toHaveProperty('StartMode', undefined);
    expect(basis.SceneSettings).toHaveProperty('StartEnabled', undefined);
    await f.store.document.undo();
    expect(f.viewer.currentModelRoot!.userData.realvirtual).not.toHaveProperty('SceneSettings');
    // Undo restores exactly the untouched bake; the live root keeps no SceneSettings block.
    expect(startSettingsBlock(await f.bake())).toEqual(baseline);
    for (const field of f.fields) expect(baseline ?? {}).not.toHaveProperty(field);
    await f.store.document.redo();
    expect(startSettingsBlock(await f.bake())).toMatchObject({ StartMode: 'hmi', StartEnabled: true });
    expect(await f.patch({ StartMode: 'hmi' }, origin)).toMatchObject({ ok: true, value: { changed: false } });
    expect(f.store.document.opCount).toBe(1);
  });

  it('sharing-only and empty patches leave StartEnabled absent; an explicit false is respected', async () => {
    const f = await sceneSettingsStartFixture();
    expect(await f.patch({})).toMatchObject({ ok: true, value: { changed: false } });
    await f.patch({ ShareLockMode: 'planner' });
    expect(f.settings()).not.toHaveProperty('StartEnabled');
    await f.patch({ StartEnabled: false, StartMode: 'des' });
    expect(f.settings()).toMatchObject({ StartEnabled: false, StartMode: 'des' });
    await f.store.document.undo();
    expect(f.settings()).toEqual({ ShareLockMode: 'planner' });
    await f.store.document.undo();
    expect(f.settings()).toBeNull();
  });

  it('serializes concurrent patches and reads the predecessor inside the queue', async () => {
    const f = await sceneSettingsStartFixture();
    await f.registry.preload([SCENE_SETTINGS_PATCH_COMMAND]);
    await Promise.all([f.patch({ ShareLockMode: 'hmi' }), f.patch({ ShareLockMode: 'planner' })]);
    const ops = f.store.document.ops as SetRootComponentFieldOp[];
    expect(ops.map(op => [op.value, op.prev])).toEqual([['hmi', undefined], ['planner', 'hmi']]);
    await f.store.document.undo(); expect(f.settings()?.ShareLockMode).toBe('hmi');
    await f.store.document.undo(); expect(f.settings()).toBeNull();
  });

  it.each([
    { gridSizeMm: 100 }, { StartUnknown: true }, { ShareLockMode: 'editor' }, { StartMode: 'viewer' },
    { StartEnabled: 'true' }, { StartEnabled: null }, { StartSpeedFactor: 0.001 },
    { StartCameraFov: 5 }, { StartCameraOrthoHeight: 0.1 }, { StartSpeedFactor: Infinity },
    { StartCameraPosition: { x: 1, y: 2 } }, { StartGroups: {} }, { StartGroups: [false] },
    { StartGroups: [{ Visible: 'yes' }] }, { StartPanels: [{ Target: 'Cell/Target' }] },
    { StartMode: 'hmi', ShareLockMode: 'invalid' },
  ])('refuses the entire invalid patch %j before history or mutation', async fields => {
    const f = await sceneSettingsStartFixture();
    const before = structuredClone(f.viewer.currentModelRoot!.userData.realvirtual);
    expect(await f.patch(fields)).toMatchObject({ ok: false, reason: expect.any(String) });
    expect(f.store.document.opCount).toBe(0);
    expect(f.viewer.currentModelRoot!.userData.realvirtual).toEqual(before);
  });

  it('honours busy and restricted-view gates without authoring any defaults', async () => {
    const f = await sceneSettingsStartFixture();
    const busy = vi.spyOn(f.store, 'acceptsOps', 'get').mockReturnValue(false);
    expect(await f.patch({ StartMode: 'hmi' })).toMatchObject({ ok: false }); busy.mockRestore();
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try { expect(await f.patch({ StartMode: 'hmi' }, 'mcp')).toMatchObject({ ok: false }); }
    finally { release(); }
    expect(f.store.document.opCount).toBe(0);
  });
});
