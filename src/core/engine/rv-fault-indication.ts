// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';

/** Outline capability required by the failure indication. */
export interface FaultHighlighter {
  /** Replace or remove a named alarm set. */
  setAlarmOutline(id: string, roots: readonly Object3D[] | null): void;
}

/** Error-card capability required by the failure indication. */
export interface FaultErrorSink {
  /** Update a node's active error card. */
  setActive(path: string, active: boolean, text: string): void;
  /** Remove a node's error card. */
  remove(path: string): void;
}

/**
 * The standard failure indication: any source (DES today, PLC/WebError faults
 * later) reports a failed element here; the viewer shows a red blinking
 * silhouette around the whole element plus one error card.
 * Keys are node paths so card clicks resolve through registry.getNode(path).
 */
export class RVFaultIndication {
  private readonly _faults = new Map<string, { node: Object3D; label: string }>();

  /** Connect the shared alarm outline and error-card sinks. */
  constructor(private readonly highlighter: FaultHighlighter, private readonly errors: FaultErrorSink) {}

  /** Report a failed element; unchanged reports are ignored. */
  set(key: string, node: Object3D, label: string): void {
    const existing = this._faults.get(key);
    if (existing?.node === node && existing.label === label) return;
    this._faults.set(key, { node, label });
    this.errors.setActive(key, true, `${label}: Failure`);
    this._push();
  }

  /** Clear one failed element; unknown keys are ignored. */
  clear(key: string): void {
    if (!this._faults.delete(key)) return;
    this.errors.remove(key);
    this._push();
  }

  /** Clear all failed elements and their cards. */
  clearAll(): void {
    if (this._faults.size === 0) return;
    for (const key of this._faults.keys()) this.errors.remove(key);
    this._faults.clear();
    this._push();
  }

  /** Whether the element currently has a reported failure. */
  has(key: string): boolean { return this._faults.has(key); }
  /** Number of failed elements. */
  get size(): number { return this._faults.size; }
  /** Iterate the node-path keys of failed elements. */
  keys(): IterableIterator<string> { return this._faults.keys(); }

  private _push(): void {
    const nodes = [...this._faults.values()].map(fault => fault.node);
    this.highlighter.setAlarmOutline('faults', nodes.length > 0 ? nodes : null);
  }
}
