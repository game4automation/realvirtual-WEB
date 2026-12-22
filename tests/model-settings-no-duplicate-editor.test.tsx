// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import ModelSettingsGroup from '../src/core/hmi/model-settings/ModelSettingsGroup';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { Object3D } from 'three';
import { loadFieldGroups } from '../src/core/hmi/rv-component-section';

afterEach(() => vi.restoreAllMocks());

describe('Model settings owns each root editor once (plan-2523 §9.2)', () => {
  it('removes grouped component sections from the root list, even for invalid stored fields', async () => {
    const f = await modelSettingsFixture({ controller: true });
    f.target.userData.realvirtual = {};
    f.root.userData.realvirtual.ConnectionMode = { StartMode: 'Simulation' };
    f.root.userData.realvirtual.SceneSettings = { fixedTimeStepHz: 60, physicsEnabled: 'invalid boolean', gridSizeMm: 'invalid number' };
    f.mount();
    const group = await screen.findByTestId('model-settings-group');
    for (const type of ['SceneSettings', 'ConnectionMode', 'WebStartLayout']) {
      expect(screen.queryByRole('button', { name: type })).toBeNull();
    }
    for (const label of ['Physics', 'Grid', 'Simulation at start', 'Start workspace', 'Start mode']) {
      expect(within(group).getAllByText(label)).toHaveLength(1);
    }
    const simulation = group.querySelector('[data-model-settings-entry="simulation"]') as HTMLElement;
    const layout = group.querySelector('[data-model-settings-entry="layout"]') as HTMLElement;
    expect(within(simulation).getByText('invalid boolean')).toBeTruthy();
    expect(within(simulation).queryByText(/invalid number/)).toBeNull();
    expect(within(layout).getByText(/invalid number/)).toBeTruthy();
    expect(within(layout).queryByText('invalid boolean')).toBeNull();
  });

  it('keeps ordinary component editors on child nodes', async () => {
    const f = await modelSettingsFixture({ controller: true });
    f.mount(f.viewer.registry!.getPathForNode(f.target)!);
    expect(screen.queryByTestId('model-settings-group')).toBeNull();
    expect(screen.getByRole('button', { name: 'ConnectionMode' })).toBeTruthy();
  });

  it('discards a root draft on selection change instead of transferring it to the next node', async () => {
    const f = await modelSettingsFixture();
    f.target.userData.realvirtual = { WebStartLayout: { SpeedFactor: 3 } };
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    f.mount(); await screen.findByTestId('model-settings-group');
    const oldInput = screen.getByRole('textbox', { name: 'SpeedFactor' }) as HTMLInputElement;
    fireEvent.focus(oldInput);
    fireEvent.change(oldInput, { target: { value: '2.' } });
    expect(oldInput.value).toBe('2.');
    expect(execute).not.toHaveBeenCalled();
    act(() => f.editor.selectNode(f.viewer.registry!.getPathForNode(f.target)!, true));
    expect(screen.queryByTestId('model-settings-group')).toBeNull();
    fireEvent.blur(oldInput);
    const nextInput = screen.getByRole('textbox', { name: 'SpeedFactor' }) as HTMLInputElement;
    expect(nextInput).not.toBe(oldInput); expect(nextInput.value).toBe('3');
    expect(f.target.userData.realvirtual.WebStartLayout.SpeedFactor).toBe(3);
    expect(execute).not.toHaveBeenCalled();
  });

  it('passes the fixed owner path and reports a command refusal at the field', async () => {
    const f = await modelSettingsFixture({ controller: true });
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true,
      value: { applied: {}, rejected: [{ field: 'StartMode', reason: 'Document is locked' }] } });
    f.mount(); await screen.findByTestId('model-settings-group');
    const mode = screen.getByRole('combobox', { name: 'StartMode' });
    fireEvent.mouseDown(mode); fireEvent.click(screen.getByRole('option', { name: 'PLC' }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith('component.setFields', {
      path: f.viewer.registry!.getPathForNode(f.target), type: 'ConnectionMode', props: JSON.stringify({ StartMode: 'PLC' }),
    }, expect.objectContaining({ viewer: f.viewer, origin: 'ui', isCurrent: expect.any(Function) })));
    expect(await screen.findByText('Document is locked')).toBeTruthy();
    expect(f.write).not.toHaveBeenCalled();
  });

  it('sends an owned field through fieldWriter and invalidates its dispatch guard when the group unmounts', async () => {
    const f = await modelSettingsFixture();
    let scope: (() => boolean) | undefined;
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation(async (_id, _args, opts) => {
      scope = opts.isCurrent; return { ok: false, reason: 'Document is locked', kind: 'disabled' };
    });
    const view = f.mount(); await screen.findByTestId('model-settings-group');
    await act(async () => { await loadFieldGroups(); });
    const step = await screen.findByRole('combobox', { name: 'Step rate' });
    fireEvent.mouseDown(step); fireEvent.click(screen.getByRole('option', { name: '250 Hz' }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith('scene.setFixedTimeStepHz', { hz: 250 },
      expect.objectContaining({ origin: 'ui', isCurrent: expect.any(Function) })));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Document is locked');
    expect(scope?.()).toBe(true);
    view.unmount(); expect(scope?.()).toBe(false);
  });

  it.each(['open-id', 'root-identity', 'edit-target'])('invalidates same-path drafts after a %s change', async change => {
    const f = await modelSettingsFixture();
    const view = render(<ModelSettingsGroup viewer={f.viewer} root={f.root} />);
    const oldInput = screen.getByRole('textbox', { name: 'SpeedFactor' }) as HTMLInputElement;
    fireEvent.change(oldInput, { target: { value: '2.' } });
    let root = f.root;
    if (change === 'open-id') Object.assign(f.viewer, { documentOpenId: 2 });
    if (change === 'root-identity') {
      root = new Object3D(); root.name = f.root.name; root.userData.realvirtual = { WebStartLayout: { SpeedFactor: 4 } };
      Object.assign(f.viewer, { currentModelRoot: root });
      f.viewer.registry!.registerNode(f.rootPath, root);
    }
    if (change === 'edit-target') act(() => setActiveEditTarget({ ...f.editTarget, documentKey: {} }));
    view.rerender(<ModelSettingsGroup viewer={f.viewer} root={root} />);
    const nextInput = screen.getByRole('textbox', { name: 'SpeedFactor' }) as HTMLInputElement;
    expect(nextInput).not.toBe(oldInput);
    expect(nextInput.value).toBe(change === 'root-identity' ? '4' : '1');
    fireEvent.blur(oldInput); expect(f.write).not.toHaveBeenCalled();
  });
});

it('gate off retains ordinary root component editors and all stored values', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  const f = await modelSettingsFixture();
  f.root.userData.realvirtual.SceneSettings = { fixedTimeStepHz: 90, physicsEnabled: true, gridSizeMm: 250 };
  const saved = JSON.stringify(f.root.userData.realvirtual);
  f.mount();
  expect(screen.queryByTestId('model-settings-group')).toBeNull();
  expect(screen.getByRole('button', { name: 'SceneSettings' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'WebStartLayout' })).toBeTruthy();
  expect(JSON.stringify(f.root.userData.realvirtual)).toBe(saved);
});
