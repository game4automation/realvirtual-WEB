// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Synchronous closing without pulling the lazy grant store into startup. */
import { closedNativeOpenings as closed, nativeLifecycleHooks } from './rv-native-lifecycle-hooks';
export { closeNativeOpening, discardNativeRequests } from './rv-native-lifecycle-hooks';
export function isNativeOpeningClosed(openId: number): boolean { return closed.has(openId); }
export function registerNativeRequestDiscarder(discard: (openId: number) => void): void { nativeLifecycleHooks.discard = discard; }
export function registerNativeOpeningCloser(close: (openId: number) => void): void {
  nativeLifecycleHooks.close = close;
  for (const id of closed) close(id);
}
