// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Test helpers for registered windows (plan-2578 P4, commands-mcp 2).
 *
 * A registered window's toggle, X and Escape always dispatch `ui.panel.*`
 * through the command registry — there is no direct fallback any more. A test
 * that mounts a window body alone therefore registers its opener: the real one
 * where the test can (e.g. `registerCoreWindows`), else a stand-in that does
 * what the body's parent would do. Preloading the commands makes a click act in
 * the same tick (a loaded command runs synchronously up to the opener).
 */

import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../../src/core/hmi/ui-panel-commands';
import { registerWindow, type WindowKind } from '../../src/core/hmi/register-window';

export const WINDOW_COMMAND_IDS = ['ui.panel.open', 'ui.panel.close', 'ui.panel.toggle', 'ui.panel.list'] as const;

/** Register and load `ui.panel.*` (call in `beforeAll`). */
export async function preloadWindowCommandsForTests(): Promise<void> {
  ensureUiPanelCommandsRegistered(commandRegistry);
  await commandRegistry.preload([...WINDOW_COMMAND_IDS]);
}

export interface StandInWindow {
  /** What the body's parent does on close (the X of the body alone). */
  close(): void;
  /** What the parent does on open; absent: an open is refused. */
  open?(): void;
  /** Open state; default: open until closed. */
  isOpen?(): boolean;
  kind?: WindowKind;
  title?: string;
  /**
   * A window that may not close (W5, ControlWindow): its toggle collapses and expands it, a close
   * is refused with this reason — what the real opener of such a window declares.
   */
  collapseRefusal?: string;
}

/**
 * A stand-in opener for a window body mounted alone, under the body's fixed
 * `panelId`. Returns the release (call it in `afterEach`).
 */
export function registerStandInWindow(panelId: string, w: StandInWindow): () => void {
  let shown = true;
  return registerWindow(panelId, {
    kind: w.kind ?? 'tool',
    title: w.title ?? panelId,
    isOpen: () => (w.isOpen ? w.isOpen() : shown),
    ...(w.collapseRefusal ? { collapseInsteadOfClose: true, closeRefusal: () => w.collapseRefusal } : {}),
    setOpen: (open) => {
      if (!open) { shown = false; w.close(); return; }
      if (!w.open) return 'The stand-in window opens from its test only';
      shown = true;
      w.open();
    },
  });
}
