// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { RVStorageModel, type StorageState } from '../../src/core/storage-locations/rv-storage-model';

const places = { groups: [0, 0, 0, 0, 1, 1, 1, 1] };
const costs = places.groups.map((_, i) => i);
const mu = (id: number) => ({ id, gen: 1 });
function mixed(random?: () => number): RVStorageModel {
  const m = new RVStorageModel(places, costs, undefined, random);
  for (const [slot, key] of [[2, 'B'], [1, 'A'], [4, 'A'], [0, 'A'], [5, 'C'], [3, 'C'], [6, 'B']] as const)
    expect(m.occupy(slot, mu(slot), 0, key)).toBeNull();
  return m;
}
describe('storage key index', () => {
  it('separates groups and keys and maintains FIFO after rebooking', () => {
    const m = mixed();
    expect(m.locateByKey(0, 'A', 'Fifo')).toBe(1);
    expect(m.locateByKey(1, 'A', 'Fifo')).toBe(4);
    expect(m.locateByKey(0, 'B', 'Fifo')).toBe(2);
    expect(m.locateByKey(1, 'B', 'Fifo')).toBe(6);
    expect(m.locateByKey(0, 'C', 'Fifo')).toBe(3);
    expect(m.locateByKey(1, 'C', 'Fifo')).toBe(5);
    expect(m.vacate(1)).toEqual(mu(1));
    expect(m.occupy(1, mu(1), 0, 'A')).toBeNull();
    expect(m.locateByKey(0, 'A', 'Fifo')).toBe(0);
    expect(m.stockByKey('A')).toBe(3);
    expect(m.stockByKey('A', 0)).toBe(2);
    expect(m.stockByKey('missing')).toBe(0);
    expect(m.stockByKey('A', 99)).toBe(0);
    expect(m.keys()).toEqual([['A', 3], ['B', 2], ['C', 2]]);
    expect(m.keys(1)).toEqual([['A', 1], ['B', 1], ['C', 1]]);
    expect(m.keys(99)).toEqual([]);
    m.vacate(2);
    expect(m.locateByKey(0, 'B', 'Fifo')).toBe('KeyNotFound');
    expect(m.keys(0)).toEqual([['A', 2], ['C', 1]]);
    m.occupy(2, mu(2), 0, 'B');
    expect(m.locateByKey(0, 'B', 'Fifo')).toBe(2);
  });
  it('rejects invalid keys atomically and normalizes empty keys', () => {
    const m = new RVStorageModel(places, costs);
    const token = m.reserve(0, 'owner') as number;
    const before = JSON.stringify(m.state);
    expect(m.occupy(0, mu(0), token, 'x'.repeat(257))).toBe('InvalidKey');
    expect(JSON.stringify(m.state)).toBe(before);
    expect(m.stock()).toBe(0);
    expect(m.keys()).toEqual([]);
    expect(m.occupy(0, mu(0), token, '')).toBeNull();
    expect(m.state.slots[0].key).toBeNull();
    expect(m.locateByKey(0, '', 'Fifo')).toBe('KeyNotFound');
    expect(m.locateByKey(99, '', 'Fifo')).toBe('UnknownGroup');
    expect(m.locate(0, 'Fifo')).toBe(0);
    expect(m.stockByKey('')).toBe(0);
    expect(m.occupy(1, mu(1), 0, 'x'.repeat(256))).toBeNull();
    expect(m.stockByKey('x'.repeat(256))).toBe(1);
  });
  it('selects deterministic random ranks and validates the generator', () => {
    let value = 0;
    const m = mixed(() => value);
    expect(m.locateByKey(0, 'A', 'Random')).toBe(1);
    value = 0.75;
    expect(m.locateByKey(0, 'A', 'Random')).toBe(0);
    for (const invalid of [1, -1, NaN, Infinity]) {
      value = invalid;
      expect(m.locateByKey(0, 'A', 'Random')).toBe('InvalidRandom');
    }
    expect(mixed().locateByKey(0, 'A', 'Random')).toBe('InvalidRandom');
  });
  it('rebuilds arbitrary snapshot order, accepts legacy slots and resets', () => {
    const a = mixed();
    const b = new RVStorageModel(places, costs, JSON.parse(JSON.stringify(a.state)) as StorageState);
    expect(b.keys()).toEqual(a.keys());
    expect(b.locateByKey(0, 'A', 'Fifo')).toBe(1);
    for (const m of [a, b]) { m.vacate(1); m.occupy(1, mu(1), 0, 'C'); }
    expect(b.state).toEqual(a.state);
    expect(b.keys()).toEqual(a.keys());
    const legacy = JSON.parse(JSON.stringify(a.state)) as StorageState;
    for (const slot of legacy.slots) delete slot.key;
    const old = new RVStorageModel(places, costs, legacy);
    expect(old.keys()).toEqual([]);
    expect(old.stock()).toBe(7);
    expect(old.locate(0, 'Fifo')).toBe(2);
    b.reset();
    expect(b.keys()).toEqual([]);
    expect(b.stockByKey('A')).toBe(0);
    expect(b.locateByKey(0, 'A', 'Fifo')).toBe('KeyNotFound');
    expect(b.state.slots.every(s => s.key === null)).toBe(true);
    b.occupy(7, mu(7), 0, 'A');
    expect(b.locateByKey(1, 'A', 'Fifo')).toBe(7);
  });
  it('preserves rank selection through internal-node deletions and reinsertions', () => {
    const n = 127;
    let value = 0;
    const m = new RVStorageModel({ groups: new Array<number>(n).fill(0) }, new Array<number>(n).fill(0), undefined, () => value);
    const order: number[] = [];
    for (let i = 0; i < n; i++) { m.occupy(i, mu(i), 0, 'A'); order.push(i); }
    for (let i = 0; i < 200; i++) {
      const rank = (i * 37) % order.length;
      value = (rank + 0.5) / order.length;
      expect(m.locateByKey(0, 'A', 'Random')).toBe(order[rank]);
      const slot = order.splice(rank, 1)[0];
      m.vacate(slot);
      expect(m.locateByKey(0, 'A', 'Fifo')).toBe(order[0]);
      m.occupy(slot, mu(slot), 0, 'A'); order.push(slot);
      expect(m.stockByKey('A')).toBe(n);
    }
  });
  it('bounds indexed work and memory with 24000 places and 50 keys', () => {
    const n = 24000;
    const m = new RVStorageModel({ groups: new Array<number>(n).fill(0) }, new Array<number>(n).fill(0));
    for (let i = 0; i < n; i++) m.occupy(i, mu(i), 0, String(i % 50));
    expect(m.keyIndexCapacity).toBe(4 * n);
    const before = m.steps;
    for (let i = 0; i < 1000; i++) {
      const slot = m.locateByKey(0, String(i % 50), 'Fifo');
      expect(slot).toBe(i);
      expect(m.vacate(slot as number)).toEqual(mu(i));
    }
    // AVL height at 480 nodes is < 14; deletion also updates the existing
    // occupied/free heaps (depth < 15). 100k allows generous headroom while
    // remaining 240 times below 1000 full scans of 24000 slots.
    expect(m.steps - before).toBeLessThan(100000);
    expect(m.keyIndexCapacity).toBe(4 * n);
    m.reset();
    // Many distinct keys still share the same four arrays.
    for (let i = 0; i < n; i++) m.occupy(i, mu(i), 0, String(i));
    expect(m.keys()).toHaveLength(n);
    expect(m.keyIndexCapacity).toBe(4 * n);
  });
});
