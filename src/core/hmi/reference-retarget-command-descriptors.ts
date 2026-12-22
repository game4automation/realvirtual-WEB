// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';

export function createReferenceRetargetCommandDescriptors(): CommandDescriptor[] {
  return [{
    id: 'reference.retargetCandidates', label: 'List reference replacement candidates',
    readOnly: true, toolClass: 'read', scope: 'none', available: true,
    unavailableReason: 'Reference inventory is unavailable', argsSchema: { placement: 'string' },
    impl: () => import('./reference-retarget-query').then(m => m.referenceRetargetCandidatesQuery),
  }];
}

const registered = new WeakSet<CommandRegistry>();
export function ensureReferenceRetargetCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of createReferenceRetargetCommandDescriptors()) registry.register(descriptor);
}
