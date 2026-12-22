// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Small startup seam. The store, dialog, settings and generator remain lazy. */
let revision = 0;
const listeners = new Set<() => void>();
export const nativeConsentRevision = () => revision;
export function subscribeNativeConsent(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function notifyNativeConsent(): void {
  revision++;
  for (const listener of listeners) listener();
}
