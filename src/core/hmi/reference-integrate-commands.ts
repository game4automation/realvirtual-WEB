// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry } from './rv-command-registry';
import { INTEGRATION_READ_ONLY_REFUSAL } from '../engine/rv-reference-integrate-read-only';
import type { ReferenceIntegrateArgs } from './reference-integrate-command-impl';

const registered = new WeakSet<CommandRegistry>();
export function ensureReferenceIntegrateCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register<ReferenceIntegrateArgs, unknown>({
    id: 'reference.integrate',
    label: 'Integrate reference',
    undoLabel: 'Integrate reference',
    scope: 'none', readOnly: false, macro: true, toolClass: 'edit',
    mutationRefusal: INTEGRATION_READ_ONLY_REFUSAL,
    // Hall: 4.5 s for one, 15 s for ten. 180 s covers ten such batches and
    // reload overhead, and uses the existing long-command job door (>120 s).
    timeoutMs: 180_000, available: true, unavailableReason: 'Reference integration is unavailable',
    argsSchema: { address: 'string', recursive: 'boolean' },
    impl: () => import('./reference-integrate-command-impl').then(m => m.referenceIntegrate),
  });
  registry.register<Record<string, never>, unknown>({
    id: 'document.integrateReferences',
    label: 'Integrate all references',
    undoLabel: 'Integrate all references',
    scope: 'none', readOnly: false, macro: true, toolClass: 'edit',
    mutationRefusal: INTEGRATION_READ_ONLY_REFUSAL,
    timeoutMs: 180_000, available: true, unavailableReason: 'Reference integration is unavailable',
    argsSchema: {},
    impl: () => import('./reference-integrate-command-impl').then(m => m.documentIntegrateReferences),
  });
}
