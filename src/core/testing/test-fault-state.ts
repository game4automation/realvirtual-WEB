// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { SignalOverlay } from '../engine/rv-signal-overlay';
import type { SignalStore } from '../engine/rv-signal-store';

export interface TestFaultEntry {
  overlay: SignalOverlay;
  revision: number;
  scopeToken?: string;
  owned: boolean;
  settled: boolean;
  stillMine(): boolean;
  revert(): void;
}
const tables = new WeakMap<SignalStore, Map<string, TestFaultEntry>>();
export function testFaultTable(store: SignalStore): Map<string, TestFaultEntry> {
  let table = tables.get(store);
  if (!table) { table = new Map(); tables.set(store, table); }
  for (const [name, entry] of table) {
    if (store.getScenarioFaults().get(name) !== entry.overlay) table.delete(name);
  }
  return table;
}
export function activeTestFaultNames(store: SignalStore | null | undefined): string[] {
  return store ? [...testFaultTable(store).keys()] : [];
}
