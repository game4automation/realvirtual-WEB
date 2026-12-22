// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import type { TreeNode } from './hierarchy-utils';
import { armNodeLinkDrag, consumeNodeLinkDragClick, getLastNodeLinkDragResult,
  getNodeLinkDragPhase } from './node-link-drag-store';
import { getActiveEditTarget, getEditTargetVersion } from './rv-edit-target';

/** Reference linking is available in every mode; structural HTML dragging stays editor-only. */
export function start(event: React.PointerEvent, node: TreeNode, viewer?: RVViewer): boolean {
  if (!event.shiftKey || event.button !== 0 || !node.path) return false;
  if (event.target instanceof Element && event.target.closest('button, a, input, [role="button"], [role="checkbox"]')) return false;
  const sourceNode = viewer?.registry?.getNodeExact(node.path);
  if (!sourceNode) return false; // File-tree and synthetic rows cannot name a scene reference.
  event.stopPropagation();
  const editTarget = getActiveEditTarget();
  armNodeLinkDrag({ sourcePath: node.path, sourceNode, purpose: 'reference', editTarget,
    editTargetVersion: getEditTargetVersion(), documentKey: editTarget.documentKey }, event.clientX, event.clientY);
  return true;
}

/** Only a completed drop suppresses the source row's one trailing selection click. */
export function consumeReferenceDragClick(node: TreeNode, viewer?: RVViewer): boolean {
  return consumeNodeLinkDragClick({ sourcePath: node.path ?? '',
    sourceNode: node.path ? viewer?.registry?.getNodeExact(node.path) ?? undefined : undefined })
    && getLastNodeLinkDragResult() === 'dropped';
}


export function active(): boolean { return getNodeLinkDragPhase() !== 'idle'; }
