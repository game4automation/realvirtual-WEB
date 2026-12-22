// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SCENE_SETTINGS_PATCH_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { fieldWriteArguments } from '../src/core/hmi/rv-field-write-arguments';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { startComponents } from './helpers/start-layout-coexistence-fixture';

vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode', 'share.modeLock']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode', 'share.modeLock']));
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const f = await modelSettingsFixture();
  delete f.root.userData.realvirtual.WebStartLayout;
  ensureSceneSettingsCommandsRegistered();
  await commandRegistry.preload([SCENE_SETTINGS_PATCH_COMMAND]);
  const execute = vi.spyOn(commandRegistry, 'execute');
  f.mount();
  await screen.findByTestId('model-settings-group');
  return { ...f, execute };
}

describe('Model Settings field-map adapter (plan-2563 R2-1)', () => {
  it('preserves scalar argument mappings and declares field-map arguments explicitly', () => {
    expect(fieldWriteArguments('hz', 'fixedTimeStepHz', 250)).toEqual({ hz: 250 });
    expect(fieldWriteArguments({ argument: 'fields', shape: 'field-map' }, 'StartUseCamera', true))
      .toEqual({ fields: { StartUseCamera: true } });
  });

  it('commits a Boolean through the actual new-model row, without Add or legacy writes', async () => {
    const f = await fixture();
    expect(screen.queryByRole('button', { name: 'Add Start' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Use current view' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Move to SceneSettings' })).toBeNull();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'StartUseCamera' }));
    await waitFor(() => expect(f.execute).toHaveBeenCalledWith(SCENE_SETTINGS_PATCH_COMMAND,
      { fields: { StartUseCamera: true } }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' })));
    await waitFor(() => expect(f.doc.document.opCount).toBe(1));
    expect(getSceneSettings(f.root)).toMatchObject({ StartUseCamera: true, StartEnabled: true });
    expect(f.root.userData.realvirtual.WebStartLayout).toBeUndefined();
    expect(f.write).not.toHaveBeenCalled();
    await act(async () => { await f.doc.undo(); });
    expect(getSceneSettings(f.root)).not.toHaveProperty('StartEnabled');
  });

  it('commits enum, camera vector and struct list with their field keys intact', async () => {
    const f = await fixture();
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'StartMode' }));
    fireEvent.click(await screen.findByRole('option', { name: 'hmi' }));
    await waitFor(() => expect(f.doc.document.opCount).toBe(1));
    expect(f.execute).toHaveBeenCalledWith(SCENE_SETTINGS_PATCH_COMMAND, { fields: { StartMode: 'hmi' } }, expect.anything());
    const input = screen.getByRole('textbox', { name: 'StartCameraPosition x' });
    fireEvent.change(input, { target: { value: '1234' } }); fireEvent.blur(input);
    await waitFor(() => expect(f.execute).toHaveBeenCalledWith(SCENE_SETTINGS_PATCH_COMMAND,
      { fields: { StartCameraPosition: { x: 1234, y: 0, z: 0 } } }, expect.anything()));
    await waitFor(() => expect(f.doc.document.opCount).toBe(2));
    const start = screen.getByTestId('model-settings-group').querySelector<HTMLElement>('[data-model-settings-entry="start"]')!;
    fireEvent.click((await within(start).findAllByTestId('struct-add'))[0]);
    await waitFor(() => expect(f.doc.document.opCount).toBe(3));
    const panels = getSceneSettings(f.root)?.StartPanels;
    expect(panels).toHaveLength(1);
    expect(f.execute).toHaveBeenCalledWith(SCENE_SETTINGS_PATCH_COMMAND, { fields: { StartPanels: panels } }, expect.anything());
    expect(f.execute.mock.calls.some(([id]) => id === 'component.setFields')).toBe(false);
  });

  it('shows clear Sharing choices, writes the canonical enum and leaves StartEnabled absent', async () => {
    const f = await fixture();
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'ShareLockMode' }));
    expect(await screen.findByRole('option', { name: 'No workspace lock' })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: 'Commissioning' }));
    await waitFor(() => expect(f.doc.document.opCount).toBe(1));
    expect(getSceneSettings(f.root)?.ShareLockMode).toBe('commissioning');
    expect(getSceneSettings(f.root)).not.toHaveProperty('StartEnabled');
  });

  it('edits the active legacy block through component.setFields without a legacy notice or move button', async () => {
    const f = await modelSettingsFixture();
    const legacy = { ...f.root.userData.realvirtual.WebStartLayout, Future: { keep: [1, 2] } };
    f.root.userData.realvirtual.WebStartLayout = structuredClone(legacy);
    ensureSceneSettingsCommandsRegistered();
    ensureComponentCommandsRegistered();
    // The legacy row writes through component.setFields, a lazy command: load it before the
    // edit so the dispatch runs in the blur's tick instead of racing the module import.
    await commandRegistry.preload(['component.setFields']);
    const execute = vi.spyOn(commandRegistry, 'execute');
    f.mount();
    const input = await screen.findByRole('textbox', { name: 'SpeedFactor' });
    expect(input).toHaveProperty('value', '1');
    expect(screen.queryByText(/Legacy.*WebStartLayout/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Move to SceneSettings' })).toBeNull();
    fireEvent.change(input, { target: { value: '2' } }); fireEvent.blur(input);
    // Await the dispatched command itself, not a wall clock: under suite load the
    // component.setFields promise settles later than waitFor's default window.
    await waitFor(() => expect(execute).toHaveBeenCalledWith('component.setFields', expect.anything(), expect.anything()));
    await Promise.all(execute.mock.results.map(r => r.value));
    expect(f.doc.document.opCount).toBe(1);
    expect(execute).toHaveBeenCalledWith('component.setFields',
      { path: f.rootPath, type: 'WebStartLayout', props: JSON.stringify({ SpeedFactor: 2 }) },
      expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    expect(execute.mock.calls.some(([id]) => id === SCENE_SETTINGS_PATCH_COMMAND)).toBe(false);
    expect(f.root.userData.realvirtual.WebStartLayout).toEqual({ ...legacy, SpeedFactor: 2 });
    expect(getSceneSettings(f.root)).not.toHaveProperty('StartEnabled');
    expect(getSceneSettings(f.root)).not.toHaveProperty('StartSpeedFactor');
    expect(f.write).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Move to SceneSettings' })).toBeNull();
    await act(async () => { await f.doc.undo(); });
    expect(f.root.userData.realvirtual.WebStartLayout).toEqual(legacy);
    expect(await screen.findByRole('textbox', { name: 'SpeedFactor' })).toHaveProperty('value', '1');
    expect(screen.queryByText(/Legacy.*WebStartLayout/)).toBeNull();
    await act(async () => { await f.doc.redo(); });
    expect(f.root.userData.realvirtual.WebStartLayout).toEqual({ ...legacy, SpeedFactor: 2 });
    expect(screen.queryByRole('button', { name: 'Move to SceneSettings' })).toBeNull();
    const saved = startComponents(await exportAssetGlb(f.root, 'Cell'));
    expect(saved.WebStartLayout).toEqual({ ...legacy, SpeedFactor: 2 });
    expect(saved.SceneSettings).not.toHaveProperty('StartEnabled');
    expect(saved.SceneSettings).not.toHaveProperty('StartSpeedFactor');
  });

  it.each([true, false])('keeps legacy authoring values and selects the entire SceneSettings block when StartEnabled=%s is present', async enabled => {
    const f = await modelSettingsFixture();
    f.root.userData.realvirtual.SceneSettings.StartMode = 'planner';
    const view = f.mount();
    expect(await screen.findByRole('textbox', { name: 'SpeedFactor' })).toHaveProperty('value', '1');
    expect(screen.queryByText(/Legacy.*WebStartLayout/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Move to SceneSettings' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'StartMode' })).toBeNull();
    view.unmount();
    f.root.userData.realvirtual.SceneSettings.StartEnabled = enabled;
    f.mount();
    expect(screen.queryByText('Legacy — WebStartLayout')).toBeNull();
    expect(await screen.findByRole('combobox', { name: 'StartMode' })).toHaveProperty('textContent', 'planner');
    expect(screen.queryByRole('button', { name: 'Move to SceneSettings' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'SpeedFactor' })).toBeNull();
  });
});
