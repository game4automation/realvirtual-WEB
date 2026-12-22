// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import {
  _resetBlobStoreForTests, isPersistenceDismissed,
  listBlobs, onBlobStoreNotice, requestPersistence, type BlobStoreNotice,
} from '../src/core/storage/rv-opfs-blobs';
import { dismissPersistenceNotice } from '../src/core/storage/rv-persistence-dismiss';

function dismissVisible() {
  onBlobStoreNotice(n => { if (!isPersistenceDismissed(n)) dismissPersistenceNotice(n); })();
}

const key = 'rv-storage-persist-dismissed';
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.removeItem(key);
  _resetBlobStoreForTests();
});

function visible() {
  const keys: string[] = [];
  onBlobStoreNotice(n => { if (!isPersistenceDismissed(n)) keys.push(n.kind); })();
  return keys;
}

it('replays missing OPFS after a persistence grant and remount', async () => {
  vi.stubGlobal('navigator', { storage: { persist: async () => true } });
  await listBlobs();
  expect(await requestPersistence()).toBe(true);
  await vi.dynamicImportSettled();
  expect(visible()).toEqual(['no-opfs']);
});

it('withdraws only the refusal on grant and announces a relapse', async () => {
  const persist = vi.fn().mockResolvedValue(false);
  vi.stubGlobal('navigator', { storage: { persist } });
  const events: BlobStoreNotice[] = [];
  const off = onBlobStoreNotice(n => events.push(n));
  try {
    await listBlobs();
    expect(visible()).toEqual(['no-opfs']);
    dismissVisible();
    expect(sessionStorage.getItem(key)).toBe('no-opfs');
    expect(visible()).toEqual([]);
    await requestPersistence();
    expect(visible()).toEqual(['not-persisted']);
    dismissVisible();
    expect(sessionStorage.getItem(key)).toBe('no-opfs,not-persisted');
    persist.mockResolvedValueOnce(true);
    await requestPersistence();
    await vi.dynamicImportSettled();
    expect(sessionStorage.getItem(key)).toBe('no-opfs');
    expect(visible()).toEqual([]);
    await requestPersistence();
    expect(visible()).toEqual(['not-persisted']);
    expect(events.map(n => n.kind)).toEqual(['no-opfs', 'not-persisted', 'persist-ok', 'not-persisted']);
  } finally { off(); }
});

it('remembers a dismissal even with blocked session storage', async () => {
  vi.stubGlobal('sessionStorage', { getItem() { throw Error(); }, setItem() { throw Error(); } });
  vi.stubGlobal('navigator', { storage: { persist: async () => false } });
  await requestPersistence();
  dismissVisible();
  await requestPersistence();
  expect(visible()).toEqual([]);
});

it('forgets a previous session value when persistence is already granted', async () => {
  sessionStorage.setItem(key, 'not-persisted');
  _resetBlobStoreForTests();
  vi.stubGlobal('navigator', { storage: { persisted: async () => true, persist: vi.fn() } });
  await requestPersistence();
  await vi.dynamicImportSettled();
  expect(sessionStorage.getItem(key)).toBeNull();
});
