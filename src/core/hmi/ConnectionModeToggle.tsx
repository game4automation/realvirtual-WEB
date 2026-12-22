// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * ConnectionModeToggle — the Simulation / PLC toggle (plan-539 F15).
 *
 * Sits next to the simulation controls (TopBar leading slot) in the Viewer and
 * Commissioning workspaces. Shows the current mode — "Simulation" (the model's
 * virtual PLC runs), "PLC" (a real PLC owns the outputs) or "PLC (interface)"
 * (a live interface is connected; locked) — and switches it on click. The switch
 * itself is shared with the connection-mode chip of the operator panels
 * (`connection-mode-switch`): both dispatch the command `sim.setConnectionMode`, which
 * switches through `viewer.connectionMode` and writes `StartMode` into the document so
 * the next save keeps it.
 */

import { Memory, SettingsInputComponent } from '@mui/icons-material';
import type { UISlotEntry, UISlotProps } from '../rv-ui-plugin';
import { ActionGroupPill, ActionSegment } from './action-group';
import { modeContext } from '../rv-mode-manager';
import { connectionModeLabel } from '../engine/rv-connection-mode';
import { useConnectionModeSwitch } from './connection-mode-switch';
import { registerConnectionModeFieldRenderers } from './rv-connection-mode-field-renderer';

export { connectionModeLabel };

export function ConnectionModeToggle({ viewer }: UISlotProps) {
  const sw = useConnectionModeSwitch(viewer);
  // Only relevant while an interface is connected or the model is in PLC mode, and the
  // simulation runs — hidden in pure edit (paused) and in plain standalone simulation.
  if (!sw.offered) return null;
  const { state, plc } = sw;
  // Compact state readout: SIM / PLC; the full sentence lives in the tooltip.
  return (
    <ActionGroupPill>
      <ActionSegment
        command={sw.command}
        title={sw.title}
        icon={plc ? <SettingsInputComponent /> : <Memory />}
        label={plc ? 'PLC' : 'SIM'}
        color={state.takeover ? 'success.main' : state.connectionLost ? 'warning.main' : undefined}
        sx={{ fontSize: 12, letterSpacing: 0.5 }}
        buttonProps={{
          'data-testid': 'connection-mode-toggle',
          'aria-label': `Simulation / PLC mode: ${sw.label}`,
        }}
      />
    </ActionGroupPill>
  );
}

// plan-2406 Phase 3C: the Takeover row (enum + transition hint) is a registered field presentation; this module is
// loaded lazily, so the row is not part of the eager startup graph.
registerConnectionModeFieldRenderers();

/** UI registration — the viewer registers it lazily (plan-539 F15). */
export const CONNECTION_MODE_UI: { id: string; slots: UISlotEntry[] } = {
  id: 'connection-mode',
  slots: [{
    slot: 'toolbar-status',
    component: ConnectionModeToggle,
    order: 12,
    visibilityId: 'connection-mode-toggle',
    // Viewer + Commissioning only (the Planner, DES, HMI and Editor workspaces
    // have no virtual-PLC switch).
    visibilityRule: { shownOnlyInAny: [modeContext('viewer'), modeContext('commissioning')] },
  }],
};
