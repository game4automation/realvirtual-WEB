// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { plannerGridFixture } from './helpers/planner-grid-fixture';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import { scenePhysicsFixture, reloadPhysics, physicsBlock } from './helpers/scene-physics-fixture';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SET_PHYSICS_ENABLED_COMMAND, PHYSICS_ENABLED_EFFECT } from '../src/core/hmi/scene-settings-commands';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import ModelSettingsGroup from '../src/core/hmi/model-settings/ModelSettingsGroup';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { loadAssetGlbExporter } from '../src/core/editor/rv-asset-glb-export-loader';

afterEach(() => vi.restoreAllMocks());

describe('Model settings grid commit (plan-2523 §9.12)', () => {
  it('the standard grid editor dispatches planner.setGridSize; generic setFields stays refused', async () => {
    const ui = await modelSettingsFixture();
    const f = await plannerGridFixture(750);
    const editor = new RvExtrasEditorPlugin();
    vi.spyOn(f.viewer, 'getPlugin').mockImplementation(id => id === 'rv-extras-editor' ? editor as never
      : id === 'layout-planner' ? f.host as never : undefined);
    Object.assign(f.viewer, { webOperatorPanels: ui.viewer.webOperatorPanels });
    ensurePlannerCommandsRegistered();
    await commandRegistry.preload(['planner.setGridSize']);
    const execute = vi.spyOn(commandRegistry, 'execute');
    render(<RVViewerProvider value={f.viewer}><ModelSettingsGroup viewer={f.viewer} root={f.viewer.currentModelRoot!} /></RVViewerProvider>);
    const input = await screen.findByRole('textbox', { name: 'gridSizeMm' });
    fireEvent.change(input, { target: { value: '250' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(execute).toHaveBeenCalledWith('planner.setGridSize', { value: 250 },
      expect.objectContaining({ viewer: f.viewer, origin: 'ui' })));
    await waitFor(() => expect(f.store.document.opCount).toBe(1));
    expect(f.gridValue()).toBe(250);
    expect(f.layout.gridSizeMm).toBe(250);
    expect(execute.mock.calls.some(([id]) => id === 'component.setFields')).toBe(false);
    ensureComponentCommandsRegistered(f.registry);
    const path = f.viewer.registry!.getPathForNode(f.viewer.currentModelRoot!)!;
    expect(await f.registry.execute('component.setFields', { path, type: 'SceneSettings', props: JSON.stringify({ gridSizeMm: 125 }) },
      { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: true, value: { rejected: [{ field: 'gridSizeMm',
        reason: 'Field "gridSizeMm" is set with the command planner.setGridSize' }] } });
    expect(f.store.document.opCount).toBe(1);
    await act(async () => { await f.store.document.undo(); });
    expect(f.gridValue()).toBe(750);
    expect(f.layout.gridSizeMm).toBe(750);
  });

  it('outside the planner Grid is read-only with its hint', async () => {
    const f = await modelSettingsFixture();
    f.mount();
    expect(await screen.findByText('Edit in the planner')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'gridSizeMm' })).toBeNull();
    expect(f.doc.document.opCount).toBe(0);
  });
});

async function choosePhysics(label: string) {
  const select = await screen.findByRole('combobox', { name: 'physicsEnabled' });
  fireEvent.mouseDown(select);
  fireEvent.click(await screen.findByRole('option', { name: label }));
}

describe('Model settings physics commit (plan-2523 §9.12)', () => {
  it.each([['On', true], ['Off', false], ['Viewer default', null]] as const)(
    '%s reaches the field owner with %s, through the real row and registry', async (label, value) => {
      const f = await modelSettingsFixture();
      if (value === null) f.root.userData.realvirtual.SceneSettings.physicsEnabled = true;
      ensureSceneSettingsCommandsRegistered();
      await commandRegistry.preload([SET_PHYSICS_ENABLED_COMMAND]);
      const execute = vi.spyOn(commandRegistry, 'execute');
      f.mount();
      // Visible before opening the editor or committing an authored value.
      expect(await screen.findByText(PHYSICS_ENABLED_EFFECT)).toBeTruthy();
      await choosePhysics(label);
      await waitFor(() => expect(execute).toHaveBeenCalledWith(SET_PHYSICS_ENABLED_COMMAND, { value },
        expect.objectContaining({ viewer: f.viewer, origin: 'ui' })));
      await waitFor(() => expect(f.doc.document.opCount).toBe(1));
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'physicsEnabled' }).textContent).toBe(label));
      expect(getSceneSettings(f.root)?.physicsEnabled).toBe(value ?? undefined);
      expect(execute.mock.calls.some(([id]) => id === 'component.setFields')).toBe(false);
      expect(f.write).not.toHaveBeenCalled();
      await act(async () => { await f.doc.undo(); });
      expect(getSceneSettings(f.root)?.physicsEnabled).toBe(value === null ? true : undefined);
      expect(screen.getByRole('combobox', { name: 'physicsEnabled' }).textContent).toBe(value === null ? 'On' : 'Viewer default');
      await act(async () => { await f.doc.redo(); });
      expect(getSceneSettings(f.root)?.physicsEnabled).toBe(value ?? undefined);
      expect(screen.getByRole('combobox', { name: 'physicsEnabled' }).textContent).toBe(label);
    },
  );

  it.each([true, false] as const)(
    'stored %s → opposite through the group → editor handback → undo → save/reload restores the boolean basis', async initial => {
      const ui = await modelSettingsFixture();
      const f = await scenePhysicsFixture(initial);
      Object.assign(f.viewer, { documentOpenId: 1, webOperatorPanels: ui.viewer.webOperatorPanels,
        modes: modeManagerDouble({ activeMode: 'planner' }) });
      ensureSceneSettingsCommandsRegistered();
      await commandRegistry.preload([SET_PHYSICS_ENABLED_COMMAND]);
      const view = render(<RVViewerProvider value={f.viewer}>
        <ModelSettingsGroup viewer={f.viewer} root={f.viewer.currentModelRoot!} />
      </RVViewerProvider>);
      await choosePhysics(initial ? 'Off' : 'On');
      await waitFor(() => expect(f.store.document.opCount).toBe(1));
      expect(f.value()).toBe(!initial);
      view.unmount();
      // Use the actual asset exporter: handback bytes already contain the edit.
      const exporter = await loadAssetGlbExporter();
      const exported = await exporter.exportAssetGlb(f.viewer.currentModelRoot!, 'Plant');
      expect(getSceneSettings((await reloadPhysics(exported)).root)?.physicsEnabled).toBe(!initial);
      await f.handback(new Uint8Array(exported));
      await f.store.document.undo();
      expect(f.value()).toBe(initial);
      const saved = await f.bake();
      expect(physicsBlock(saved)?.physicsEnabled).toBe(initial);
      expect(getSceneSettings((await reloadPhysics(saved)).root)?.physicsEnabled).toBe(initial);
      await f.store.document.redo();
      expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.physicsEnabled).toBe(!initial);
    },
  );

  it('shows the command refusal beside Physics when the asset document is locked', async () => {
    const f = await modelSettingsFixture();
    ensureSceneSettingsCommandsRegistered(); await commandRegistry.preload([SET_PHYSICS_ENABLED_COMMAND]);
    f.mount();
    const lock = f.doc.tryLock('test-run')!;
    try {
      await choosePhysics('On');
      expect(await screen.findByText(/Setting model physics.*locked|Setting model physics.*test run/i)).toBeTruthy();
      expect(f.doc.document.opCount).toBe(0);
      expect(getSceneSettings(f.root)?.physicsEnabled).toBeUndefined();
    } finally { f.doc.unlock(lock); }
  });

  it('keeps Physics read-only in restricted view, without authoring a default', async () => {
    const f = await modelSettingsFixture();
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try {
      f.mount();
      expect(await screen.findByText('Physics')).toBeTruthy();
      expect(screen.queryByRole('combobox', { name: 'physicsEnabled' })).toBeNull();
      expect(getSceneSettings(f.root)?.physicsEnabled).toBeUndefined();
      expect(f.doc.document.opCount).toBe(0); expect(f.write).not.toHaveBeenCalled();
    } finally { release(); }
  });
});
