// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { RVStorageKeyForest } from './rv-storage-key-index';
import { RVStorageIndex } from './rv-storage-strategy';

export interface StorageMu { id: number; gen: number }
export interface StorageSlot { mu: StorageMu | null; seq: number; reservation: number; owner: string | null; key?: string | null }
export interface StorageState {
  slots: StorageSlot[]; nextSeq: number; nextReservation: number;
  /** Separates reset lifetimes while resetting the per-lifetime counter. */
  reservationEpoch: number;
}
export interface StoragePlaces { groups: readonly number[]; enabled?: readonly boolean[] }
export type StorageError = 'IndexOutOfRange' | 'SlotOccupied' | 'SlotEmpty' | 'SlotReserved'
  | 'UnknownReservation' | 'ReservationOwnerMismatch' | 'MuAlreadyStored' | 'SlotDisabled'
  | 'UnknownGroup' | 'GroupFull' | 'GroupEmpty' | 'InvalidRandom' | 'CounterExhausted' | 'InvalidMu' | 'InvalidKey' | 'KeyNotFound';
interface GroupIndex { free: RVStorageIndex; occupied: RVStorageIndex; capacity: number; stock: number; keys: Map<string, { root: number }> }

export class RVStorageModel {
  readonly state: StorageState;
  private stockListeners = new Set<() => void>();
  private availabilityListeners = new Set<() => void>();
  /** Runtime observers of shared occupancy; no control or movement is performed here. */
  onStockChanged(listener: () => void): () => void {
    this.stockListeners.add(listener);
    return () => { this.stockListeners.delete(listener); };
  }
  /** Occupancy and reservation changes can unblock a waiting Timed order. */
  onAvailabilityChanged(listener: () => void): () => void {
    this.availabilityListeners.add(listener);
    return () => { this.availabilityListeners.delete(listener); };
  }
  private availabilityChanged(): void { for (const listener of this.availabilityListeners) listener(); }
  private stockChanged(): void {
    for (const listener of this.stockListeners) listener();
    this.availabilityChanged();
  }
  private keyForest: RVStorageKeyForest;
  private groups = new Map<number, GroupIndex>();
  private placeGroups: number[];
  private enabled: boolean[];
  private muRefs: StorageMu[];
  private hashSlots: Int32Array;
  private hashIds: Float64Array;
  private hashGens: Float64Array;
  private reservationSlots = new Map<number, number>();

  constructor(places: StoragePlaces, private costs: readonly number[], state?: StorageState, private random?: () => number) {
    const n = places.groups.length;
    if (costs.length !== n || costs.some(v => !Number.isFinite(v)) ||
        places.groups.some(v => !Number.isInteger(v) || v < 0) ||
        (places.enabled && places.enabled.length !== n)) throw new Error('InvalidPlaces');
    this.placeGroups = Array.from(places.groups);
    this.enabled = Array.from({ length: n }, (_, i) => places.enabled?.[i] ?? true);
    this.state = state ?? { slots: Array.from({ length: n }, () => ({ mu: null, seq: 0, reservation: 0, owner: null })),
      nextSeq: 1, nextReservation: 1, reservationEpoch: 0 };
    if (this.state.slots.length !== n) throw new Error('InvalidSnapshot');
    this.keyForest = new RVStorageKeyForest(n, slot => this.state.slots[slot].seq);
    this.muRefs = Array.from({ length: n }, () => ({ id: 0, gen: 0 }));
    let size = 1; while (size < n * 4) size *= 2;
    this.hashSlots = new Int32Array(size).fill(-1);
    this.hashIds = new Float64Array(size); this.hashGens = new Float64Array(size);
    const cost = Array.from(costs);
    this.costs = cost;
    for (const group of this.placeGroups) if (!this.groups.has(group)) this.groups.set(group, {
      free: new RVStorageIndex(n, (a, b) => cost[a] < cost[b] || (cost[a] === cost[b] && a < b)),
      occupied: new RVStorageIndex(n, (a, b) => this.state.slots[a].seq < this.state.slots[b].seq ||
        (this.state.slots[a].seq === this.state.slots[b].seq && a < b)), capacity: 0, stock: 0, keys: new Map(),
    });
    for (let i = 0; i < n; i++) {
      const s = this.state.slots[i], g = this.group(i);
      if (this.enabled[i]) g.capacity++;
      if (s.key != null && (typeof s.key !== 'string' || s.key.length > 256)) throw new Error('InvalidSnapshot');
      s.key = s.mu ? s.key || null : null;
      if (s.mu) {
        const h = this.hash(s.mu);
        if (this.hashSlots[h] >= 0) throw new Error('InvalidSnapshot');
        this.hashSlots[h] = i; this.hashIds[h] = s.mu.id; this.hashGens[h] = s.mu.gen;
        this.muRefs[i].id = s.mu.id; this.muRefs[i].gen = s.mu.gen;
        s.mu = this.muRefs[i]; g.occupied.add(i); g.stock++;
        this.addKey(i);
      } else if (!s.reservation && this.enabled[i]) g.free.add(i);
      if (s.reservation) this.reservationSlots.set(s.reservation, i);
    }
  }
  private group(slot: number): GroupIndex { return this.groups.get(this.placeGroups[slot])!; }
  /** Build every derived index before committing; restore never advances the reset epoch. */
  prepareRestore(state: StorageState): () => void {
    const next = new RVStorageModel({ groups: this.placeGroups, enabled: this.enabled }, this.costs, state, this.random);
    return () => {
      const listeners = this.stockListeners, availability = this.availabilityListeners;
      Object.assign(this, next);
      this.stockListeners = listeners;
      this.availabilityListeners = availability;
      // Snapshot owners republish only after all participant commits are complete.
    };
  }
  private valid(slot: number): boolean { return Number.isInteger(slot) && slot >= 0 && slot < this.state.slots.length; }
  /** Fixed hash storage avoids allocating a composite MU key on every movement. */
  private hash(mu: StorageMu): number {
    const mask = this.hashSlots.length - 1;
    let h = (Math.imul(mu.id, 31) ^ Math.imul(mu.gen, 16777619)) & mask, tomb = -1;
    for (let count = 0; count <= mask; count++, h = (h + 1) & mask) {
      if (this.hashSlots[h] === -1) return tomb >= 0 ? tomb : h;
      if (this.hashSlots[h] === -2) { if (tomb < 0) tomb = h; }
      else if (this.hashIds[h] === mu.id && this.hashGens[h] === mu.gen) return h;
    }
    return tomb;
  }
  slotOf(mu: StorageMu): number {
    const slot = this.hashSlots[this.hash(mu)];
    return slot >= 0 ? slot : -1;
  }
  describe(slot: number): Readonly<StorageSlot> | StorageError { return this.valid(slot) ? this.state.slots[slot] : 'IndexOutOfRange'; }
  isEnabled(slot: number): boolean { return this.valid(slot) && this.enabled[slot]; }
  /** Empty places reserve inbound Store; occupied places reserve outbound Retrieve. */
  reserve(slot: number, owner: string): number | StorageError {
    if (!this.valid(slot)) return 'IndexOutOfRange';
    const s = this.state.slots[slot];
    if (!this.enabled[slot]) return 'SlotDisabled';
    if (s.reservation) return 'SlotReserved';
    const token = this.state.reservationEpoch * 4294967296 + this.state.nextReservation;
    if (!Number.isSafeInteger(token) || this.state.nextReservation >= 4294967296) return 'CounterExhausted';
    this.state.nextReservation++; s.reservation = token; s.owner = owner;
    this.reservationSlots.set(token, slot); this.group(slot).free.remove(slot);
    this.availabilityChanged();
    return token;
  }
  cancel(reservation: number, owner: string): null | StorageError {
    const slot = this.reservationSlots.get(reservation);
    if (slot === undefined) return 'UnknownReservation';
    const s = this.state.slots[slot];
    if (s.owner !== owner) return 'ReservationOwnerMismatch';
    s.reservation = 0; s.owner = null; this.reservationSlots.delete(reservation);
    if (!s.mu && this.enabled[slot]) this.group(slot).free.add(slot);
    this.availabilityChanged();
    return null;
  }
  occupy(slot: number, mu: StorageMu, reservation = 0, key: string | null = null): null | StorageError {
    if (!this.valid(slot)) return 'IndexOutOfRange';
    if (key !== null && (typeof key !== 'string' || key.length > 256)) return 'InvalidKey';
    const s = this.state.slots[slot], g = this.group(slot);
    if (!this.enabled[slot]) return 'SlotDisabled';
    if (s.mu) return 'SlotOccupied';
    if (s.reservation && s.reservation !== reservation) return 'SlotReserved';
    if (reservation && this.reservationSlots.get(reservation) !== slot) return 'UnknownReservation';
    if (!Number.isSafeInteger(mu.id) || !Number.isSafeInteger(mu.gen)) return 'InvalidMu';
    const h = this.hash(mu);
    if (this.hashSlots[h] >= 0) return 'MuAlreadyStored';
    if (!Number.isSafeInteger(this.state.nextSeq + 1)) return 'CounterExhausted';
    this.hashSlots[h] = slot; this.hashIds[h] = mu.id; this.hashGens[h] = mu.gen;
    this.muRefs[slot].id = mu.id; this.muRefs[slot].gen = mu.gen; s.mu = this.muRefs[slot];
    s.key = key || null; s.seq = this.state.nextSeq++; s.reservation = 0; s.owner = null;
    this.reservationSlots.delete(reservation); g.free.remove(slot); g.occupied.add(slot); g.stock++;
    this.addKey(slot);
    this.stockChanged();
    return null;
  }
  /** Consume the exact outbound reservation atomically; the returned MU is borrowed until reoccupation.
   * The reservation token is a capability: possession authorizes consumption,
   * without an owner check. Cancellation, in contrast, checks the owner.
   */
  vacate(slot: number, reservation = 0): StorageMu | StorageError {
    if (!this.valid(slot)) return 'IndexOutOfRange';
    const s = this.state.slots[slot], g = this.group(slot), mu = s.mu;
    if (!mu) return 'SlotEmpty';
    if (s.reservation && s.reservation !== reservation) return 'SlotReserved';
    if (reservation && this.reservationSlots.get(reservation) !== slot) return 'UnknownReservation';
    if (s.key) {
      const index = g.keys.get(s.key)!;
      index.root = this.keyForest.remove(index.root, slot);
      if (index.root < 0) g.keys.delete(s.key);
    }
    this.hashSlots[this.hash(mu)] = -2; s.mu = null; s.seq = 0; s.key = null;
    this.reservationSlots.delete(s.reservation); s.reservation = 0; s.owner = null;
    g.occupied.remove(slot); g.stock--; if (this.enabled[slot]) g.free.add(slot);
    this.stockChanged();
    return mu;
  }
  private addKey(slot: number): void {
    const key = this.state.slots[slot].key;
    if (!key) return;
    const keys = this.group(slot).keys;
    let index = keys.get(key);
    if (!index) { index = { root: -1 }; keys.set(key, index); }
    index.root = this.keyForest.add(index.root, slot);
  }
  locateByKey(group: number, key: string, strategy: 'Fifo' | 'Random'): number | StorageError {
    const g = this.groups.get(group);
    if (!g) return 'UnknownGroup';
    const index = g.keys.get(key);
    if (!index) return 'KeyNotFound';
    if (strategy === 'Fifo') return this.keyForest.first(index.root);
    const v = this.random?.();
    return v !== undefined && Number.isFinite(v) && v >= 0 && v < 1
      ? this.keyForest.random(index.root, v) : 'InvalidRandom';
  }
  stockByKey(key: string, group?: number): number {
    if (group !== undefined) return this.keyForest.size(this.groups.get(group)?.keys.get(key)?.root ?? -1);
    let count = 0;
    for (const g of this.groups.values()) count += this.keyForest.size(g.keys.get(key)?.root ?? -1);
    return count;
  }
  keys(group?: number): [string, number][] {
    const counts = new Map<string, number>();
    for (const [id, g] of this.groups) {
      if (group !== undefined && group !== id) continue;
      for (const [key, index] of g.keys) counts.set(key, (counts.get(key) ?? 0) + this.keyForest.size(index.root));
    }
    return Array.from(counts).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  }
  /** Rebuild only this group's free-place ordering when its transfer kinematics change. */
  setTravelCosts(group: number, costOf: (slot: number) => number): void {
    const g = this.groups.get(group);
    if (!g) return;
    const costs = this.costs as number[];
    for (let slot = 0; slot < costs.length; slot++) {
      if (this.placeGroups[slot] === group) costs[slot] = costOf(slot);
    }
    g.free = new RVStorageIndex(costs.length, (a, b) => costs[a] < costs[b] || (costs[a] === costs[b] && a < b));
    for (let slot = 0; slot < costs.length; slot++) {
      if (this.placeGroups[slot] === group && this.enabled[slot] && !this.state.slots[slot].mu && !this.state.slots[slot].reservation) g.free.add(slot);
    }
  }
  findFree(group: number, strategy: 'NearestFree' | 'Random', random = this.random): number | StorageError {
    const g = this.groups.get(group);
    if (!g) return 'UnknownGroup';
    if (!g.free.size) return 'GroupFull';
    return strategy === 'Random' ? this.pick(g.free, random) : g.free.first();
  }
  locate(group: number, strategy: 'Fifo' | 'Random', random = this.random): number | StorageError {
    const g = this.groups.get(group);
    if (!g) return 'UnknownGroup';
    if (!g.occupied.size) return 'GroupEmpty';
    return strategy === 'Random' ? this.pick(g.occupied, random) : g.occupied.first();
  }
  private pick(index: RVStorageIndex, random = this.random): number | StorageError {
    const v = random?.();
    return v !== undefined && Number.isFinite(v) && v >= 0 && v < 1 ? index.random(v) : 'InvalidRandom';
  }
  stock(group?: number): number {
    if (group !== undefined) return this.groups.get(group)?.stock ?? 0;
    let count = 0; for (const g of this.groups.values()) count += g.stock; return count;
  }
  /** Fraction of enabled capacity, in [0,1]. */
  fill(group?: number): number {
    let capacity = 0;
    if (group !== undefined) capacity = this.groups.get(group)?.capacity ?? 0;
    else for (const g of this.groups.values()) capacity += g.capacity;
    return capacity ? this.stock(group) / capacity : 0;
  }
  reset(): void {
    for (let i = 0; i < this.state.slots.length; i++) {
      const s = this.state.slots[i], g = this.group(i);
      g.free.remove(i); g.occupied.remove(i); s.mu = null; s.seq = 0; s.reservation = 0; s.owner = null; s.key = null;
      if (this.enabled[i]) g.free.add(i);
    }
    for (const g of this.groups.values()) { g.stock = 0; g.keys.clear(); }
    this.hashSlots.fill(-1); this.reservationSlots.clear();
    this.state.nextSeq = 1; this.state.nextReservation = 1; this.state.reservationEpoch++;
    this.stockChanged();
  }
  /** Fixed Int32 cells used by the key forest, exposed for memory regression checks. */
  get keyIndexCapacity(): number { return this.keyForest.capacity * 4; }
  get steps(): number {
    let n = this.keyForest.steps; for (const g of this.groups.values()) n += g.free.steps + g.occupied.steps; return n;
  }
}
