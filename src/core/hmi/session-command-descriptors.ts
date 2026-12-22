// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * session-command-descriptors — the open DESCRIPTORS of the file verbs of a session-only page (plan-2852 P1b B, D31).
 *
 *  - `session.loadGlb {file}`     — replace the document with a GLB file (door `ui`: a file cannot travel over MCP)
 *  - `session.saveGlb {}`         — download the authored state (MCP: name and size only, no download)
 *  - `session.reset {confirm?}`   — back to the start document (MCP: only with `confirm: true`)
 *
 * Registered in every build (contract-tier-boundary 6); the implementations are lazy (`session-command-impl.ts`)
 * and need nothing private, so a Community build has all three. None is a history step and none leaves a macro line:
 * the question in the dialog replaces undo (commands-mcp 3, 6). CONNECT classes: `destructive` for the two that
 * replace the document, `read` for the export (commands-mcp 5, 7).
 */

import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';

export const SESSION_COMMAND_IDS = ['session.loadGlb', 'session.saveGlb', 'session.reset'] as const;
export type SessionCommandId = typeof SESSION_COMMAND_IDS[number];

export interface SessionLoadGlbArgs { file: Blob }
export type SessionSaveGlbArgs = Record<string, never>;
export interface SessionResetArgs { confirm?: boolean }

const UNAVAILABLE = 'The session file commands are not available in this build.';

export function sessionCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const load: CommandDescriptor<SessionLoadGlbArgs, unknown> = {
    id: 'session.loadGlb', label: 'Load GLB', readOnly: false, toolClass: 'destructive', destructive: true,
    scope: 'none', macro: false, available: true, unavailableReason: UNAVAILABLE,
    // file: a File/Blob from the file picker or a drop — never a path, never JSON.
    argsSchema: { file: 'object' },
    impl: () => import('./session-command-impl').then(m => m.sessionLoadGlbImpl),
  };
  const save: CommandDescriptor<SessionSaveGlbArgs, unknown> = {
    id: 'session.saveGlb', label: 'Save GLB', readOnly: true, toolClass: 'read', scope: 'none', macro: false,
    available: true, unavailableReason: UNAVAILABLE, argsSchema: {},
    impl: () => import('./session-command-impl').then(m => m.sessionSaveGlbImpl),
  };
  const reset: CommandDescriptor<SessionResetArgs, unknown> = {
    id: 'session.reset', label: 'Reset', readOnly: false, toolClass: 'destructive', destructive: true,
    scope: 'none', macro: false, available: true, unavailableReason: UNAVAILABLE,
    argsSchema: { confirm: 'boolean' },
    impl: () => import('./session-command-impl').then(m => m.sessionResetImpl),
  };
  return [load, save, reset] as unknown as CommandDescriptor<never, unknown>[];
}

const registered = new WeakSet<CommandRegistry>();
export function ensureSessionCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of sessionCommandDescriptors()) if (!registry.get(descriptor.id)) registry.register(descriptor);
}
