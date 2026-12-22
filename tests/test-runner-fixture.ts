// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { CommandRegistry, type CommandImpl, type CommandDescriptor } from '../src/core/hmi/rv-command-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { ensureTestScopeCommandsRegistered } from '../src/core/testing/test-scope-command-descriptors';
import { runTests, type RunTestsOptions } from '../src/core/testing/rv-test-runner';
import type { TestCase, TestStep } from '../src/core/testing/rv-test-case';
export function fixture() {
  const listeners = new Map<string, Set<() => void>>();
  const store = new SignalStore();
  store.register('A', 'A', false, 'PLCInputBool');
  const viewer = { signalStore: store, simTime: 0, documentOpenId: 1, isSimulationPaused: false,
    on(event: string, cb: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb); return () => { listeners.get(event)!.delete(cb); };
    },
  } as unknown as RVViewer;
  const registry = new CommandRegistry();
  ensureTestScopeCommandsRegistered(registry);
  const register = (id: string, impl: CommandImpl, readOnly = false, cancellable = true, argsSchema: CommandDescriptor['argsSchema'] = {}) => registry.register({
    id, label: id, scope: 'none', available: true, unavailableReason: 'unavailable', readOnly, cancellable,
    argsSchema, impl: async () => impl,
  });
  const run = (cases: TestCase[], options: Partial<RunTestsOptions> = {}) => runTests({
    viewer, registry, cases, origin: 'mcp', ceiling: 'destructive', macroAllowed: true, ...options,
  });
  return { viewer, registry, store, listeners, register, run };
}
export const testCase = (...steps: TestStep[]): TestCase => ({ name: 'case', timeoutSec: 60, steps });
