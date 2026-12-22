// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Thrown by {@link SignalStore.renameSignal} when the target name is taken. */
export class SignalRenameCollisionError extends Error {
  constructor(readonly oldName: string, readonly newName: string) {
    super(`Cannot rename signal "${oldName}" to "${newName}": a signal named "${newName}" already exists`);
    this.name = 'SignalRenameCollisionError';
  }
}

/**
 * A Map that counts removals (`delete` of a present key, `clear` of a non-empty
 * map) — what lets {@link SignalStore.buildIndex} stay incremental without
 * tracking every write site of the path index.
 */
export class RemovalCountingMap<K, V> extends Map<K, V> {
  removals = 0;
  override delete(key: K): boolean {
    const removed = super.delete(key);
    if (removed) this.removals++;
    return removed;
  }
  override clear(): void {
    if (this.size > 0) this.removals++;
    super.clear();
  }
}
