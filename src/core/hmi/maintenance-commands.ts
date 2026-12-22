// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * maintenance-commands — the `maintenance.*` registry commands (plan-2572 Phase 2).
 *
 * The maintenance guide (`MaintenancePlugin`) is played through these commands by the
 * message panel AND by an agent over MCP (commands-mcp 1/2): one rule, one refusal text.
 *
 * - `maintenance.list` / `maintenance.state`: read-only (`web_query`, commands-mcp 5).
 * - `maintenance.start / next / back / goto / confirm / stop`: runtime commands —
 *   `scope:'none'`, no history step, no macro line (commands-mcp 3/6), class `signal`
 *   explicitly (a step may write PLC signals through `SetSignalBool`, commands-mcp 7).
 *
 * This file holds only the eager descriptors (des-plc-commands pattern: SPECS + WeakSet
 * registration); the rule (`maintenanceCommandEnabled`) and the implementations load on first
 * use from `maintenance-commands-impl.ts`. Views preload them on mount (`useCommandView`).
 * Playback is released behaviour, not behind a release gate (plan-2572 R2-3).
 */

import {
  commandRegistry,
  type CommandArgType,
  type CommandDescriptor,
  type CommandImpl,
  type CommandRegistry,
} from './rv-command-registry';

/** Why Next is refused on an unconfirmed safety step (also the panel hint). */
export const MAINTENANCE_BARRIER_HINT = 'Confirm the safety step first';
/** Refusal without the maintenance plugin. */
export const MAINTENANCE_UNAVAILABLE = 'Maintenance guides are not available';

type Schema = Readonly<Record<string, CommandArgType>>;

const SPECS: ReadonlyArray<{ id: string; label: string; readOnly: boolean; argsSchema: Schema }> = [
  { id: 'maintenance.list', label: 'List maintenance guides', readOnly: true, argsSchema: {} },
  { id: 'maintenance.state', label: 'Maintenance guide state', readOnly: true, argsSchema: {} },
  { id: 'maintenance.start', label: 'Start maintenance guide', readOnly: false, argsSchema: { procedure: 'string', mode: 'string', step: 'number', resume: 'boolean' } },
  { id: 'maintenance.next', label: 'Next step', readOnly: false, argsSchema: {} },
  { id: 'maintenance.back', label: 'Previous step', readOnly: false, argsSchema: {} },
  { id: 'maintenance.goto', label: 'Go to step', readOnly: false, argsSchema: { step: 'number' } },
  { id: 'maintenance.confirm', label: 'Confirm step', readOnly: false, argsSchema: { step: 'number' } },
  { id: 'maintenance.stop', label: 'Exit maintenance guide', readOnly: false, argsSchema: {} },
];

export const MAINTENANCE_COMMAND_IDS: readonly string[] = SPECS.map((s) => s.id);

const loadImpl = (id: string): Promise<CommandImpl<never, unknown> | null> =>
  import('./maintenance-commands-impl').then((m) => m.MAINTENANCE_IMPLS[id] ?? null);

/** The descriptors (testable seam: no registry side effect). */
export function createMaintenanceCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return SPECS.map((s) => ({
    id: s.id, label: s.label, readOnly: s.readOnly,
    // Runtime commands: no document gate, no history step, no macro line (commands-mcp 3/6).
    scope: 'none', available: true, unavailableReason: MAINTENANCE_UNAVAILABLE,
    // A step may write PLC signals (SetSignalBool): CONNECT classes the writes `signal` (commands-mcp 7).
    ...(s.readOnly ? {} : { toolClass: 'signal' as const }),
    argsSchema: s.argsSchema, impl: () => loadImpl(s.id),
  }));
}

const registered = new WeakSet<CommandRegistry>();
/** Idempotent registration of the `maintenance.*` commands. */
export function ensureMaintenanceCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createMaintenanceCommandDescriptors()) registry.register(d);
}
