// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * mu-data-edit-commands: registration of `muData.clearSelfSensorReferences` (plan-2396 phase 1).
 * A document edit: one history step (commands-mcp 3), macro-recorded (commands-mcp 6), its rule
 * stated in the command (commands-mcp 1). The descriptor is open and eager; the implementation
 * loads on first use (tier-boundary 5, 6).
 */

import { commandRegistry, type CommandRegistry } from './rv-command-registry';
import type { ClearSelfSensorReferencesResult } from './mu-data-clear-self-sensor-impl';

export const CLEAR_SELF_SENSOR_REFERENCES_COMMAND = 'muData.clearSelfSensorReferences';

const registered = new WeakSet<CommandRegistry>();

/** Idempotent registration. */
export function ensureMUDataEditCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register<Record<string, never>, ClearSelfSensorReferencesResult>({
    id: CLEAR_SELF_SENSOR_REFERENCES_COMMAND,
    label: 'Clear self sensor references',
    undoLabel: 'Clear self sensor references',
    readOnly: false, macro: true, toolClass: 'edit', scope: 'none',
    available: true, unavailableReason: 'MU data editing unavailable',
    argsSchema: {},
    impl: () => import('./mu-data-clear-self-sensor-impl').then((m) => m.clearSelfSensorReferences),
  });
}
