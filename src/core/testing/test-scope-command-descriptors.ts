// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandDescriptor, type CommandImpl, type CommandRegistry } from '../hmi/rv-command-registry';

const descriptors: readonly CommandDescriptor<never, unknown>[] = [
  {
    id: 'test.scope.begin', sensitiveResult: true, label: 'Begin test scope', scope: 'none', readOnly: false,
    available: true, unavailableReason: 'Test scopes unavailable', argsSchema: { name: 'string' },
    impl: () => import('./test-scope-commands').then(m => m.testScopeBegin as CommandImpl<never, unknown>),
  },
  {
    id: 'test.scope.end', sensitiveArgs: ['token'], label: 'End test scope', scope: 'none', readOnly: false,
    available: true, unavailableReason: 'Test scopes unavailable', argsSchema: { token: 'string' },
    impl: () => import('./test-scope-commands').then(m => m.testScopeEnd as CommandImpl<never, unknown>),
  },
  {
    // The registry's flat schema has no primitive union, so value is declared string.
    // enabled validates the
    // actual boolean, finite number or text value against the signal kind.
    id: 'signal.force', sensitiveArgs: ['scope'], label: 'Force signal (value: boolean, number or text depending on the signal type, not encoded as a string)', scope: 'none', readOnly: false,
    available: true, unavailableReason: 'Signal forcing unavailable', argsSchema: { name: 'string', value: 'string', scope: 'string' },
    impl: () => import('./signal-force-commands').then(m => m.signalForce as CommandImpl<never, unknown>),
  },
  {
    id: 'signal.unforce', sensitiveArgs: ['scope'], label: 'Release signal', scope: 'none', readOnly: false,
    available: true, unavailableReason: 'Signal forcing unavailable', argsSchema: { name: 'string', scope: 'string' },
    impl: () => import('./signal-force-commands').then(m => m.signalUnforce as CommandImpl<never, unknown>),
  },
  {
    id: 'signal.unforceAll', sensitiveArgs: ['scope'], label: 'Release forced signals', scope: 'none', readOnly: false,
    available: true, unavailableReason: 'Signal forcing unavailable', argsSchema: { scope: 'string' },
    impl: () => import('./signal-force-commands').then(m => m.signalUnforceAll as CommandImpl<never, unknown>),
  },
  {
    id: 'test.scope.status', label: 'Test scope status', scope: 'none', readOnly: true,
    available: true, unavailableReason: 'Test scopes unavailable', argsSchema: {},
    impl: () => import('./test-scope-status-command').then(m => m.testScopeStatus as CommandImpl<never, unknown>),
  },
];

export const TEST_SCOPE_COMMAND_IDS: readonly string[] = descriptors.map(d => d.id);
const registered = new WeakSet<CommandRegistry>();

export function ensureTestScopeCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of descriptors) registry.register(descriptor);
}
