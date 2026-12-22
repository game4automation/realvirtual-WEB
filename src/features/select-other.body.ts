// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { ContextMenuItem, ContextMenuTarget } from '../core/hmi/context-menu-store';
import { isReleased } from '../core/rv-release-gate';

const SELECT_OTHER = 'select-other';

function rows(viewer: RVViewer, target: ContextMenuTarget): ContextMenuItem[] {
  const candidates = target.pickCandidates;
  // Action-only front hits are already absent from pickAll, so a single different
  // node suffices. A blocker has no foreground selection to compare against.
  if (!candidates || (!target.candidatesOnly && !candidates.some(c => c.node !== target.node))) return [];
  return candidates.map(({ node, path, rank, name, types, distance }) => ({
    id: `select-other:${path}`,
    label: [rank, name || path, types.join(', '), `${distance.toFixed(3)} m`].filter(Boolean).join(' · '),
    command: { id: 'selection.select', args: () => ({ path }) },
    onPreviewEnter() {
      const picker = viewer.raycastManager;
      if (!picker) return;
      // Claim hover only once the overlay has been created successfully.
      viewer.highlighter.highlight(node, false, {
        visual: 'overlay', includeChildDrives: !!node.userData.realvirtual?.LayoutObject,
      });
      picker.holdHover = true;
      picker.hoverPreviewActive = true;
    },
    onPreviewLeave() {
      const picker = viewer.raycastManager;
      if (!picker) return;
      let restored = false;
      try {
        if (!target.candidatesOnly) {
          viewer.highlighter.highlight(target.node, false, { includeChildDrives: !!target.extras.LayoutObject });
          restored = true;
        }
      } finally {
        picker.hoverPreviewActive = false;
        if (!restored) {
          picker.holdHover = false;
          viewer.highlighter.clear();
        }
      }
    },
  }));
}

export function activate(viewer: RVViewer): void | false {
  if (!isReleased('selection.selectOther')) return false;
  if (viewer.getPlugin(SELECT_OTHER)) return;
  const menu = viewer.contextMenu;
  let unsubscribe: (() => void) | undefined;
  function attach() {
    if (unsubscribe) return;
    menu.register({
      pluginId: SELECT_OTHER,
      items: [{
        id: SELECT_OTHER, label: 'Select other', order: 3,
        condition: target => !!target.pickCandidates?.length && isReleased('selection.selectOther'),
        children: target => rows(viewer, target),
      }],
    });
    // A replacement may have no foreground of its own. Boot takes its new
    // highlight after open returns, so release the previous one here.
    let previous: ContextMenuTarget | null = null;
    unsubscribe = menu.subscribe(() => {
      const { target } = menu.getSnapshot();
      const picker = viewer.raycastManager;
      const foreground = target?.pickCandidates && !target.candidatesOnly ? target : null;
      const release = previous && previous.node !== foreground?.node;
      previous = foreground;
      if (release && picker?.holdHover) {
        picker.holdHover = false;
        try {
          viewer.highlighter.clear();
        } catch (error) {
          console.warn('[Select other] Failed to clear the context highlight', error);
        }
      }
    });
  }
  function detach() {
    menu.unregister(SELECT_OTHER);
    unsubscribe?.();
    unsubscribe = undefined;
  }
  viewer.use({
    id: SELECT_OTHER, core: true,
    onActivate: attach, onDeactivate: detach,
    onModelCleared: () => menu.close(),
    dispose: detach,
  }, 'core');
  attach();
}
