// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { removeSessionStorage, writeSessionStorage } from '../rv-safe-storage';
import { persistence, type BlobStoreNotice } from './rv-opfs-blobs';

function save(): void {
  if (persistence.dismissed.size) writeSessionStorage(persistence.key, [...persistence.dismissed].join(','));
  else removeSessionStorage(persistence.key);
}

export function dismissPersistenceNotice(shown: BlobStoreNotice): void {
  if (persistence.active.get(shown.kind) !== shown) return;
  persistence.dismissed.add(shown.kind);
  save();
}

export function persistenceGranted(): void {
  if (persistence.dismissed.delete('not-persisted')) save();
  if (persistence.active.delete('not-persisted')) {
    persistence.notify({ kind: 'persist-ok', message: '' }, { once: false });
  }
}
