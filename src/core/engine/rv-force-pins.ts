// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../../interfaces/base-industrial-interface';

/**
 * Counts accepted pin and fault changes, including equal re-forcing.
 * The test scope reads revisions to detect foreign writers.
 * Revisions survive clear() so old bookings cannot match a reloaded model.
 */
export class ForcePins extends Map<string, SignalValue> {
  private readonly revisions = new Map<string, number>();

  constructor(entries?: Iterable<readonly [string, SignalValue]> | null) {
    super();
    if (entries) {
      for (const [name, value] of entries) this.set(name, value);
    }
  }

  /** Return zero for a name that has never changed. */
  revisionOf(name: string): number {
    return this.revisions.get(name) ?? 0;
  }

  /** Record a pin or fault change before external callbacks run. */
  bump(name: string): void {
    this.revisions.set(name, this.revisionOf(name) + 1);
  }

  /** Remove a fault and record the change before callers notify listeners. */
  deleteFault<T>(faults: Map<string, T>, name: string): boolean {
    if (!faults.delete(name)) return false;
    this.bump(name);
    return true;
  }

  /** Advance every affected revision before discarding all faults. */
  clearFaults<T>(faults: Map<string, T>): void {
    for (const name of faults.keys()) this.bump(name);
    faults.clear();
  }

  /** Move a fault, invalidating bookings under both names. */
  renameFault<T>(faults: Map<string, T>, oldName: string, newName: string): boolean {
    if (oldName === newName || !faults.has(oldName)) return false;
    const fault = faults.get(oldName)!;
    faults.delete(oldName);
    faults.set(newName, fault);
    this.bump(oldName);
    this.bump(newName);
    return true;
  }

  override set(name: string, value: SignalValue): this {
    this.bump(name);
    return super.set(name, value);
  }

  override delete(name: string): boolean {
    if (!this.has(name)) return false;
    this.bump(name);
    return super.delete(name);
  }

  override clear(): void {
    for (const name of this.keys()) this.bump(name);
    super.clear();
  }

  /** Silently restore pins, counting only added, removed or changed values. */
  replace(pins: ReadonlyMap<string, SignalValue>): void {
    for (const [name, value] of this) {
      if (!pins.has(name) || pins.get(name) !== value) this.bump(name);
    }
    for (const name of pins.keys()) {
      if (!this.has(name)) this.bump(name);
    }
    // Snapshot first because the supplied map can be this map itself.
    const replacement = new Map(pins);
    super.clear();
    for (const [name, value] of replacement) super.set(name, value);
  }
}
