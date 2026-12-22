// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connection-mode-switch — the ONE switch behind every Simulation / PLC control.
 *
 * Two views offer the switch: the toggle in the top bar (`ConnectionModeToggle`) and
 * the connection-mode chip of every operator panel (`OperatorPanel`). Both are views of
 * the same command, `sim.setConnectionMode`, dispatched through the registry
 * (commands-mcp 1 and 2): the rule that can refuse the switch lives in the command, and
 * its reason is the tooltip. What the views share on top of it is one presentation gate,
 * {@link connectionModeSwitchGate}: the switch is offered while an interface is connected
 * or the model is in PLC mode, and the simulation runs. A plain standalone simulation has
 * nothing to switch to.
 */

import { useSyncExternalStore } from 'react';
import type { RVViewer } from '../rv-viewer';
import { ensureSimCommandsRegistered } from '../../plugins/sim-controller/sim-commands';
import { connectionModeLabel, connectionModeToggleVisible, type ConnectionModeState } from '../engine/rv-connection-mode';
import { useCommandView, type CommandRef } from './rv-command-view';
import { connectModelInputs } from './connect-state';
import { getConnectWriteSeat, subscribeConnectWriteSeat } from './connect-write-seat';

/** The command both views dispatch. */
export const SET_CONNECTION_MODE_COMMAND = 'sim.setConnectionMode';

/** Why the switch is not offered right now, or null when it is. */
export function connectionModeSwitchGate(
  state: Pick<ConnectionModeState, 'mode' | 'interfaceConnected'>, simulationPaused: boolean,
): string | null {
  if (simulationPaused) return 'The simulation is paused.';
  if (!connectionModeToggleVisible(state)) return 'No PLC interface is connected: the model runs in Simulation.';
  return null;
}

/** What a click does and why, for the tooltip of an offered switch. */
export function connectionModeSwitchTitle(state: ConnectionModeState): string {
  if (state.takeover) return 'A live PLC interface writes the model outputs — the virtual PLC is off. Click to switch to Simulation; the interface is then ignored until you switch back.';
  if (state.connectionLost) return 'PLC: the connection to the controller is lost. The virtual PLC stays off and the outputs keep their last values until the controller writes again. Click to switch to Simulation.';
  if (state.held) return 'Simulation: the virtual PLC of the model runs and the connected interface is ignored. Click to hand the model back to the interface (PLC).';
  return state.mode === 'Simulation'
    ? 'Simulation: the model\'s virtual PLC runs. Click to switch to PLC (a real PLC owns the outputs).'
    : 'PLC: virtual-PLC logic is off, a real PLC owns the outputs. Click to switch to Simulation.';
}

export interface ConnectionModeSwitchView {
  readonly state: ConnectionModeState;
  /** "Simulation", "PLC (interface)", "PLC · connection lost", … */
  readonly label: string;
  /** True in every PLC state (the compact readout says PLC, else SIM). */
  readonly plc: boolean;
  /** The command a click dispatches (pass to `ActionSegment`). */
  readonly command: CommandRef;
  /** The presentation gate: the switch has somewhere to switch to. */
  readonly offered: boolean;
  /** Why a click does nothing right now: the gate's reason, else the command's refusal; null when clickable. */
  readonly reason: string | null;
  /** Tooltip: the state and what a click does, or the state and why it cannot be switched. */
  readonly title: string;
  readonly onClick: () => void;
  readonly dataAttrs: Record<string, string>;
}

/**
 * The switch as a view of `sim.setConnectionMode` for `viewer`. Re-renders on every
 * controller notification, connection-state change and pause change.
 */
export function useConnectionModeSwitch(viewer: RVViewer): ConnectionModeSwitchView {
  // Idempotent. Before the command view, so its first snapshot already knows the command.
  ensureSimCommandsRegistered();
  const controller = viewer.connectionMode;
  // The snapshot is a cheap key; the state itself is read below.
  useSyncExternalStore(
    (cb) => {
      const off1 = controller.subscribe(cb);
      const off2 = viewer.on?.('connection-state-changed', cb);
      const off3 = viewer.on?.('simulation-pause-changed', cb);
      return () => {
        off1();
        if (typeof off2 === 'function') off2();
        if (typeof off3 === 'function') off3();
      };
    },
    () => {
      const s = controller.state;
      return `${s.mode}|${s.source}|${s.held}|${s.connectionLost}|${s.interfaceConnected}|${viewer.isSimulationPaused}`;
    },
  );
  // The command also needs the CONNECT write seat; a seat that moves to another tab (or comes
  // back) changes what a click may do without any controller notification.
  useSyncExternalStore(subscribeConnectWriteSeat, getConnectWriteSeat);
  useSyncExternalStore(connectModelInputs.subscribe, connectModelInputs.getSnapshot);
  const state = controller.state;
  const plc = state.mode !== 'Simulation';
  const command: CommandRef = { id: SET_CONNECTION_MODE_COMMAND, args: () => ({ mode: plc ? 'Simulation' : 'PLC' }), viewer };
  const view = useCommandView(command);
  const label = connectionModeLabel(state);
  const gate = connectionModeSwitchGate(state, viewer.isSimulationPaused);
  const reason = gate ?? (view.disabled ? view.reason ?? 'Not available' : null);
  return {
    state, label, plc, command,
    offered: gate === null,
    reason,
    title: `${label} — ${reason ?? connectionModeSwitchTitle(state)}`,
    onClick: view.onClick,
    dataAttrs: view.dataAttrs,
  };
}
