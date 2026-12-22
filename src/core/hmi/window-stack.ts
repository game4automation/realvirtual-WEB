// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * window-stack — the one Escape order and the one z order of every window
 * (plan-2578, contract ui-surfaces W8/W10).
 *
 * Two lists, one module:
 *  - the **Escape stack**: menus, popovers, dialogs, full-screen overlays and
 *    closable floating windows. Escape closes exactly `topEntry()`: the entry
 *    that PAINTS on top. Every entry has a paint layer — a floating window its
 *    z in the floating band (order + band, so a viewport change moves it), any
 *    other entry the z it declares (`layer`, default: the modal band). The
 *    highest layer closes first; on equal layers the newer (or raised) entry.
 *    So a popover painted below the floating band (an anchored popover at
 *    1250) waits for the windows above it, and a notice that appears after the
 *    full-screen Projects dashboard but paints beneath it does not take the
 *    Escape meant for the dashboard (Codex P2-4).
 *
 *    **Paint contexts (Codex re-check N1).** A z only orders surfaces inside one
 *    stacking context. The HMI shell (`HMIShell`, `HMI_SHELL_ZINDEX` = 1000) is
 *    one: everything rendered inside it — floating windows (portalled to
 *    `#rv-floating-panel-root`), the Projects dashboard, the overlay slot —
 *    paints as ONE layer at 1000 against whatever is portalled to
 *    `document.body` (MUI Dialog/Menu/Popover/Popper, the PDF viewer, the demo
 *    Welcome). So every entry names its context:
 *      - `'shell'`: painted inside the HMI shell; its `layer` orders it only
 *        against other shell entries;
 *      - `'body'`: portalled to `document.body`; its `layer` is a root z.
 *    The effective paint order compares the ROOT z first (a shell entry ranks
 *    as `HMI_SHELL_ZINDEX`, a body entry as its own layer); on an equal root z a
 *    body portal wins (it is appended after the app root, so it paints later);
 *    two shell entries compare their own layers. Hence a body-portalled popover
 *    at 10000 closes before a mobile floating window (shell, 10100) and before
 *    the Projects dashboard (shell, 10500) — it paints above both.
 *    A floating window is always `'shell'`. An entry without a `layer` is a MUI
 *    modal: `'body'` in the modal band. An entry WITH a `layer` must name its
 *    context (the type enforces it), so no surface can be ranked in the wrong one.
 *  - the **floating z order**: every open `FloatingPanel` (closable or not).
 *    Its z is `band.min + index`, so the band never overflows, a close
 *    renormalises the rest, and a viewport change (desktop ↔ mobile) moves all
 *    open windows into the other band without changing their order. More
 *    windows than the band holds share its floor (the oldest, see
 *    {@link windowZ}); the newest, and every raised window, keep a z of their own.
 *
 * ONE `keydown` listener on `window`, bubble phase, decides an Escape:
 *  1. `defaultPrevented` — a field or widget consumed it (autocomplete, inline
 *     edit): nothing.
 *  2. the target is editable (input, textarea, contenteditable) and not inside
 *     a MUI modal: nothing — typing Escape never closes the window around it.
 *  3. IME composition: nothing.
 *  4. the target is inside an open MUI modal, or the top entry is owned by MUI:
 *     MUI already closed it (and stopped propagation) or it is forced
 *     (`disableEscapeKeyDown`) — the stack consumes the key, nothing below closes.
 *  5. otherwise close exactly `topEntry()` and `preventDefault()`.
 *
 * Other Escape consumers are either local (they call `preventDefault()`) or act
 * only when {@link isEscapeClaimed} is false (scene tools, `selection.clear`).
 */

import { isEditableEvent } from '../rv-editable-target';
import { FLOATING_BAND_DESKTOP, FLOATING_BAND_MOBILE, HMI_SHELL_ZINDEX, MODAL_ZINDEX } from './layout-constants';
import { isEscapeClaimed, setEscapeClaimProvider } from '../engine/rv-escape-claim';

export type StackKind = 'menu' | 'popover' | 'dialog' | 'floating' | 'overlay';

/**
 * The stacking context a surface paints in (see the module header):
 * `'shell'` = inside the HMI shell (z 1000 against the body), `'body'` =
 * portalled to `document.body`.
 */
export type PaintContext = 'shell' | 'body';

interface StackEntryBase {
  id: string;
  kind: StackKind;
  /** Close request. A refusal (the window stays open) is the closer's business. */
  close(): void | Promise<void>;
  /**
   * 'dialog' entries owned by MUI: the stack never closes them itself (MUI owns
   * their Escape), but while one is on top the stack consumes Escape so nothing
   * below closes — forced dialogs with `disableEscapeKeyDown` included.
   */
  ownedByMui?: boolean;
}

/**
 * One Escape-stack entry. Either no `layer` (a floating window, whose layer is
 * its z in the floating band and whose context is the shell; or a MUI modal in
 * the modal band, `'body'`), or a declared `layer` together with the `context`
 * that layer is a z in.
 */
export type StackEntry = StackEntryBase & (
  | {
    /** Omitted: a floating window (band z, shell) or the modal band (`MODAL_ZINDEX`, body). */
    layer?: undefined;
    /** Only `'body'` (or nothing) fits an entry without a layer; ignored for 'floating'. */
    context?: 'body';
  }
  | {
    /**
     * The z the surface paints at inside its `context` — its place in the
     * Escape order (W8: visible order and Escape order are the same). Ignored
     * for 'floating' entries. A function is read at each Escape, for a surface
     * whose z follows the layout.
     */
    layer: number | (() => number);
    /** The stacking context `layer` is a z in. Ignored for 'floating' entries (always the shell). */
    context: PaintContext;
  }
);

const stack: StackEntry[] = [];
const floating: string[] = [];
let mobileBand = false;
let version = 0;
const listeners = new Set<() => void>();

function notify(): void {
  version++;
  for (const fn of [...listeners]) fn();
}

/** Re-render hook for hosts that show a z or a stack state (useSyncExternalStore). */
export function subscribeWindowStack(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export const getWindowStackVersion = (): number => version;

// ─── Escape stack ──────────────────────────────────────────────────────

/** Push an entry on top; returns its removal (removes only this exact entry). */
export function pushWindow(entry: StackEntry): () => void {
  ensureListener();
  stack.push(entry);
  notify();
  return () => {
    const i = stack.indexOf(entry);
    if (i < 0) return;
    stack.splice(i, 1);
    notify();
  };
}

/**
 * The paint layer of an entry INSIDE its context: a floating window's z in the
 * active band, else its declared z (no layer: the modal band).
 */
export function entryLayer(entry: StackEntry): number {
  if (entry.kind === 'floating') return windowZ(entry.id) ?? floatingBand().min;
  const layer = typeof entry.layer === 'function' ? entry.layer() : entry.layer;
  return layer ?? MODAL_ZINDEX;
}

/** The stacking context of an entry: floating windows are in the shell; no context declared = body. */
export function entryContext(entry: StackEntry): PaintContext {
  if (entry.kind === 'floating') return 'shell';
  return entry.context ?? 'body';
}

/**
 * The effective paint order of an entry as `[root z, tie rank, z inside the shell]`,
 * compared left to right: a shell entry ranks at the shell's root z
 * (`HMI_SHELL_ZINDEX`) and then by its own layer; a body entry ranks at its
 * own layer and, on an equal root z, above the shell (it is appended later).
 */
export function entryPaintOrder(entry: StackEntry): readonly [number, number, number] {
  const layer = entryLayer(entry);
  return entryContext(entry) === 'shell' ? [HMI_SHELL_ZINDEX, 0, layer] : [layer, 1, 0];
}

/** Compare two paint orders: < 0 below, 0 same place, > 0 above. */
function comparePaintOrder(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * The entry Escape closes next: the one that paints on top (effective paint
 * order across the shell and body contexts); on a tie the newest (or last raised).
 */
export function topEntry(): StackEntry | undefined {
  let top: StackEntry | undefined;
  let topOrder: readonly number[] = [-Infinity, -Infinity, -Infinity];
  for (const entry of stack) {
    const order = entryPaintOrder(entry);
    if (comparePaintOrder(order, topOrder) >= 0) { top = entry; topOrder = order; }
  }
  return top;
}

/** Read-only view for tests and diagnostics, bottom first. */
export const stackEntries = (): readonly StackEntry[] => [...stack];

// ─── Floating z order ──────────────────────────────────────────────────

/** The z band floating windows use in the current layout. */
export function floatingBand(isMobile = mobileBand): { min: number; max: number } {
  return isMobile ? FLOATING_BAND_MOBILE : FLOATING_BAND_DESKTOP;
}

/**
 * Switch the floating band (from `useMobileLayout`). All open windows move into
 * the other band; their order stays. Idempotent, so every panel may call it.
 */
export function setFloatingBandMobile(isMobile: boolean): void {
  if (mobileBand === isMobile) return;
  mobileBand = isMobile;
  notify();
}

/** An open floating window joins the z order on top; returns its removal. */
export function trackFloating(id: string): () => void {
  const i = floating.indexOf(id);
  if (i >= 0) floating.splice(i, 1);
  floating.push(id);
  notify();
  return () => {
    const j = floating.indexOf(id);
    if (j < 0) return;
    floating.splice(j, 1);
    notify();
  };
}

/**
 * The z of an open floating window inside the active band, `undefined` when not tracked.
 *
 * Up to the band's capacity every window has its own z (`band.min + index`).
 * Beyond it (Codex P3-4) the OLDEST windows share the floor and the newest
 * `capacity - 1` keep distinct z, so the top window (newest or last raised,
 * the one Escape closes) has the ceiling alone and really paints on top. Only
 * the windows on the floor paint among themselves in DOM order; Escape never
 * reaches them before closes have given each its own z again.
 */
export function windowZ(id: string, isMobile = mobileBand): number | undefined {
  const i = floating.indexOf(id);
  if (i < 0) return undefined;
  const band = floatingBand(isMobile);
  const overflow = Math.max(0, floating.length - (band.max - band.min + 1));
  return band.min + Math.max(0, i - overflow);
}

/**
 * Bring a window to the front: top of the z order and of the Escape stack (W10).
 * Returns its new z (the band floor when the id is not a tracked floating window).
 */
export function raiseWindow(id: string): number {
  let changed = false;
  const f = floating.indexOf(id);
  if (f >= 0 && f !== floating.length - 1) { floating.splice(f, 1); floating.push(id); changed = true; }
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].id !== id) continue;
    if (i !== stack.length - 1) { stack.push(stack.splice(i, 1)[0]); changed = true; }
    break;
  }
  if (changed) notify();
  return windowZ(id) ?? floatingBand().min;
}

// ─── Escape ────────────────────────────────────────────────────────────

/** Keep global model shortcuts out of dialogs, including during focus transfer. */
export function isDialogKey(e: KeyboardEvent): boolean {
  if (stack.some(entry => entry.kind === 'dialog')) return true;
  const target = e.composedPath?.()[0] ?? e.target;
  return !!(target as Element | null)?.closest?.('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
}

/** Inside an open MUI modal (Dialog, Modal, Menu, Popover, Drawer). */
function insideMuiModal(t: EventTarget | null): boolean {
  if (!t || typeof (t as Element).closest !== 'function') return false;
  return !!(t as Element).closest('.MuiModal-root:not(.MuiModal-hidden)');
}

/**
 * For the remaining local Escape consumers (scene tools, `selection.clear`):
 * true when the event was already consumed, the target is inside a MUI modal,
 * or a stack entry exists — they must then do nothing. Engine code asks the same
 * question through `engine/rv-escape-claim.ts`, which this module feeds.
 */
export { isEscapeClaimed };
setEscapeClaimProvider((e) => stack.length > 0 || insideMuiModal(e.target));

function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  if (e.defaultPrevented) return;
  if (e.isComposing || e.keyCode === 229) return;
  const inMui = insideMuiModal(e.target);
  const origin = e.composedPath()[0] ?? e.target;
  // Preserve Escape-to-close from non-text input controls, including checkboxes.
  const nonTextInput = origin instanceof HTMLInputElement
    && ['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file', 'image'].includes(origin.type);
  if (!inMui && !nonTextInput && isEditableEvent(e)) return;
  const top = topEntry();
  if (inMui || top?.ownedByMui) { e.preventDefault(); return; }
  if (!top) return;
  e.preventDefault();
  void top.close();
}

let installed = false;
function ensureListener(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('keydown', onKeyDown);
}

/** Tests only: empty both lists and the band (the listener stays, it is inert when empty). */
export function _resetWindowStack(): void {
  stack.length = 0;
  floating.length = 0;
  mobileBand = false;
  notify();
}
