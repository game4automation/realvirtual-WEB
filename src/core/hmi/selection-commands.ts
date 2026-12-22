// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry } from './rv-command-registry';

export interface SelectionSelectArgs { path: string; frame?: boolean }
export interface SelectionPickAllArgs {
  x?: number;
  y?: number;
  origin?: number[];
  direction?: number[];
  limit?: number;
}

const registered = new WeakSet<CommandRegistry>();
export function ensureSelectionCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register<SelectionSelectArgs, unknown>({
    id: 'selection.select', label: 'Select node', readOnly: false,
    scope: 'none', available: true, unavailableReason: 'Selection unavailable',
    argsSchema: { path: 'string', frame: 'boolean' },
    impl: () => import('./selection-command-impl').then(m => m.selectionSelect),
  });
  registry.register<SelectionPickAllArgs, unknown>({
    id: 'selection.pickAll', label: 'List selectable nodes along a canvas point (CSS pixels) or world ray',
    readOnly: true, toolClass: 'read', scope: 'none', macro: false,
    available: true,
    unavailableReason: 'Picking unavailable',
    argsSchema: { x: 'number', y: 'number', origin: 'number[]', direction: 'number[]', limit: 'number' },
    impl: () => import('./selection-command-impl').then(m => m.selectionPickAll),
  });
}
