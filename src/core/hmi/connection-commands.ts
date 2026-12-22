// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry } from './rv-command-registry';

export interface AddConnectionArgs {
  source: string;
  target: string;
  type?: string;
  configJson?: string;
}

const registered = new WeakSet<CommandRegistry>();
export function ensureConnectionCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register<AddConnectionArgs, unknown>({
    id: 'connection.add', label: 'Add connection', undoLabel: 'Add connection',
    readOnly: false, macro: true, toolClass: 'edit', scope: 'none',
    available: true, unavailableReason: 'Connections unavailable',
    argsSchema: { source: 'string', target: 'string', type: 'string', configJson: 'string' },
    impl: () => import('./connection-command-impl').then(m => m.addConnection),
  });
}
