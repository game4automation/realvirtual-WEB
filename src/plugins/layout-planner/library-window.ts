// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The right-docked planner Library in the panel registry (plan-2578 P4,
 * ui-surfaces W2/W11): `ui.panel.list` lists it as `layout-planner`, the
 * toolbar Library button and its X are views of `ui.panel.toggle` /
 * `ui.panel.close`. Registered while the planner mode is active (the window
 * exists only there) and released when it ends or the plugin goes (plugins 4).
 * Closing only hides the panel, like its X always did — planner edit bindings
 * stay with the mode, not with the window.
 */

import type { RVViewer } from '../../core/rv-viewer';
import { createWindowFlag, registerDockedWindow, registerStoreWindow } from '../../core/hmi/register-window';
import { LAYOUT_PANEL_WIDTH } from '../../core/hmi/layout-constants';
import { alignClose, alignOpen, getAlignSnapshot, subscribeAlign } from './align/align-state';

export const LIBRARY_WINDOW_ID = 'layout-planner';

export function registerLibraryWindow(viewer: RVViewer): () => void {
  const lpm = viewer.leftPanelManager;
  return registerDockedWindow(lpm, LIBRARY_WINDOW_ID, {
    title: 'Library',
    open: () => { lpm.open(LIBRARY_WINDOW_ID, LAYOUT_PANEL_WIDTH, 'right'); },
  });
}

export const ALIGN_WINDOW_ID = 'layout-align';

/**
 * The planner Align tool window (plan-779) in the panel registry (plan-2578
 * fix 5, W2/W11), for the same lifetime as the Library: its toolbar button
 * and X are `ui.panel.toggle` / `ui.panel.close`. Opening loads the tool's
 * runtime first (its existing on-demand chunk), as the button always did.
 *
 * While the runtime loads, the open is a pending intent (plan-2578 fix 7,
 * Codex R2): the window counts as open, so a close, a toggle, leaving the
 * planner or the plugin's deactivation (the release) cancels it, and the
 * obsolete completion installs nothing and opens nothing — each open has its
 * generation and the completion checks it, the release and the command's
 * context before its first side effect.
 *
 * A failed load (rejected chunk) or a throwing install ends the pending intent
 * of ITS generation as well (plan-2578 fix 9, Codex N8): the window does not
 * stay "open" with nothing in it, and the next open loads again.
 * `loadRuntime` is the runtime chunk (default: the on-demand import).
 */
export function registerAlignWindow(
  viewer: RVViewer,
  loadRuntime: () => Promise<{ ensureAlignRuntime(viewer: RVViewer): void }> = () => import('./align/align-pick'),
): () => void {
  const pending = createWindowFlag();
  let generation = 0;
  let released = false;
  const cancelPending = (): void => { generation++; pending.set(false); };
  const off = registerStoreWindow(ALIGN_WINDOW_ID, {
    kind: 'tool',
    title: 'Align',
    shown: () => pending.get() || getAlignSnapshot().open,
    subscribe: (fn) => { const a = subscribeAlign(fn), b = pending.subscribe(fn); return () => { a(); b(); }; },
    open: async (_target, ctx) => {
      const gen = ++generation;
      pending.set(true);
      try {
        const m = await loadRuntime();
        if (released || gen !== generation || ctx.signal?.aborted || ctx.isCurrent?.() === false) {
          return 'The Align window was closed while it loaded';
        }
        m.ensureAlignRuntime(viewer);
        alignOpen();
      } finally {
        // Success, refusal, rejection or a throwing install: this open's intent is over.
        // A newer open (or a cancel) owns the flag when the generation moved on.
        if (gen === generation) pending.set(false);
      }
    },
    close: () => { cancelPending(); alignClose(); },
  });
  return () => { released = true; cancelPending(); off(); alignClose(); };
}
