// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';

/** Structural view of ik.path.check. Runtime prediction/issues deliberately have no role. */
export interface RobotReachResult {
  readonly targets?: readonly {
    readonly index: number;
    readonly reachable: boolean | null;
    readonly code?: string | null;
    readonly nearLimit?: readonly unknown[];
    readonly singularity?: { readonly near: string | null } | null;
  }[];
  readonly collision?: { readonly checked: boolean | 'partial'; readonly reason?: string; readonly hits: readonly { readonly segment: number }[] };
}
export interface RobotReachEntry {
  readonly state: 'unknown' | 'stale' | 'ok' | 'warn' | 'error';
  readonly reason?: string;
  readonly firstProblem?: number;
  readonly collisionChecked?: boolean | 'partial';
  readonly collisionReason?: string;
  readonly revision: number;
}
type PathOccurrence = { readonly node: Object3D };
type PendingCheck = { controller: AbortController; promise: Promise<RobotReachResult> };
const UNKNOWN: RobotReachEntry = Object.freeze({ state: 'unknown', revision: 0 });

function summary(result: RobotReachResult): Omit<RobotReachEntry, 'revision'> {
  const targets = result.targets ?? [];
  const failed = targets.find(t => t.reachable === false);
  if (failed) return { state: 'error', reason: failed.code ?? 'unreachable', firstProblem: failed.index };
  const collision = result.collision?.checked && result.collision.hits[0];
  // A confirmed hit is an error even when reachable:null means no solver is available.
  // Collision evidence is independent of the target solver, including partial checks.
  if (collision) return { state: 'error', reason: 'collision', firstProblem: collision.segment };
  if (!targets.length) return { state: 'unknown', reason: 'no-targets' };
  if (targets.some(t => t.reachable == null)) return { state: 'unknown', reason: 'solver-unavailable' };
  const warning = targets.find(t => t.nearLimit?.length || t.singularity?.near);
  return warning ? { state: 'warn', reason: warning.nearLimit?.length ? 'joint-reserve' : 'singularity', firstProblem: warning.index }
    : { state: 'ok' };
}

/** Live scene nodes identify occurrences, including equal ids in placed copies (node-identity 5).
 * This module arrives with the lazy RobotIK feature. Reads never allocate or solve. */
export class RobotReachCache {
  private entries = new Map<Object3D, RobotReachEntry>();
  private pending = new Map<Object3D, Map<string, PendingCheck>>();
  private listeners = new Set<() => void>();
  get size(): number { return this.entries.size; }
  read(path: PathOccurrence | undefined): RobotReachEntry { return path ? this.entries.get(path.node) ?? UNKNOWN : UNKNOWN; }
  isChecking(path: PathOccurrence | undefined): boolean { return !!path && this.pending.has(path.node); }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private changed(): void { for (const listener of this.listeners) listener(); }
  /** The caller supplies only the existing path-check answer; no separate diagnostics. */
  write(path: PathOccurrence, result: RobotReachResult): void {
    this.entries.set(path.node, { ...summary(result),
      ...(result.collision ? { collisionChecked: result.collision.checked, collisionReason: result.collision.reason } : {}),
      revision: this.read(path).revision + 1 });
    this.changed();
  }
  invalidate(): void {
    let changed = false;
    for (const [node, entry] of this.entries) {
      // Repeated events need no publication, but must still obsolete a running recheck.
      if (entry.state === 'stale' && !this.pending.has(node)) continue;
      this.entries.set(node, { state: 'stale', revision: entry.revision + 1 }); changed = true;
    }
    if (changed) this.changed();
  }
  /** Walk only cached occurrences' ancestor chains, never the scene. */
  prune(root: Object3D | null | undefined): void {
    let changed = false;
    for (const node of this.entries.keys()) {
      let ancestor: Object3D | null = node;
      while (ancestor && ancestor !== root) ancestor = ancestor.parent;
      if (ancestor && ancestor === root) continue;
      this.abortPending(node);
      this.pending.delete(node); this.entries.delete(node); changed = true;
    }
    if (changed) this.changed();
  }
  clear(): void {
    for (const node of this.pending.keys()) this.abortPending(node);
    this.pending.clear(); this.entries.clear(); this.changed();
  }
  private abortPending(node: Object3D): void {
    this.pending.get(node)?.forEach(flight => flight.controller.abort());
  }
  /** A different robot arrived for a surviving path; never join the previous probe. */
  cancel(path: PathOccurrence): void {
    this.abortPending(path.node);
    if (this.pending.delete(path.node)) this.changed();
  }
  check<T extends RobotReachResult>(path: PathOccurrence, run: (signal: AbortSignal) => Promise<T> | T, key = ''): Promise<T> {
    const checks = this.pending.get(path.node) ?? new Map<string, PendingCheck>();
    const existing = checks.get(key);
    if (existing) return existing.promise as Promise<T>;
    const before = this.read(path);
    this.entries.set(path.node, before);
    const controller = new AbortController();
    // Install the join before invoking run, including synchronous/reentrant callers.
    let resolve!: (result: T) => void, reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    const flight = { controller, promise };
    checks.set(key, flight);
    this.pending.set(path.node, checks); this.changed();
    const finish = () => {
      if (this.pending.get(path.node) !== checks) return;
      checks.delete(key);
      if (!checks.size) this.pending.delete(path.node);
      this.changed();
    };
    try {
      Promise.resolve(run(controller.signal)).then(result => {
        if (!controller.signal.aborted && this.pending.get(path.node) === checks && this.read(path) === before) this.write(path, result);
        finish(); resolve(result);
      }, error => { finish(); reject(error); });
    } catch (error) { finish(); reject(error); }
    return promise;
  }
}

const caches = new WeakMap<object, RobotReachCache>();
export function robotReachCacheFor(owner: object): RobotReachCache {
  let cache = caches.get(owner);
  if (!cache) { cache = new RobotReachCache(); caches.set(owner, cache); }
  return cache;
}
