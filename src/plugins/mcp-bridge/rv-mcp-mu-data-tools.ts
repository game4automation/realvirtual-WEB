// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry, type CommandDescriptor } from '../../core/hmi/rv-command-registry';

/** Eager descriptors only; no MCP tool and no feature-body import. Live edits have no history/macro entry. */
export function createMUDataCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const paths = { path: 'string', field: 'string', generation: 'number' };
  const deprecated = 'and single-segment field: deprecated, removed with the release after next)';
  return [
    { id: 'mu.data', label: `Read MU data (returns muId/data or muId/path/value; fields ${deprecated}`, scope: 'none', readOnly: true, toolClass: 'read',
      available: true, unavailableReason: 'MU data unavailable', argsSchema: { muId: 'number', ...paths },
      impl: () => import('./rv-mcp-mu-data-impl').then(m => m.read) },
    { id: 'mu.data.set', label: `Set live MU data (valueJson: JSON value; returns muId/path/ok; value ${deprecated}`, scope: 'none', readOnly: false, toolClass: 'edit',
      available: true, unavailableReason: 'MU data unavailable', argsSchema: { muId: 'number', ...paths, valueJson: 'string' },
      impl: () => import('./rv-mcp-mu-data-impl').then(m => m.set) },
    { id: 'mu.data.find', label: 'Find MU data', scope: 'none', readOnly: true, toolClass: 'read',
      available: true, unavailableReason: 'MU data unavailable', argsSchema: { ...paths, equalsJson: 'string', limit: 'number' },
      impl: () => import('./rv-mcp-mu-data-impl').then(m => m.find) },
  ] as unknown as CommandDescriptor<never, unknown>[];
}

const registered = new WeakSet<CommandRegistry>();
export function ensureMUDataCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of createMUDataCommandDescriptors()) registry.register(descriptor);
}
