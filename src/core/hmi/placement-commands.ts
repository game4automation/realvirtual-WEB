// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Open descriptor; switching and edit admission load only on dispatch. */
import { commandRegistry, type CommandRegistry } from './rv-command-registry';

export const PLACEMENT_SET_ENABLED = 'placement.setEnabled';
export const PLACEMENT_GATE_REFUSAL = { reason: 'placement-read-only: The inspector is read-only.', details: { kind: 'placement-read-only' } };
export const PLACEMENT_ENABLED_WRITE_REFUSAL =
  'placement-enabled-command-required: Change placement enabled with the command placement.setEnabled (rebuilds the placement and resets the simulation).';

const registered = new WeakSet<CommandRegistry>();
export function ensurePlacementCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register({
    id: PLACEMENT_SET_ENABLED, label: 'Set placement enabled', undoLabel: 'Set placement enabled',
    scope: 'none', readOnly: false, macro: true, toolClass: 'edit',
    mutationRefusal: PLACEMENT_GATE_REFUSAL,
    available: true, unavailableReason: 'Placement switching is unavailable',
    argsSchema: { address: 'string', enabled: 'boolean' },
    impl: () => import('./placement-enabled-command-impl').then(m => m.placementSetEnabled),
  });
}
