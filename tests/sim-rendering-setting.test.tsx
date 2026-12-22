// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { SimulationTab } from '../src/core/hmi/settings/SimulationTab';
import { RenderingOffOverlay } from '../src/core/hmi/RenderingOffOverlay';
import { setRenderingMode, getSimRenderingSettings } from '../src/core/sim-rendering-settings-store';
import { setKeepSimulatingInBackground } from '../src/core/sim-background-settings-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { EventEmitter } from '../src/core/rv-events';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import type { RVViewer } from '../src/core/rv-viewer';
import { modeManagerDouble } from './fixtures/mode-manager-double';

afterEach(() => { cleanup(); setRenderingMode('full'); localStorage.removeItem('rv-sim-rendering-settings'); vi.restoreAllMocks(); });

function mount() {
  const viewer = Object.assign(new EventEmitter(), {
    loop: new SimulationLoop(), renderer: {}, simTime: 7641, modes: modeManagerDouble(),
  });
  render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer as unknown as RVViewer}>
    <SimulationTab /><RenderingOffOverlay />
  </RVViewerProvider></ThemeProvider>);
  return viewer;
}

async function select(label: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Rendering' }));
  fireEvent.click(await screen.findByRole('option', { name: label }));
}

describe('Rendering setting and Off overlay', () => {
  it('selects and persists via commands, shows telemetry with a click-through overlay, and resumes Full', async () => {
    setRenderingMode('full');
    const dispatch = vi.spyOn(commandRegistry, 'execute');
    mount();
    expect(screen.queryByTestId('rendering-off-overlay')).toBeNull();
    await select('Reduced (5 FPS)');
    await waitFor(() => expect(getSimRenderingSettings().renderingMode).toBe('reduced'));
    expect(dispatch).toHaveBeenCalledWith('sim.rendering.set', { mode: 'reduced' }, expect.objectContaining({ origin: 'ui' }));
    await select('Off');
    const overlay = await screen.findByTestId('rendering-off-overlay');
    expect(overlay.textContent).toContain('Rendering off — simulation running');
    expect(overlay.textContent).toContain('02:07:21');
    expect(overlay.textContent).toContain('real-time factor 0.00');
    expect(getComputedStyle(overlay).pointerEvents).toBe('none');
    expect(getComputedStyle(screen.getByRole('button', { name: 'Resume' })).pointerEvents).toBe('auto');
    expect(JSON.parse(localStorage.getItem('rv-sim-rendering-settings')!)).toEqual({ renderingMode: 'off' });
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.queryByTestId('rendering-off-overlay')).toBeNull());
    expect(getSimRenderingSettings().renderingMode).toBe('full');
    expect(screen.getByRole('combobox', { name: 'Rendering' }).textContent).toContain('Full');
  });

  it('shows a saved Off preference even with background simulation disabled and hides during XR', async () => {
    setKeepSimulatingInBackground(false); setRenderingMode('off');
    try {
      const viewer = mount();
      expect(screen.getByRole('combobox', { name: 'Rendering' }).textContent).toContain('Off');
      expect(screen.getByTestId('rendering-off-overlay')).toBeTruthy();
      act(() => viewer.emit('xr-session-start', undefined));
      expect(screen.queryByTestId('rendering-off-overlay')).toBeNull();
      act(() => viewer.emit('xr-session-end', undefined));
      expect(screen.getByTestId('rendering-off-overlay')).toBeTruthy();
      act(() => { viewer.simTime = 7642; });
      await waitFor(() => expect(screen.getByTestId('rendering-off-overlay').textContent).toContain('02:07:22'));
    } finally { setKeepSimulatingInBackground(true); }
  });
});
