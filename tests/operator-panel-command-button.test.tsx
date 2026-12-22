// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * operator-panel-command-button.test.tsx — plan-2319 Phase 1 (F1): a panel
 * button with `command` runs a registered command once per press, is locked
 * with the command's reason, and does not depend on the panel's signals.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { ConnectionModeController } from '../src/core/engine/rv-connection-mode';
import { OperatorPanel, OperatorPanelController, type OperatorPanelConfig } from '../src/core/hmi/operator-devices';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { acquireRunLease } from '../src/core/hmi/rv-run-lease';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

const CONFIG: OperatorPanelConfig = {
  version: 1, id: 'cmd-panel', title: 'Cell', columns: 3,
  buttons: [
    { label: 'Start', capColor: 'green', signal: 'S_Start', row: 1, col: 1 },
    { label: 'Reset', capColor: 'white', command: 'sim.reset', row: 2, col: 2 },
  ],
  selectors: [], estops: [], stackLight: [],
  status: [{ kind: 'idle', tone: 'neutral', text: 'READY' }],
};

/** `ready` is false: the signal the panel needs does not exist in the store. */
function show(config: OperatorPanelConfig, resetSimulation: () => void) {
  const store = new SignalStore();
  let state: 'Connected' | 'Disconnected' = 'Disconnected';
  const mode = new ConnectionModeController({
    get connectionState() { return state; },
    setConnectionState: (s: 'Connected' | 'Disconnected') => { state = s; },
  });
  const panel = new OperatorPanelController(config);
  const viewer = { signalStore: store, connectionMode: mode, getPlugin: () => undefined, resetSimulation };
  panel.start(viewer as never);
  render(
    <ThemeProvider theme={rvDarkTheme}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <OperatorPanel viewer={viewer as any} panelId={config.id} source={panel} title="Cell" />
    </ThemeProvider>,
  );
  return { store, panel };
}

afterEach(() => cleanup());

describe('plan-2319 — operator panel command button', () => {
  it('renders the button and runs sim.reset exactly once per press, origin ui, with ready=false', async () => {
    const resetSimulation = vi.fn();
    const seen: string[] = [];
    const off = commandRegistry.onExecuted((e) => { if (e.id === 'sim.reset') seen.push(e.origin); });
    const { panel } = show(CONFIG, resetSimulation);
    expect(panel.getSnapshot().ready).toBe(false);

    const btn = await screen.findByRole('button', { name: 'Reset' });
    await vi.waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.pointerDown(btn);
      fireEvent.pointerUp(btn);
    });
    await vi.waitFor(() => expect(resetSimulation).toHaveBeenCalledTimes(1));
    expect(seen).toEqual(['ui']);
    off();
  });

  it('is disabled with the command reason while an experiment holds the run lease', async () => {
    const resetSimulation = vi.fn();
    const lease = acquireRunLease('doc', 'test');
    expect(lease).not.toBeNull();
    try {
      show(CONFIG, resetSimulation);
      const locked = await screen.findByRole('button', { name: 'Reset' }) as HTMLButtonElement;
      await vi.waitFor(() => expect(locked.disabled).toBe(true));
      fireEvent.pointerDown(locked);
      fireEvent.pointerUp(locked);
      expect(resetSimulation).not.toHaveBeenCalled();
    } finally {
      lease?.release();
    }
  });
});
