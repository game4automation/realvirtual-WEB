// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { filterPlacementSceneSettings, legacySuppressGroundHint, resolveSuppressGround } from '../src/core/engine/rv-scene-settings-fields';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { visibleModelSettingsEntries } from '../src/core/hmi/model-settings/model-settings-entries';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SCENE_SETTINGS_PATCH_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { createTestViewer } from './helpers/create-test-viewer';
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import { arrayBuffer, sceneSettingsStartFixture, startSettingsBlock } from './helpers/scene-settings-start-fixture';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const effect = 'Takes effect the next time the document is opened';

describe('SceneSettings.SuppressGround (plan-2763)', () => {
  it('reads only boolean true from legacy hints and gives the dotted key precedence', () => {
    expect(legacySuppressGroundHint({ 'realvirtual.SuppressGround': true })).toBe(true);
    expect(legacySuppressGroundHint({ realvirtual: { SuppressGround: true } })).toBe(true);
    expect(legacySuppressGroundHint({ 'realvirtual.SuppressGround': false, realvirtual: { SuppressGround: true } })).toBe(false);
    expect(legacySuppressGroundHint({ realvirtual: { SuppressGround: 'true' } })).toBe(false);
    expect(legacySuppressGroundHint({})).toBe(false);
    expect(legacySuppressGroundHint(undefined)).toBe(false);
  });

  it.each([
    { field: true, hint: false, hidden: true },
    { field: false, hint: true, hidden: false },
    { field: undefined, hint: true, hidden: true },
    { field: undefined, hint: false, hidden: false },
  ])('resolves field=$field and hint=$hint on open and releases the floor on clear', async ({ field, hint, hidden }) => {
    const settings = field === undefined ? undefined : { SuppressGround: field };
    expect(resolveSuppressGround(settings, hint)).toBe(hidden);
    const realvirtual = { SceneSettings: settings, SuppressGround: hint || undefined };
    const gltf = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [], extras: { realvirtual } }] };
    const handle = await createTestViewer('webgl', { ground: true });
    const url = URL.createObjectURL(new Blob([JSON.stringify(gltf)], { type: 'model/gltf+json' }));
    try {
      await handle.viewer.loadModel(url);
      expect(handle.viewer.groundVisible).toBe(!hidden);
      handle.viewer.clearModel();
      expect(handle.viewer.groundVisible).toBe(true);
    } finally {
      URL.revokeObjectURL(url);
      handle.dispose();
    }
  });

  it('uses the hint for invalid stored values and rejects invalid writes', async () => {
    expect(resolveSuppressGround({ SuppressGround: 'false' }, true)).toBe(true);
    const f = await sceneSettingsStartFixture();
    expect(await f.patch({ SuppressGround: 'true' })).toMatchObject({ ok: false });
    expect(f.store.document.opCount).toBe(0);
  });

  it('preserves a hint-only file and handles the first edit in one undo step without enabling Start', async () => {
    const f = await sceneSettingsStartFixture({ SuppressGround: true });
    const bytes = await f.bake();
    const baseline = startSettingsBlock(bytes);
    expect(baseline ?? {}).not.toHaveProperty('SuppressGround');
    const handle = await createTestViewer('webgl', { ground: true });
    let saved: string | undefined;
    try {
      saved = URL.createObjectURL(new Blob([arrayBuffer(bytes)], { type: 'model/gltf-binary' }));
      await handle.viewer.loadModel(saved);
      expect(legacySuppressGroundHint(handle.viewer.currentModelRoot!.userData)).toBe(true);
      expect(handle.viewer.groundVisible).toBe(false);
    } finally {
      if (saved) URL.revokeObjectURL(saved);
      handle.dispose();
    }

    expect(await f.patch({ SuppressGround: false })).toMatchObject({ ok: true, value: { changed: true, message: effect } });
    expect(f.store.document.opCount).toBe(1);
    expect(f.settings()).toMatchObject({ SuppressGround: false });
    expect(f.settings()).not.toHaveProperty('StartEnabled');
    await f.store.document.undo();
    expect(startSettingsBlock(await f.bake())).toEqual(baseline);
    await f.store.document.redo();
    expect(startSettingsBlock(await f.bake())).toMatchObject({ SuppressGround: false });
  });

  it('reads the main root after replay and respects a saved true to false edit on reopen', async () => {
    const f = await sceneSettingsStartFixture({ SceneSettings: { SuppressGround: true } });
    await f.patch({ SuppressGround: false });
    const bytes = await f.bake();
    const handle = await createTestViewer('webgl', { ground: true });
    let base: string | undefined;
    let saved: string | undefined;
    try {
      base = URL.createObjectURL(new Blob([arrayBuffer(f.bytes)], { type: 'model/gltf-binary' }));
      saved = URL.createObjectURL(new Blob([arrayBuffer(bytes)], { type: 'model/gltf-binary' }));
      await handle.viewer.loadModel(base);
      expect(handle.viewer.groundVisible).toBe(false);
      await handle.viewer.loadModel(base, { rootComponents: materialise(f.store.document.ops).rootComponents });
      expect(handle.viewer.groundVisible).toBe(true);
      await handle.viewer.loadModel(saved);
      expect(getSceneSettings(handle.viewer.currentModelRoot!)?.SuppressGround).toBe(false);
      expect(handle.viewer.groundVisible).toBe(true);
    } finally {
      if (base) URL.revokeObjectURL(base);
      if (saved) URL.revokeObjectURL(saved);
      handle.dispose();
    }
  });

  it('removes the floor setting from placements only', () => {
    const rv = { SceneSettings: { SuppressGround: true, gridSizeMm: 125 } };
    expect(filterPlacementSceneSettings(rv)).toBe(true);
    expect(rv.SceneSettings).toEqual({ gridSizeMm: 125 });
  });

  it.each([
    { realvirtual: { SuppressGround: true }, visible: true },
    { realvirtual: { SuppressGround: true, SceneSettings: {} }, visible: true },
    { realvirtual: { SuppressGround: true, SceneSettings: { SuppressGround: 'false' } }, visible: true },
    { realvirtual: { SuppressGround: true, SceneSettings: { SuppressGround: false } }, visible: false },
    { realvirtual: { SuppressGround: true, SceneSettings: { SuppressGround: true } }, visible: false },
    { realvirtual: { SceneSettings: {} }, visible: false },
  ])('shows the legacy floor note in Scene only when needed for $realvirtual', async ({ realvirtual, visible }) => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode', 'sceneSettings.suppressGround']);
    const f = await modelSettingsFixture();
    f.root.userData.realvirtual = realvirtual;
    f.mount();
    const group = await screen.findByTestId('model-settings-group');
    const scene = within(group.querySelector<HTMLElement>('[data-model-settings-entry="scene"]')!);
    const note = scene.queryByText('This model hides the floor through a legacy hint until Hide floor is set.');
    expect(note !== null).toBe(visible);
  });

  it('gates Scene and writes Hide floor through the patch command even with a legacy start layout', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']);
    expect(visibleModelSettingsEntries().some(entry => entry.id === 'scene')).toBe(false);
    vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode', 'sceneSettings.suppressGround']);
    const f = await modelSettingsFixture();
    ensureSceneSettingsCommandsRegistered();
    await commandRegistry.preload([SCENE_SETTINGS_PATCH_COMMAND]);
    const execute = vi.spyOn(commandRegistry, 'execute');
    f.mount();
    const group = await screen.findByTestId('model-settings-group');
    const scene = within(group.querySelector<HTMLElement>('[data-model-settings-entry="scene"]')!);
    expect(scene.getByText(effect)).toBeTruthy();
    expect(await scene.findByText('Hide floor')).toBeTruthy();
    expect(getSceneSettings(f.root)).not.toHaveProperty('SuppressGround');
    fireEvent.click(await scene.findByRole('checkbox', { name: 'SuppressGround' }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith(SCENE_SETTINGS_PATCH_COMMAND,
      { fields: { SuppressGround: true } }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' })));
    await waitFor(() => expect(getSceneSettings(f.root)?.SuppressGround).toBe(true));
    expect(getSceneSettings(f.root)).not.toHaveProperty('StartEnabled');
  });
});
