// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Intrusive AVL forest: all keys share four fixed arrays, one cell per place.
 * Nodes are slot numbers; no movement allocates a tree node or search result.
 * Subtree counts support uniform random selection in logarithmic time.
 */
export class RVStorageKeyForest {
  private left: Int32Array;
  private right: Int32Array;
  private height: Int32Array;
  private count: Int32Array;
  steps = 0;
  constructor(readonly capacity: number, private seq: (slot: number) => number) {
    this.left = new Int32Array(capacity).fill(-1);
    this.right = new Int32Array(capacity).fill(-1);
    this.height = new Int32Array(capacity);
    this.count = new Int32Array(capacity);
  }
  private h(n: number): number { return n < 0 ? 0 : this.height[n]; }
  size(n: number): number { return n < 0 ? 0 : this.count[n]; }
  private update(n: number): void {
    this.height[n] = 1 + Math.max(this.h(this.left[n]), this.h(this.right[n]));
    this.count[n] = 1 + this.size(this.left[n]) + this.size(this.right[n]);
  }
  private rotateLeft(n: number): number {
    const r = this.right[n]; this.right[n] = this.left[r]; this.left[r] = n;
    this.update(n); this.update(r); return r;
  }
  private rotateRight(n: number): number {
    const l = this.left[n]; this.left[n] = this.right[l]; this.right[l] = n;
    this.update(n); this.update(l); return l;
  }
  private balance(n: number): number {
    this.update(n);
    const l = this.left[n], r = this.right[n];
    if (this.h(l) - this.h(r) > 1) {
      if (this.h(this.left[l]) < this.h(this.right[l])) this.left[n] = this.rotateLeft(l);
      return this.rotateRight(n);
    }
    if (this.h(r) - this.h(l) > 1) {
      if (this.h(this.right[r]) < this.h(this.left[r])) this.right[n] = this.rotateRight(r);
      return this.rotateLeft(n);
    }
    return n;
  }
  private before(a: number, b: number): boolean {
    return this.seq(a) < this.seq(b) || (this.seq(a) === this.seq(b) && a < b);
  }
  add(root: number, slot: number): number {
    this.steps++;
    if (root < 0) {
      this.left[slot] = this.right[slot] = -1; this.height[slot] = this.count[slot] = 1; return slot;
    }
    if (this.before(slot, root)) this.left[root] = this.add(this.left[root], slot);
    else this.right[root] = this.add(this.right[root], slot);
    return this.balance(root);
  }
  remove(root: number, slot: number): number {
    this.steps++;
    if (root < 0) return root;
    if (root !== slot) {
      if (this.before(slot, root)) this.left[root] = this.remove(this.left[root], slot);
      else this.right[root] = this.remove(this.right[root], slot);
      return this.balance(root);
    }
    const l = this.left[root], r = this.right[root];
    if (l < 0) return r;
    if (r < 0) return l;
    const next = this.first(r);
    const rest = this.remove(r, next);
    this.left[next] = l; this.right[next] = rest;
    return this.balance(next);
  }
  first(root: number): number {
    for (;;) { this.steps++; if (this.left[root] < 0) return root; root = this.left[root]; }
  }
  random(root: number, value: number): number {
    let rank = Math.floor(value * this.size(root));
    for (;;) {
      this.steps++;
      const left = this.size(this.left[root]);
      if (rank === left) return root;
      if (rank < left) root = this.left[root];
      else { rank -= left + 1; root = this.right[root]; }
    }
  }
}
