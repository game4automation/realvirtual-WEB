// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * search-shortcut — keyboard route to the global search (BottomBar).
 *
 * `/` (Onshape pattern) and Ctrl/Cmd+K (familiar command-palette pattern)
 * expand + focus the global search field. Pure predicate so the guard is
 * unit-testable: it must NEVER fire while the user is typing in any input
 * context (input, textarea, contenteditable) — otherwise `/` steals focus
 * mid-sentence. The caller `preventDefault()`s on a match (Firefox quick
 * find, double-typed `/`).
 */

import { isEditableEvent, type EditableEvent } from '../rv-editable-target';
export { isEditableTarget, isEditableEvent } from '../rv-editable-target';

/** Structural event subset — accepts both DOM KeyboardEvent and test doubles. */
export interface SearchShortcutEvent extends EditableEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
}

/**
 * True when this keydown should open the global search:
 * bare `/` or Ctrl/Cmd+K — and the focus is NOT in an editable element.
 */
export function isSearchShortcut(e: SearchShortcutEvent): boolean {
  const isSlash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey;
  const isCtrlK = (e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey) && !e.altKey;
  if (!isSlash && !isCtrlK) return false;
  return !isEditableEvent(e);
}

/**
 * A search shortcut nobody claimed yet — what a bubble-phase consumer asks.
 *
 * The open Projects dashboard claims `/` and Ctrl/Cmd+K for its own search
 * field in the capture phase and marks the event with `preventDefault()`
 * (plan-507 F12). The global search (BottomBar) listens in the bubble phase on
 * the same document, so without this guard one key press would focus two
 * fields and the scene search, mounted later, would win.
 */
export function isUnclaimedSearchShortcut(e: SearchShortcutEvent & { defaultPrevented: boolean }): boolean {
  return !e.defaultPrevented && isSearchShortcut(e);
}
