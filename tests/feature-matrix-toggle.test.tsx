// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FeatureMatrixPanel } from '../../realvirtual-WebViewer-Private~/src/plugins/feature-matrix/feature-matrix-plugin';
import { createFeatureMatrixViewerHarness } from './helpers/feature-matrix-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineMUDataFeature } from '../src/features/mu-data.register';
import { defineLoadStackFeature } from '../src/features/load-stack.register';

const STORAGE_KEY = 'rv-feature-matrix-view-v2';

beforeEach(() => localStorage.removeItem(STORAGE_KEY));
afterEach(() => {
  cleanup();
  localStorage.removeItem(STORAGE_KEY);
});

function rowFor(id: string): HTMLElement {
  const row = screen.getByText(id).closest('tr');
  if (!row) throw new Error(`Missing row for ${id}`);
  return row;
}

describe('feature matrix user toggles', () => {
  // RED at 9350a2eb1: on-demand rows never render a switch or publish the opt-in.
  it('switches pending plugin intent by its declared identity and distinguishes on demand from off', async () => {
    const harness = createFeatureMatrixViewerHarness([
      { id: 'hmi', label: 'HMI' }, { id: 'planner', label: 'Planner' },
    ]);
    const loader = new FeatureLoader(harness.viewer);
    Object.assign(harness.viewer, { features: loader });
    let imports = 0;
    loader.define({
      id: 'lazy-feature', label: 'Lazy', origin: 'community', activation: ['mode:planner'],
      plugin: { id: 'lazy-runtime', userToggle: true },
      load: async () => { imports++; return { activate() {} }; },
    });
    render(<FeatureMatrixPanel viewer={harness.viewer} />);
    const row = within(rowFor('lazy-feature'));
    expect(row.getByText('on demand')).toBeTruthy();
    expect(row.queryByText('switched off')).toBeNull();
    expect(getComputedStyle(rowFor('lazy-feature')).opacity).toBe('1');
    const modeCells = row.getAllByRole('cell');
    expect(modeCells[modeCells.length - 1].textContent).toContain('\u2713');
    fireEvent.click(row.getByRole('switch', { name: 'lazy-feature switch off' }));
    await waitFor(() => {
      expect(row.getByText('switched off')).toBeTruthy();
      expect((row.getByRole('switch', { name: 'lazy-feature switch on' }) as HTMLInputElement).checked).toBe(false);
    });
    expect(harness.userToggleCalls).toEqual([{ id: 'lazy-runtime', enabled: false }]);
    expect(modeCells[modeCells.length - 1].textContent).toContain('\u2713');
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(row.getByText('on demand')).toBeTruthy());
    expect(harness.viewer.isPluginUserDisabled('lazy-runtime')).toBe(false);
    expect(imports).toBe(0);
  });

  // RED at 9350a2eb1: no declared policy or plugin-identity guard reaches the UI.
  it('keeps unspecified policies information-only and locks protected or core pending plugins', () => {
    const harness = createFeatureMatrixViewerHarness();
    const loader = new FeatureLoader(harness.viewer);
    Object.assign(harness.viewer, { features: loader });
    const load = async () => ({ activate() {} });
    defineMUDataFeature(loader);
    defineLoadStackFeature(loader);
    loader.define({
      id: 'policy-off', label: 'Info', origin: 'community', activation: ['component:Fake'],
      plugin: { id: 'info-runtime', userToggle: false }, load,
    });
    loader.define({
      id: 'protected-feature', label: 'Protected', origin: 'internal', activation: ['component:Fake'],
      plugin: { id: 'asset-editor', userToggle: true }, load,
    });
    loader.define({
      id: 'core-feature', label: 'Core', origin: 'community', activation: ['component:Fake'],
      plugin: { id: 'core-runtime', userToggle: true, core: true }, load,
    });
    render(<FeatureMatrixPanel viewer={harness.viewer} />);
    for (const id of ['mu-data', 'load-stack', 'policy-off']) {
      expect(within(rowFor(id)).queryByRole('switch')).toBeNull();
    }
    for (const id of ['protected-feature', 'core-feature']) {
      const row = within(rowFor(id));
      const input = row.getByRole('switch') as HTMLInputElement;
      expect(input.disabled).toBe(true);
      expect(row.getByLabelText('Protected')).toBeTruthy();
      fireEvent.click(input);
    }
    expect(harness.userToggleCalls).toEqual([]);
  });

  it('delegates to the viewer and follows plugins-changed instead of local switch state', async () => {
    const harness = createFeatureMatrixViewerHarness();
    harness.addPlugin({ id: 'project-tool' }, 'project');
    render(<FeatureMatrixPanel viewer={harness.viewer} />);

    const switchInput = within(rowFor('project-tool')).getByRole('switch', { name: 'project-tool switch off' });
    expect((switchInput as HTMLInputElement).checked).toBe(true);
    fireEvent.click(switchInput);

    expect(harness.userToggleCalls).toEqual([{ id: 'project-tool', enabled: false }]);
    await waitFor(() => {
      expect((within(rowFor('project-tool')).getByRole('switch', {
        name: 'project-tool switch on',
      }) as HTMLInputElement).checked).toBe(false);
      expect(within(rowFor('project-tool')).getByText('switched off')).toBeTruthy();
    });

    harness.setPluginUserEnabled('project-tool', true);
    await waitFor(() => {
      const input = within(rowFor('project-tool')).getByRole('switch', {
        name: 'project-tool switch off',
      }) as HTMLInputElement;
      expect(input.checked).toBe(true);
    });
  });

  it('guards feature-matrix and asset-editor with disabled switches and lock indicators', () => {
    const harness = createFeatureMatrixViewerHarness();
    harness.addPlugin({ id: 'feature-matrix', core: true }, 'internal');
    harness.addPlugin({ id: 'asset-editor' }, 'internal');
    render(<FeatureMatrixPanel viewer={harness.viewer} />);

    for (const id of ['feature-matrix', 'asset-editor']) {
      const row = within(rowFor(id));
      expect((row.getByRole('switch', { name: `${id} switch off` }) as HTMLInputElement).disabled).toBe(true);
      expect(row.getByLabelText('Protected').getAttribute('tabindex')).toBe('0');
      fireEvent.click(row.getByRole('switch', { name: `${id} switch off` }));
    }
    expect(harness.userToggleCalls).toEqual([]);
  });

  it('stays consistent after twenty rapid toggles', async () => {
    const harness = createFeatureMatrixViewerHarness();
    harness.addPlugin({ id: 'rapid' }, 'project');
    render(<FeatureMatrixPanel viewer={harness.viewer} />);

    for (let index = 0; index < 20; index++) {
      const action = index % 2 === 0 ? 'switch off' : 'switch on';
      fireEvent.click(within(rowFor('rapid')).getByRole('switch', { name: `rapid ${action}` }));
    }

    await waitFor(() => {
      const input = within(rowFor('rapid')).getByRole('switch', {
        name: 'rapid switch off',
      }) as HTMLInputElement;
      expect(input.checked).toBe(true);
    });
    expect(harness.userToggleCalls).toHaveLength(20);
    expect(harness.viewer.isPluginUserDisabled('rapid')).toBe(false);
  });

  it('shows user intent separately from the effective out-of-mode state', () => {
    const harness = createFeatureMatrixViewerHarness([
      { id: 'hmi', label: 'HMI' },
      { id: 'planner', label: 'Planner' },
    ], 'hmi');
    harness.addPlugin({ id: 'planner-only', modes: ['planner'] }, 'project');
    render(<FeatureMatrixPanel viewer={harness.viewer} />);

    const row = rowFor('planner-only');
    expect((within(row).getByRole('switch', {
      name: 'planner-only switch off',
    }) as HTMLInputElement).checked).toBe(true);
    expect(within(row).getByText('not in this mode')).toBeTruthy();
    expect(getComputedStyle(row).opacity).toBe('0.62');
  });
});
