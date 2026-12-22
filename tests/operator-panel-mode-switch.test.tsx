// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * operator-panel-mode-switch.test.tsx — the connection-mode chip of every operator panel
 * is also the Simulation / PLC switch.
 *
 * A click dispatches the SAME command as the toggle in the top bar (`sim.setConnectionMode`,
 * origin ui), under the same gate: offered while an interface is connected or the model is in
 * PLC mode, and the simulation runs. Otherwise, and while the command refuses, the chip stays
 * a plain readout whose tooltip says why.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { ConnectionModeController } from '../src/core/engine/rv-connection-mode';
import { OperatorPanel, OperatorPanelController, type OperatorPanelConfig } from '../src/core/hmi/operator-devices';
import { ConnectionModeToggle } from '../src/core/hmi/ConnectionModeToggle';
import { connectionModeSwitchGate, SET_CONNECTION_MODE_COMMAND } from '../src/core/hmi/connection-mode-switch';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { acquireRunLease } from '../src/core/hmi/rv-run-lease';
import { connectModelInputs } from '../src/core/hmi/connect-state';
import { resetConnectWriteSeat, updateConnectWriteSeat } from '../src/core/hmi/connect-write-seat';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

const CONFIG: OperatorPanelConfig = {
  version: 1, id: 'mode-panel', title: 'Cell', columns: 3,
  buttons: [{ label: 'Start', capColor: 'green', signal: 'S_Start', row: 1, col: 1 }],
  selectors: [], estops: [], stackLight: [],
  status: [{ kind: 'idle', tone: 'neutral', text: 'READY' }],
};

const CHIP = 'Connection mode';
const SWITCH = 'panel-connection-mode-switch';

function rig(opts: { topBar?: boolean; withViewer?: boolean } = {}) {
  const store = new SignalStore();
  // The panel is ready only when its signals exist; an unready panel shows no mode at all.
  store.register('S_Start', 'Signals/S_Start', false);
  let state: 'Connected' | 'Disconnected' = 'Disconnected';
  const mode = new ConnectionModeController({
    get connectionState() { return state; },
    setConnectionState: (s: 'Connected' | 'Disconnected') => { state = s; },
  });
  const pauseListeners = new Set<() => void>();
  const viewer = {
    signalStore: store, connectionMode: mode, getPlugin: () => undefined, isSimulationPaused: false,
    on: (event: string, cb: () => void) => {
      if (event !== 'simulation-pause-changed') return () => {};
      pauseListeners.add(cb);
      return () => pauseListeners.delete(cb);
    },
  };
  const setPaused = (paused: boolean) => { viewer.isSimulationPaused = paused; for (const cb of pauseListeners) cb(); };
  const panel = new OperatorPanelController(CONFIG);
  panel.start(viewer as never);
  render(
    <ThemeProvider theme={rvDarkTheme}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      {opts.topBar && <ConnectionModeToggle viewer={viewer as any} />}
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <OperatorPanel viewer={opts.withViewer === false ? undefined as any : viewer as any} panelId={CONFIG.id} source={panel} title="Cell" />
    </ThemeProvider>,
  );
  return { mode, setPaused };
}

/** The chip as a plain readout (role status), or null while it is the switch. */
const readout = () => screen.queryByRole('status', { name: CHIP });
const switchButton = () => screen.queryByTestId(SWITCH) as HTMLButtonElement | null;
/** Wait until the command implementation is loaded and the chip is the switch. */
const offeredSwitch = async () => { await vi.waitFor(() => expect(switchButton()).not.toBeNull()); return switchButton()!; };

afterEach(() => cleanup());

describe('operator panel — the connection-mode chip is the Simulation / PLC switch', () => {
  it('plain standalone simulation: a readout, not a button, and the tooltip says why', () => {
    rig();
    expect(switchButton()).toBeNull();
    const chip = readout()!;
    expect(chip.textContent).toBe('SIM');
    expect(chip.getAttribute('title')).toContain('No PLC interface is connected');
  });

  it('with an interface connected a click switches to PLC and back through sim.setConnectionMode, origin ui', async () => {
    const seen: string[] = [];
    const off = commandRegistry.onExecuted((e) => { if (e.id === SET_CONNECTION_MODE_COMMAND) seen.push(e.origin); });
    const { mode } = rig();
    act(() => mode.interfaceConnected('probe'));
    const sim = await offeredSwitch();
    expect(readout()).toBeNull();
    expect(sim.textContent).toBe('SIM');
    expect(sim.getAttribute('data-rv-command-id')).toBe(SET_CONNECTION_MODE_COMMAND);

    await act(async () => { fireEvent.click(sim); });
    await vi.waitFor(() => expect(mode.state.mode).toBe('PLC'));
    await vi.waitFor(() => expect(switchButton()!.textContent).toBe('PLC'));

    await act(async () => { fireEvent.click(switchButton()!); });
    await vi.waitFor(() => expect(mode.state.mode).toBe('Simulation'));
    expect(seen).toEqual(['ui', 'ui']);
    off();
  });

  it('PLC without an interface stays switchable and leads back to Simulation, where the chip is a readout again', async () => {
    const { mode } = rig();
    act(() => { mode.setMode('PLC'); });
    const plc = await offeredSwitch();
    expect(plc.textContent).toBe('PLC');
    await act(async () => { fireEvent.click(plc); });
    await vi.waitFor(() => expect(mode.state.mode).toBe('Simulation'));
    await vi.waitFor(() => expect(switchButton()).toBeNull());
    expect(readout()!.textContent).toBe('SIM');
  });

  it('a paused simulation locks the switch with its reason', async () => {
    const { mode, setPaused } = rig();
    act(() => mode.interfaceConnected('probe'));
    await offeredSwitch();
    act(() => setPaused(true));
    expect(switchButton()).toBeNull();
    expect(readout()!.getAttribute('title')).toContain('The simulation is paused');
    act(() => setPaused(false));
    await offeredSwitch();
  });

  it('a refusal of the command (run lease) leaves a readout with the reason of the command, and nothing switches', async () => {
    const lease = acquireRunLease('doc', 'test');
    expect(lease).not.toBeNull();
    try {
      const { mode } = rig();
      act(() => mode.interfaceConnected('probe'));
      const refusal = commandRegistry.enabled(SET_CONNECTION_MODE_COMMAND, { mode: 'PLC' }, { connectionMode: mode } as never);
      expect(refusal).not.toBe(true);
      const reason = (refusal as { reason: string }).reason;
      await vi.waitFor(() => expect(readout()!.getAttribute('title')).toContain(reason));
      expect(switchButton()).toBeNull();
      fireEvent.click(readout()!);
      expect(mode.state.mode).toBe('Simulation');
    } finally {
      lease?.release();
    }
  });

  it('a read-only tab (the CONNECT write seat is held elsewhere) shows a readout that names the holder', async () => {
    const { mode } = rig();
    act(() => mode.interfaceConnected('probe'));
    await offeredSwitch();
    act(() => {
      connectModelInputs.set({ count: 1 });
      updateConnectWriteSeat({ type: 'write_seat', mine: false, holder: 'browser other', since: '2026-11-13T09:14:00Z', max: 1, used: 1 });
    });
    try {
      await vi.waitFor(() => expect(switchButton()).toBeNull());
      const title = readout()!.getAttribute('title')!;
      expect(title).toContain('This tab is read-only');
      expect(title).toContain('held by browser other');
      fireEvent.click(readout()!);
      expect(mode.state.mode).toBe('Simulation');
    } finally {
      act(() => { resetConnectWriteSeat(); connectModelInputs.set({ count: 0 }); });
    }
    // Back with the seat released: the switch is offered again.
    await offeredSwitch();
  });

  it('the top bar toggle and the chip are two views of one switch: either click moves both', async () => {
    const { mode } = rig({ topBar: true });
    expect(screen.queryByTestId('connection-mode-toggle')).toBeNull();
    act(() => mode.interfaceConnected('probe'));
    const chip = await offeredSwitch();
    const bar = await screen.findByTestId('connection-mode-toggle');
    expect(bar.getAttribute('data-rv-command-id')).toBe(SET_CONNECTION_MODE_COMMAND);
    expect(chip.getAttribute('data-rv-command-id')).toBe(SET_CONNECTION_MODE_COMMAND);

    await vi.waitFor(() => expect((bar as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(bar); });
    await vi.waitFor(() => expect(switchButton()!.textContent).toBe('PLC'));
    expect(screen.getByTestId('connection-mode-toggle').textContent).toContain('PLC');

    await act(async () => { fireEvent.click(switchButton()!); });
    await vi.waitFor(() => expect(screen.getByTestId('connection-mode-toggle').textContent).toContain('SIM'));
    expect(mode.state.mode).toBe('Simulation');
  });

  it('a panel without a viewer shows the readout only', () => {
    rig({ withViewer: false });
    expect(switchButton()).toBeNull();
    expect(readout()!.textContent).toBe('SIM');
  });
});

describe('connectionModeSwitchGate — the one presentation gate of both views', () => {
  it('offers the switch with an interface connected or in PLC mode, while the simulation runs', () => {
    expect(connectionModeSwitchGate({ mode: 'Simulation', interfaceConnected: false }, false)).toContain('No PLC interface');
    expect(connectionModeSwitchGate({ mode: 'Simulation', interfaceConnected: true }, false)).toBeNull();
    expect(connectionModeSwitchGate({ mode: 'PLC', interfaceConnected: false }, false)).toBeNull();
    expect(connectionModeSwitchGate({ mode: 'PLC', interfaceConnected: true }, true)).toContain('paused');
  });
});
