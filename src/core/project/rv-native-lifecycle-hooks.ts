// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Optional synchronous callbacks; native implementations install on demand.
 * Tombstones also cover an import still in flight when its opening closes. */
export const closedNativeOpenings = new Set<number>();
export const codeFreeMainLoads = new Set<number>();
export const completedNativeLoads = new Set<number>();
export const nativeOpeningReady = new Map<number, () => Promise<void>>();
export const nativeLifecycleHooks: {
  close?(openId: number): void;
  discard?(openId: number): void;
  loaded?(openId: number): void;
  markCreation?: typeof import('./rv-native-document-creation-context').markSceneDocumentCreation;
  document?: Pick<typeof import('./rv-native-document-state'),
    'completeNewEmptyOpening' | 'completeGeneratedEmptyOpening' | 'completeNativeDocumentSave'>;
} = {};
export function closeNativeOpening(openId: number): void {
  if (openId <= 0) return;
  closedNativeOpenings.add(openId);
  codeFreeMainLoads.delete(openId);
  completedNativeLoads.delete(openId);
  nativeOpeningReady.delete(openId);
  nativeLifecycleHooks.close?.(openId);
}
export function completeNativeLoad(openId: number): void {
  if (openId <= 0 || closedNativeOpenings.has(openId) || completedNativeLoads.has(openId)) return;
  completedNativeLoads.add(openId);
  nativeLifecycleHooks.loaded?.(openId);
}
export function discardNativeRequests(openId: number): void { nativeLifecycleHooks.discard?.(openId); }
