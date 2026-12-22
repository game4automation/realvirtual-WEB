// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { moveSection, type AxisLimits } from './stacker-crane-time';
import { gridCapacity, gridCoordinate, gridPosition, type StorageGridConfig, type GridError } from './rv-storage-grid';

export function gridSlots(c: StorageGridConfig): { groups: number[] } | GridError {
  const n = gridCapacity(c);
  if (typeof n === 'string') return n;
  const groups = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const p = gridCoordinate(c, i);
    if (typeof p === 'string') return p;
    groups[i] = p.group;
  }
  return { groups };
}
/** Costs are seconds from the group's handover, with simultaneous travel and lift. */
export function gridTravelCosts(c: StorageGridConfig, travel: AxisLimits, lift: AxisLimits): number[] | GridError | 'InvalidKinematics' {
  if (![travel.speed, travel.acceleration, lift.speed, lift.acceleration].every(v => Number.isFinite(v) && v > 0)) return 'InvalidKinematics';
  const n = gridCapacity(c);
  if (typeof n === 'string') return n;
  const costs = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const p = gridPosition(c, i);
    if (typeof p === 'string') return p;
    costs[i] = moveSection({ x: 0, z: 0 }, { x: p.along, z: p.up }, { travel, lift }).duration;
  }
  return costs;
}

/** Fixed-capacity indexed heap: removal never leaves stale reserved entries behind. */
export class RVStorageIndex {
  private heap: Int32Array;
  private positions: Int32Array;
  size = 0;
  steps = 0;
  constructor(capacity: number, private less: (a: number, b: number) => boolean) {
    this.heap = new Int32Array(capacity);
    this.positions = new Int32Array(capacity).fill(-1);
  }
  private before(a: number, b: number): boolean { this.steps++; return this.less(a, b); }
  private swap(a: number, b: number): void {
    const v = this.heap[a]; this.heap[a] = this.heap[b]; this.heap[b] = v;
    this.positions[this.heap[a]] = a; this.positions[v] = b;
  }
  add(slot: number): void {
    if (this.positions[slot] >= 0) return;
    let p = this.size++; this.heap[p] = slot; this.positions[slot] = p;
    while (p > 0) {
      const parent = (p - 1) >> 1;
      if (!this.before(this.heap[p], this.heap[parent])) break;
      this.swap(p, parent); p = parent;
    }
  }
  remove(slot: number): void {
    let p = this.positions[slot];
    if (p < 0) return;
    this.positions[slot] = -1;
    const last = this.heap[--this.size];
    if (p === this.size) return;
    this.heap[p] = last; this.positions[last] = p;
    while (p > 0 && this.before(this.heap[p], this.heap[(p - 1) >> 1])) {
      const parent = (p - 1) >> 1; this.swap(p, parent); p = parent;
    }
    for (;;) {
      let child = p * 2 + 1;
      if (child >= this.size) break;
      if (child + 1 < this.size && this.before(this.heap[child + 1], this.heap[child])) child++;
      if (!this.before(this.heap[child], this.heap[p])) break;
      this.swap(p, child); p = child;
    }
  }
  first(): number { this.steps++; return this.size ? this.heap[0] : -1; }
  random(value: number): number { this.steps++; return this.heap[Math.floor(value * this.size)]; }
}
