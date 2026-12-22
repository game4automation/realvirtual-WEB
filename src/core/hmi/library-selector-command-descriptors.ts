// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';
import { isReleased } from '../rv-release-gate';
import type { SocketReplaceArgs } from './socket-replace-command';

const availability = (gate: string) => ({
  scope: 'none', available: true, availableNow: () => isReleased(gate), unavailableReason: 'development',
} as const);
const edit = (label: string, gate: string) => ({
  ...availability(gate), label, undoLabel: label, readOnly: false, macro: true, toolClass: 'edit',
} as const);

/** Open core descriptor: socket editing is also available without the planner. */
export function socketReplaceDescriptor(): CommandDescriptor<SocketReplaceArgs> {
  return {
    id: 'layout.socketReplace', ...edit('Replace socket tool', 'socket.replace'),
    argsSchema: { socketAddress: 'string', catalogId: 'string', providerId: 'string', sourceId: 'string', libraryProjectId: 'string', clearActiveTcp: 'boolean' },
    impl: async () => (await import('./socket-replace-command')).socketReplace,
  };
}

export function ensureLibrarySelectorCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (!registry.get('layout.setDefaultTcp')) registry.register({
    id: 'layout.setDefaultTcp', ...edit('Set default tool TCP', 'robot.namedTcps'),
    argsSchema: { path: 'string', value: 'boolean' },
    impl: async () => (await import('./socket-replace-command')).setDefaultTcp,
  });
  if (!registry.get('layout.socketReplace')) registry.register(socketReplaceDescriptor());
  if (!registry.get('librarySelector.open')) registry.register<{ node: string }, unknown>({
    id: 'librarySelector.open', label: 'Choose from library', readOnly: false, toolClass: 'edit',
    ...availability('library.selector'), macro: false, argsSchema: { node: 'string' },
    impl: async () => (await import('./library-selector-open-command')).librarySelectorOpenCommand,
  });
  if (registry.get('librarySelector.options')) return;
  registry.register<{ node: string }, unknown>({
    id: 'librarySelector.options', label: 'Library selector options', readOnly: true, toolClass: 'read',
    ...availability('library.selector'), macro: false, argsSchema: { node: 'string' },
    impl: async () => (await import('./library-selector-options-command')).librarySelectorOptionsCommand,
  });
}
