// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import { isEditableEvent } from '../rv-editable-target';
import type { TreeNode } from './hierarchy-utils';

let loaded: typeof import('./reference-drag') | undefined;
let loading: Promise<typeof loaded> | undefined;

/** Preload on the first Shift; gestures only arm after the module is ready. */
export function loadReferenceDrag() {
  return loading ??= import('./reference-drag').then(module => (loaded = module), error => {
    console.warn('Could not load reference drag', error);
    return undefined;
  });
}

function onFirstShift(event: KeyboardEvent): void {
  if (event.key !== 'Shift' || isEditableEvent(event)) return;
  window.removeEventListener('keydown', onFirstShift);
  void loadReferenceDrag();
}
window.addEventListener('keydown', onFirstShift, { passive: true });

export function referenceDragPending(): boolean { return loaded?.active() ?? false; }

export function consumeReferenceDragClick(node: TreeNode, viewer?: RVViewer): boolean {
  return loaded?.consumeReferenceDragClick(node, viewer) ?? false;
}

/** Shift held before page load also starts preloading; that gesture keeps normal selection. */
export function startReferenceDrag(event: React.PointerEvent, node: TreeNode, viewer?: RVViewer): boolean {
  if (!event.shiftKey || event.button !== 0) return false;
  if (loaded) return loaded.start(event, node, viewer);
  void loadReferenceDrag();
  return false;
}
