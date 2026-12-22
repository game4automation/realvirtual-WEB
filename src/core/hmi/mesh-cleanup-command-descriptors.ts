// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * mesh-cleanup-command-descriptors — the `editor.cleanupMeshes` command.
 *
 * Removes exact duplicate triangles (same corners, same winding) from the meshes
 * at or under `paths` — the selection when no paths are given, the whole asset
 * when nothing is selected. Across materials the smaller material keeps its copy
 * (kernel: `core/editor/rv-mesh-cleanup.ts`). One undo step, a macro command.
 *
 * Kept in core and free of the MCP bridge so the asset editor's Quick Edit
 * window can show its "Clean Up" button as a view of the command without
 * pulling the bridge into its chunk. The body
 * (`McpEditorTools.cleanupMeshesForPaths`) is the LAZY implementation. There is
 * no MCP tool of its own: agents reach it through `web_execute`.
 */

import {
  commandRegistry,
  type CommandDescriptor,
  type CommandImpl,
  type CommandRegistry,
} from './rv-command-registry';
import { parsePathsParam } from '../../plugins/mcp-bridge/rv-object-analyzer-math';
import { serializePathList } from './rv-path-list';

/** Command id of the duplicate-triangle cleanup. */
export const EDITOR_CLEANUP_MESHES_COMMAND = 'editor.cleanupMeshes';

export interface CleanupMeshesArgs {
  readonly paths?: string | readonly string[] | null;
}

/**
 * The fallbacks spelled out, so a macro replay cleans the same meshes whatever
 * is selected then: explicit paths → the selection → the asset root
 * (`rootPath`, resolved by the caller from the open document).
 */
export function resolveCleanupMeshesArgs(
  ctx: { readonly selection: readonly string[] }, a: CleanupMeshesArgs | undefined, rootPath: string | null,
): { paths: string } {
  const list = parsePathsParam(a?.paths ?? '');
  const resolved = list.length > 0 ? list : ctx.selection.length > 0 ? [...ctx.selection] : (rootPath ? [rootPath] : []);
  return { paths: serializePathList(resolved, '\n') };
}

/** Build the descriptor (testable seam: no registry side effect). */
export function createCleanupMeshesCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const d: CommandDescriptor<CleanupMeshesArgs, Record<string, unknown>> = {
    id: EDITOR_CLEANUP_MESHES_COMMAND,
    label: 'Clean Up',
    undoLabel: 'Clean Up Meshes',
    readOnly: false,
    macro: true,
    scope: 'none',
    available: true,
    unavailableReason: 'Not available',
    argsSchema: { paths: 'string' },
    impl: async () => (await import('../../plugins/mcp-bridge/rv-mcp-editor-tools'))
      .editorCleanupMeshesImpl as CommandImpl<CleanupMeshesArgs, Record<string, unknown>>,
  };
  return [d as unknown as CommandDescriptor<never, unknown>];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration of the mesh-cleanup command. */
export function ensureCleanupMeshesCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const desc of createCleanupMeshesCommandDescriptors()) registry.register(desc);
}

ensureCleanupMeshesCommandRegistered();
