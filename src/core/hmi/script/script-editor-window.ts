// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The WebComponent Script Editor in the panel registry (plan-2578 P4, W3): a
 * context window for the node whose script it edits. The target is that node's
 * address (never a path or name fallback, node-identity); one window, another
 * node retargets it, the same node on a toggle closes it. Registered by the
 * WebComponent plugin, released on its dispose (plugins 4).
 */

import type { RVViewer } from '../../rv-viewer';
import { nodeTargets, registerStoreWindow } from '../register-window';
import { closeScriptEditor, getScriptEditorState, openScriptEditor, subscribeScriptEditor } from './script-editor-store';

export const SCRIPT_EDITOR_WINDOW = 'script-editor';

export function registerScriptEditorWindow(viewer: RVViewer): () => void {
  const { addressOf, pathOf } = nodeTargets(viewer);
  return registerStoreWindow(SCRIPT_EDITOR_WINDOW, {
    kind: 'context',
    title: 'Script Editor',
    shown: () => { const s = getScriptEditorState(); return s.open && (addressOf(s.nodePath) ?? true); },
    subscribe: subscribeScriptEditor,
    close: closeScriptEditor,
    open: (target) => {
      if (target === undefined) { openScriptEditor(); return; }
      const path = pathOf(target);
      if (!path) return `No node at '${target}'`;
      openScriptEditor(path);
    },
  });
}