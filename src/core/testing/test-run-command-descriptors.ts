// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry } from '../hmi/rv-command-registry';

const registered = new WeakSet<CommandRegistry>();
export function ensureTestRunCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register({
    id: 'test.run', label: 'Run tests', scope: 'none', readOnly: false,
    available: true, unavailableReason: 'Test runner unavailable', cancellable: true, timeoutMs: 600000,
    argsSchema: { cases: 'object[]', filter: 'string', plcTests: 'boolean', seed: 'number', resetBetween: 'boolean' },
    impl: () => import('./test-run-commands').then(m => m.testRunFor(registry)),
  });
  registry.register({
    id: 'test.list', label: 'List tests', scope: 'none', readOnly: true,
    available: true, unavailableReason: 'Test listing unavailable', argsSchema: { cases: 'object[]' },
    impl: () => import('./test-run-commands').then(m => m.testListFor(registry)),
  });
}
