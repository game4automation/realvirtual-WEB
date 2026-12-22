// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

let requested = false;
const listeners = new Set<() => void>();
export function shareDialogRequested(): boolean { return requested; }
function setRequested(value: boolean): void {
  if (requested === value) return;
  requested = value;
  for (const cb of listeners) cb();
}
export function requestShareDialog(): void { setRequested(true); }
export function clearShareDialog(): void { setRequested(false); }
export function subscribeShareDialog(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
