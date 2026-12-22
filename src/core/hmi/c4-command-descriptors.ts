// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';

export const C4_COMMAND_IDS = ['c4.generate', 'c4.build', 'c4.load', 'c4.status'] as const;
const LABELS = { 'c4.generate': 'Generate CODESYS 4 project', 'c4.build': 'Build CODESYS 4 project',
  'c4.load': 'Load CODESYS 4 project', 'c4.status': 'CODESYS 4 status' };

// Implementation: lazy seam c4-command-impl, filled by Private.
export function createC4CommandDescriptors(options: { available: boolean }): CommandDescriptor<never, unknown>[] {
  return C4_COMMAND_IDS.map((id): CommandDescriptor<never, unknown> => ({
    id, label: LABELS[id],
    readOnly: id === 'c4.status', scope: 'none', macro: false,
    toolClass: id === 'c4.generate' ? 'edit' : id === 'c4.build' ? 'sim' : id === 'c4.load' ? 'destructive' : 'read',
    destructive: id === 'c4.load', available: options.available, unavailableReason: 'unavailable',
    argsSchema: id === 'c4.generate' ? { targetRelPath: 'string', overwrite: 'boolean' }
      : id === 'c4.status' ? {} : { projectRelPath: 'string' },
    ...(id === 'c4.build' || id === 'c4.load' ? { timeoutMs: 240_000, cancellable: true } : {}),
    impl: () => import('./c4-command-impl').then(m => m.c4CommandImpl(id)),
  }));
}

/** The two open CONNECT-panel source commands. Registered here (not in connect-commands) so the eager entry stays small. */
export function createCodesys4SourceDescriptors(): CommandDescriptor<never, unknown>[] {
  const open = { macro: false, scope: 'none', available: true, unavailableReason: 'Not available' } as const;
  return [{
    id: 'connect.codesys4SourceApply', label: 'Apply CODESYS 4 project source', toolClass: 'destructive',
    ...open, readOnly: false, destructive: true, argsSchema: { interfaceId: 'string', path: 'string' },
    impl: () => import('./connect-codesys4-source').then(m => m.codesys4SourceApplyImpl as never),
  }, {
    id: 'connect.codesys4SourceStatus', label: 'CODESYS 4 project source status', toolClass: 'read',
    ...open, readOnly: true, argsSchema: { interfaceId: 'string' },
    impl: () => import('./connect-codesys4-source').then(m => m.codesys4SourceStatusImpl as never),
  }];
}
const registered = new WeakSet<CommandRegistry>();
export function ensureC4CommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of [...createC4CommandDescriptors({ available: __RV_HAS_PRIVATE__ }), ...createCodesys4SourceDescriptors()]) registry.register(descriptor);
}
