// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { WriterIdentity } from './rv-signal-store';

type AppliedWriteCallback = (writer: WriterIdentity | undefined) => void;
interface AppliedWriteEntry { name: string; callback: AppliedWriteCallback }

/** Accepted writes, including unchanged levels; separate from value-change events.
 * Owned by the SignalStore, which delegates subscribe / rename / delete / clear here. */
export class AppliedWriteObservers {
  private readonly byName = new Map<string, Set<AppliedWriteEntry>>();

  /** True when `name` has an observer (accepted bulk members are collected only for those). */
  has(name: string): boolean { return this.byName.has(name); }

  /** Notify the observers of one name. Allocation-free: the pre-built entries are iterated in place. */
  notify(name: string, writer: WriterIdentity | undefined): void {
    const writes = this.byName.get(name);
    if (writes) for (const entry of writes) entry.callback(writer);
  }

  /** Observe accepted value writes without generating phantom value-change events.
   * Used for ownership hand-back: a local writer can resume with the same level. */
  subscribe(name: string, callback: AppliedWriteCallback): () => void {
    let entries = this.byName.get(name);
    if (!entries) this.byName.set(name, entries = new Set());
    const entry = { name, callback };
    entries.add(entry);
    return () => {
      const current = this.byName.get(entry.name);
      current?.delete(entry);
      if (current?.size === 0) this.byName.delete(entry.name);
    };
  }

  /** Re-point the observers of a renamed signal; the unsubscribe closures follow through `entry.name`. */
  rename(oldName: string, newName: string): void {
    const writes = this.byName.get(oldName);
    if (!writes) return;
    this.byName.delete(oldName);
    let target = this.byName.get(newName);
    if (!target) this.byName.set(newName, target = new Set());
    for (const entry of writes) { entry.name = newName; target.add(entry); }
  }

  delete(name: string): void { this.byName.delete(name); }

  clear(): void { this.byName.clear(); }
}
