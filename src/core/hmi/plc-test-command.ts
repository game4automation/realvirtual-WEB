// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';
export interface PlcTestArgs { path?: string; all?: boolean; maxScans?: number }
export const PLC_TEST_UNAVAILABLE = 'unavailable: PLC tests need the commercial virtual PLC';
export function createPlcTestCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return [{
    id: 'plc.testRun', label: 'Run PLC tests', readOnly: true, scope: 'none', available: true,
    unavailableReason: PLC_TEST_UNAVAILABLE, argsSchema: { path: 'string', all: 'boolean', maxScans: 'number' },
    impl: () => import('./plc-test-command-impl').then(m => m.plcTestRun),
  } as unknown as CommandDescriptor<never, unknown>];
}
const registered = new WeakSet<CommandRegistry>();
export function ensurePlcTestCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createPlcTestCommandDescriptors()) registry.register(d);
}
