// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry } from './rv-command-registry';
import { INTEGRATION_READ_ONLY_REFUSAL } from '../engine/rv-reference-integrate-read-only';
import type { ReferenceStoreAddressArgs } from './reference-store-address-command-impl';

const registered = new WeakSet<CommandRegistry>();
export function ensureReferenceStoreAddressCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register<ReferenceStoreAddressArgs, unknown>({
    id: 'reference.storeAsAddress', label: 'Store as address', undoLabel: 'Store references as addresses',
    scope: 'none', readOnly: false, macro: true, toolClass: 'edit',
    mutationRefusal: INTEGRATION_READ_ONLY_REFUSAL,
    available: true, unavailableReason: 'Storing references as addresses is unavailable',
    argsSchema: { node: 'string', component: 'string', field: 'string', trail: 'object', all: 'boolean' },
    impl: () => import('./reference-store-address-command-impl').then(m => m.referenceStoreAddress),
  });
}
