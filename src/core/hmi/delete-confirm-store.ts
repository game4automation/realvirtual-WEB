// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ConfirmAction } from './ConfirmActionDialog';

let action: ConfirmAction | null = null;
/** Settles the open `askConfirm` question; null when the open dialog is not a promise question. */
let pending: ((ok: boolean) => void) | null = null;
const listeners = new Set<() => void>();
export const deleteConfirmSnapshot = () => action;
export const subscribeDeleteConfirm = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function closeDeleteConfirm(): void {
  // X, Escape, backdrop and Cancel all end here: an unanswered question is a "no" (ui-surfaces W4/W8/W9).
  const settle = pending; pending = null;
  action = null; for (const listener of listeners) listener();
  settle?.(false);
}
/** Uses the product's existing destructive-action dialog and Cancel default. */
export function confirmPointDelete(message: string, onConfirm: () => Promise<void>): void {
  action = { title: 'Delete shared point?', message: `${message} Delete the point, remove its path entries and remove its ST binding?`,
    confirmLabel: 'Delete point', onConfirm };
  for (const listener of listeners) listener();
}

/**
 * Ask a yes/no question in the same dialog (plan-2852 P1b B): resolves true only on the confirm button; X, Escape,
 * the backdrop and Cancel resolve false. A newer question answers the older one with "no" — the last click wins.
 */
export function askConfirm(question: { title: string; message: string; confirmLabel: string }): Promise<boolean> {
  const replaced = pending; pending = null;
  return new Promise<boolean>(resolve => {
    const settleOnce = (ok: boolean): void => { if (pending === settleOnce) pending = null; resolve(ok); };
    pending = settleOnce;
    action = { ...question, onConfirm: () => { if (pending === settleOnce) pending = null; resolve(true); } };
    for (const listener of listeners) listener();
    replaced?.(false);
  });
}
