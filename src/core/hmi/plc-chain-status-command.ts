// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plc-chain-status-command — the open DESCRIPTOR of `plc.chainStatus` (plan-2337).
 *
 * An AI/MCP query: the MCP bridge registers it, the body
 * (`plc-chain-status-impl.ts`) loads behind `import()` on the first call
 * (descriptor eager, body on demand — contract-tier-boundary 6 / 7). It lives
 * apart from `des-plc-commands.ts` because that file is in the startup graph
 * (DES toolbar); see tests/bundle-eager-imports.node.test.ts.
 */

import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';

/** The descriptor (testable seam: no registry side effect). */
export function createPlcChainStatusCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const d: CommandDescriptor<{ program?: string }, unknown> = {
    id: 'plc.chainStatus',
    label: 'PLC chain status',
    readOnly: true,
    scope: 'none',
    available: true,
    unavailableReason: 'Not available',
    argsSchema: { program: 'string' },
    impl: () => import('./plc-chain-status-impl').then((m) => m.plcChainStatus),
  };
  return [d] as unknown as CommandDescriptor<never, unknown>[];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent registration. */
export function ensurePlcChainStatusCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createPlcChainStatusCommandDescriptors()) registry.register(d);
}
