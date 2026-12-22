// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, type CommandRegistry, type CommandDescriptor, type CommandImpl } from '../hmi/rv-command-registry';

const descriptors: readonly CommandDescriptor<never, unknown>[] = [
  {
    id: 'test.fault.set', label: 'Set test fault', scope: 'none', readOnly: false,
    sensitiveArgs: ['scope'], available: true, unavailableReason: 'Test faults unavailable',
    argsSchema: { target: 'string', type: 'string', stuckValue: 'number', delayOnMs: 'number', delayOffMs: 'number', bounceDurationMs: 'number', bounceIntervalMs: 'number', scope: 'string' },
    impl: () => import('./test-fault-command-impl').then(m => m.testFaultSet as CommandImpl<never, unknown>),
  },
  {
    id: 'test.fault.clear', label: 'Clear test faults', scope: 'none', readOnly: false,
    sensitiveArgs: ['scope'], available: true, unavailableReason: 'Test faults unavailable',
    argsSchema: { target: 'string', scope: 'string' },
    impl: () => import('./test-fault-command-impl').then(m => m.testFaultClear as CommandImpl<never, unknown>),
  },
];
export const TEST_FAULT_COMMAND_IDS: readonly string[] = descriptors.map(d => d.id);
const registered = new WeakSet<CommandRegistry>();
export function ensureTestFaultCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of descriptors) registry.register(descriptor);
}
