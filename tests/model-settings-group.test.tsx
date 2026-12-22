// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import ModelSettingsGroup from '../src/core/hmi/model-settings/ModelSettingsGroup';
import { resolveMainConnectionMode } from '../src/core/engine/rv-connection-mode-resolve';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { registerPanelOpener } from '../src/core/hmi/panel-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { ensureWebStartLayoutCommandsRegistered } from '../src/core/hmi/web-start-layout-commands';
import type { WebOperatorPanelEntry } from '../src/core/engine/rv-web-operator-panel';

afterEach(() => vi.restoreAllMocks());

describe('Model settings (plan-2523 §9.1)', () => {
  it('shows entries 1-5, 7 and 8 in order, including absent fields without authoring defaults', async () => {
    const f = await modelSettingsFixture();
    const before = JSON.stringify(f.root.userData.realvirtual);
    const view = f.mount();
    const group = await screen.findByTestId('model-settings-group');
    expect(Array.from(group.querySelectorAll('[data-model-settings-entry]'), row => row.getAttribute('data-model-settings-entry')))
      .toEqual(['simulation', 'start', 'controller', 'layout', 'operator-panels', 'collision', 'robot-home-pose']);
    expect(within(group).getByText('Physics')).toBeTruthy();
    expect(within(group).getAllByText('Viewer default').length).toBeGreaterThan(0);
    expect(within(group).getByText('Grid')).toBeTruthy();
    expect(within(group).getByText('Library catalogues stored in this model (legacy)')).toBeTruthy();
    expect(within(group).getByText('Robots are saved in their home pose.')).toBeTruthy();
    expect(within(group).getByText('Not set — viewer defaults apply')).toBeTruthy();
    expect(within(group).queryByRole('button', { name: 'Add Controller' })).toBeNull();
    expect(view.container.querySelector('[data-model-settings-entry="layout"] input')).toBeNull();
    expect(JSON.stringify(f.root.userData.realvirtual)).toBe(before);
    expect(f.write).not.toHaveBeenCalled();
  });

  it('shows Viewer default without an alert when physicsEnabled is absent', async () => {
    const f = await modelSettingsFixture();
    expect(f.root.userData.realvirtual.SceneSettings).not.toHaveProperty('physicsEnabled');
    f.mount();
    const group = await screen.findByTestId('model-settings-group');
    const simulation = group.querySelector<HTMLElement>('[data-model-settings-entry="simulation"]')!;
    expect(within(simulation).getByRole('combobox', { name: 'physicsEnabled' }).textContent).toBe('Viewer default');
    expect(within(simulation).queryByRole('alert')).toBeNull();
    expect(f.root.userData.realvirtual.SceneSettings).not.toHaveProperty('physicsEnabled');
    expect(f.write).not.toHaveBeenCalled();
  });

  it('keeps the alert for a stored non-boolean physicsEnabled value', async () => {
    const f = await modelSettingsFixture();
    f.root.userData.realvirtual.SceneSettings.physicsEnabled = 'yes';
    f.mount();
    const group = await screen.findByTestId('model-settings-group');
    const simulation = group.querySelector<HTMLElement>('[data-model-settings-entry="simulation"]')!;
    expect(within(simulation).getByRole('combobox', { name: 'physicsEnabled' }).textContent).toBe('yes');
    expect(within(simulation).getByRole('alert').textContent).toBe('Expected boolean');
    expect(f.root.userData.realvirtual.SceneSettings.physicsEnabled).toBe('yes');
    expect(f.write).not.toHaveBeenCalled();
  });

  it('offers Add only with the target capability, through editor.addComponent', async () => {
    const f = await modelSettingsFixture({ addable: true });
    const impl = { enabled: () => true as const, run: vi.fn((_ctx: unknown, _args: unknown) => undefined),
      resolveArgs: (_ctx: unknown, args: unknown) => args };
    const previous = commandRegistry.get('editor.addComponent');
    const off = commandRegistry.register({ id: 'editor.addComponent', label: 'Add component', scope: 'none',
      readOnly: false, available: true, unavailableReason: '', argsSchema: { path: 'string', type: 'string' },
      eagerImpl: impl, impl: async () => impl });
    try {
      f.mount();
      const button = await screen.findByRole('button', { name: 'Add Controller' });
      await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
      fireEvent.click(button);
      await waitFor(() => expect(impl.run).toHaveBeenCalled());
      expect(impl.run.mock.calls[0][1]).toEqual({ path: f.rootPath, type: 'ConnectionMode' });
      expect(f.editTarget.addComponent).not.toHaveBeenCalled();
    } finally { off(); if (previous) commandRegistry.register(previous); }
  });

  it('shows schema and viewer defaults when the complete SceneSettings block is absent', async () => {
    const f = await modelSettingsFixture();
    delete f.root.userData.realvirtual.SceneSettings;
    f.mount();
    const group = await screen.findByTestId('model-settings-group');
    expect(within(group).getByText('Grid')).toBeTruthy();
    expect(within(group).getByText('500 mm')).toBeTruthy();
    expect(within(group).getByText('Physics')).toBeTruthy();
    expect(f.root.userData.realvirtual.SceneSettings).toBeUndefined();
    expect(f.write).not.toHaveBeenCalled();
  });

  it.each(['child', 'placement'])('has no group at a %s root/node', async kind => {
    const f = await modelSettingsFixture();
    if (kind === 'placement') f.target.userData.realvirtual = { LayoutObject: { Locked: true },
      AssetReference: { assetId: 'placed-model' }, SceneSettings: { fixedTimeStepHz: 250 } };
    f.mount(f.viewer.registry!.getPathForNode(f.target)!);
    expect(screen.queryByTestId('model-settings-group')).toBeNull();
    // Also exercise the group's own identity guard independently of its inspector host.
    render(<ModelSettingsGroup viewer={f.viewer} root={f.target} />);
    expect(screen.queryByTestId('model-settings-group')).toBeNull();
  });

  it('finds a controller on a main-model child, names its owner and skips placements', async () => {
    const f = await modelSettingsFixture({ controller: true });
    f.owner.userData.realvirtual = { AssetReference: { assetId: 'placed-model' }, ConnectionMode: { StartMode: 'PLC' } };
    expect(resolveMainConnectionMode(f.viewer)?.node).toBe(f.target);
    f.mount();
    const group = await screen.findByTestId('model-settings-group');
    const controller = group.querySelector('[data-model-settings-entry="controller"]')!;
    expect(within(controller as HTMLElement).getByText(f.target.name)).toBeTruthy();
    expect(within(controller as HTMLElement).queryByText('Not set — viewer defaults apply')).toBeNull();
  });

  it('captures camera only and offers no whole-layout capture/apply actions', async () => {
    const f = await modelSettingsFixture();
    ensureWebStartLayoutCommandsRegistered();
    await commandRegistry.preload(['layout.capture']);
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    f.mount();
    const button = await screen.findByRole('button', { name: 'Use current view' });
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
    fireEvent.click(button);
    expect(execute).toHaveBeenCalledWith('layout.capture', { path: f.rootPath, parts: ['camera'] }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    expect(screen.queryByRole('button', { name: /Preview|Apply now|Capture current layout/ })).toBeNull();
  });

  it('uses readOnlyLive in restricted view, also for custom renderers and add/capture controls', async () => {
    const f = await modelSettingsFixture({ addable: true, controller: true });
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try {
      f.mount();
      const group = await screen.findByTestId('model-settings-group');
      expect(group.querySelector('input, textarea, select')).toBeNull();
      expect(within(group).queryByRole('combobox')).toBeNull();
      expect(within(group).queryByRole('button', { name: /Add|Use current view|Move to SceneSettings|Manage project/ })).toBeNull();
      expect(within(group).getByText('Physics')).toBeTruthy();
      expect(f.write).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it('subscribes to panel entries, opens via command, selects in the hierarchy and unsubscribes', async () => {
    const f = await modelSettingsFixture();
    const view = f.mount(); await screen.findByTestId('model-settings-group');
    const panel = { nodePath: f.viewer.registry!.getPathForNode(f.target)!, panelId: 'cell-panel', title: 'Cell panel',
      component: { node: f.target } } as WebOperatorPanelEntry;
    const off = registerPanelOpener('operator-panel', { title: 'Operator panel', setOpen: () => {} });
    ensureUiPanelCommandsRegistered(); await commandRegistry.preload(['ui.panel.open']);
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    try {
      act(() => f.setPanels([panel]));
      expect(screen.getByText('Operator panels (1)')).toBeTruthy();
      const button = screen.getByRole('button', { name: 'Open Cell panel' });
      await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
      fireEvent.click(button);
      expect(execute).toHaveBeenCalledWith('ui.panel.open', { panelId: 'operator-panel',
        target: f.viewer.registry!.getAddressForNode(f.target) }, expect.objectContaining({ origin: 'ui' }));
      const select = vi.spyOn(f.editor, 'selectAndReveal');
      fireEvent.click(screen.getByRole('button', { name: 'Select Cell panel' }));
      expect(select).toHaveBeenCalledWith(panel.nodePath, true);
      view.unmount(); expect(f.unsubscribe).toHaveBeenCalled(); expect(f.panelListeners.size).toBe(0);
    } finally { off(); }
  });
});
