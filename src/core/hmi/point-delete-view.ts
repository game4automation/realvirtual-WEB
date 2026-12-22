// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import { COMMAND_LOADING_REASON, commandRegistry, type CommandOrigin } from './rv-command-registry';
import { confirmPointDelete } from './delete-confirm-store';

/** Presentation only: both attempts use the same command; only explicit confirmation supplies force.
 * A caller may supply its existing registry dispatch adapter to preserve command macro recording. */
export async function executePointDelete(viewer: RVViewer, id: string, args: Record<string, unknown>, origin: CommandOrigin = 'ui',
  dispatch?: (args: Record<string, unknown>) => Promise<{ ok: boolean; reason?: string | null; kind?: string }>): Promise<void> {
  const registry = viewer.registry, root = viewer.currentModelRoot;
  const enabled = commandRegistry.enabled(id, args, viewer);
  const forced = { ...args, force: true };
  // Capture node objects as well as the registry: renaming/deleting a point
  // while the modal is open must never force-delete a replacement at its path.
  const selection = [...viewer.selectionManager.getSnapshot().selectedPaths];
  const paths = Array.isArray(args.paths) ? args.paths : args.targetPath ? [args.targetPath] : selection;
  const nodes = paths.map(path => typeof path === 'string' ? registry?.getNode(path) : null);
  const isCurrent = () => viewer.registry === registry && viewer.currentModelRoot === root
    && paths.every((path, i) => typeof path === 'string' && registry?.getNode(path) === nodes[i])
    && (id !== 'layout.remove' || args.id || args.paths
      || selection.join('\n') === viewer.selectionManager.getSnapshot().selectedPaths.join('\n'));
  const confirm = (reason: string): boolean => {
    if (!isCurrent() || commandRegistry.enabled(id, forced, viewer) !== true) return false;
    confirmPointDelete(reason, async () => {
      if (!isCurrent()) return;
      const current = commandRegistry.enabled(id, args, viewer);
      if (current !== true && current.reason !== reason) {
        await executePointDelete(viewer, id, args, origin, dispatch); return;
      }
      if (dispatch) await dispatch(forced);
      else await commandRegistry.execute(id, forced, { viewer, origin });
    });
    return true;
  };
  // Loaded commands and decidable refusals must dispatch in this tick so a
  // following Undo cannot overtake Delete. A missing implementation is loaded
  // by execute itself; inspect its refusal before offering the same confirmation.
  if (enabled !== true && enabled.reason === COMMAND_LOADING_REASON) {
    const result = dispatch ? await dispatch(args) : await commandRegistry.execute(id, args, { viewer, origin });
    if (!result.ok && result.kind === 'disabled' && typeof result.reason === 'string') confirm(result.reason);
    return;
  }
  if (enabled !== true && confirm(enabled.reason)) return;
  if (dispatch) await dispatch(args);
  else await commandRegistry.execute(id, args, { viewer, origin });
}
