// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Optional display metadata, separate from the authoritative hash list. Never code or origin. */
export const NATIVE_GRANT_LABELS_KEY = 'rv-native-grant-labels:v1';
export interface NativeGrantLabel { label: string; at: number }
type StorageAccess = () => Pick<Storage, 'getItem' | 'setItem'> | undefined;
export function readNativeGrantLabels(storage: StorageAccess): Record<string, NativeGrantLabel> {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(NATIVE_GRANT_LABELS_KEY) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([key, value]) => /^[a-f0-9]{64}$/.test(key)
      && value && typeof value.label === 'string' && typeof value.at === 'number' && Number.isFinite(value.at)));
  } catch { return {}; }
}
export function writeNativeGrantLabels(storage: StorageAccess, labels: Record<string, NativeGrantLabel>): void {
  try { storage()?.setItem(NATIVE_GRANT_LABELS_KEY, JSON.stringify(labels)); }
  catch { /* Optional labels cannot turn a failed durable write into a grant. */ }
}
