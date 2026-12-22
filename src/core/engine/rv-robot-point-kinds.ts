// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { reportProblem, clearProblem } from '../hmi/problems-store';
import type { Object3D } from 'three';
import type { RVIKPath } from './rv-ik-path';
import type { RVViewer } from '../rv-viewer';
import type { PointEditKindAdapter, PointEditCandidate } from './rv-robot-tools-types';

/** Model-scoped entries, isolated by viewer. Owners re-register after model clear. */
export class PointEditKindRegistry {
  private readonly entries = new Map<PointEditKindAdapter, string>();
  private readonly listeners = new Set<() => void>();
  private readonly cancellations = new Map<PointEditKindAdapter, Set<() => void>>();
  private revision = 0;
  private readonly conflicts = new Set<string>();
  private readonly order = new WeakMap<PointEditKindAdapter, number>();
  private sequence = 0;
  constructor(private readonly viewer: RVViewer) {
    viewer.on('model-cleared', () => this.clear());
    viewer.on('plugins-changed', e => {
      if (!e.pending && (e.kind === 'removed' || e.kind === 'user-disabled')) this.release(e.id);
    });
  }
  get version(): number { this.purge(); return this.revision; }
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  register(adapter: PointEditKindAdapter, owner: string): () => void {
    this.purge();
    if (this.viewer.isDisposed) return () => {};
    if (this.entries.has(adapter)) return () => {};
    if (!this.order.has(adapter)) this.order.set(adapter, this.sequence++);
    this.entries.set(adapter, owner); this.changed();
    return () => { this.drop(adapter); };
  }
  has(adapter: PointEditKindAdapter): boolean { this.purge(); return this.entries.has(adapter); }
  adapters(): readonly PointEditKindAdapter[] { this.purge(); return [...this.entries.keys()].sort((a, b) => this.order.get(a)! - this.order.get(b)!); }
  reach(node: Object3D, index: number): 'reachable' | 'unreachable' | 'unknown' | undefined {
    this.purge();
    for (const adapter of this.entries.keys()) if (adapter.owns(node) && adapter.reach) return adapter.reach(node, index);
    return undefined;
  }
  /** IK membership is resolved by the caller before consulting extensions. */
  candidate(node: Object3D, ikOwned = false, pathSnapshot?: () => readonly { instance: RVIKPath }[]): PointEditCandidate | null {
    this.purge();
    if (ikOwned) return null;
    let checkedIK = false;
    let winner: PointEditCandidate | null = null;
    for (const adapter of this.adapters()) {
      if (!adapter.owns(node)) continue;
      if (!checkedIK) {
        checkedIK = true;
        const paths = pathSnapshot?.() ?? this.viewer.registry?.getAll<RVIKPath>('IKPath');
        if (paths?.some(({ instance: path }) => path.targets.some(target => target.node === node))) return null;
      }
      const candidate = adapter.candidate(node);
      if (!candidate) continue;
      if (winner) { this.conflicts.add(`point-kind-conflict:${node.uuid}`); reportProblem({ id: `point-kind-conflict:${node.uuid}`, code: 'point-kind-conflict', severity: 'warning', title: 'Conflicting point kinds', detail: `Point '${node.name}' is owned by '${winner.adapter.kind}' and '${adapter.kind}'; first registration wins.` }); continue; }
      winner = { ...candidate, kind: 'adapter', adapter, node };
    }
    return winner;
  }
  /** Release invalidates in-flight commits before cancellation restores the gesture. */
  watchGesture(adapter: PointEditKindAdapter, cancel: () => void): () => void {
    if (!this.has(adapter)) { cancel(); return () => {}; }
    let set = this.cancellations.get(adapter);
    if (!set) { set = new Set(); this.cancellations.set(adapter, set); }
    set.add(cancel);
    const callbacks = set;
    return () => { callbacks.delete(cancel); if (!callbacks.size) this.cancellations.delete(adapter); };
  }
  private drop(adapter: PointEditKindAdapter): void {
    if (!this.entries.delete(adapter)) return;
    const callbacks = this.cancellations.get(adapter); this.cancellations.delete(adapter);
    for (const cancel of callbacks ?? []) { try { cancel(); } catch (error) { console.warn('[point-kinds] Gesture cancellation failed', error); } }
    this.changed();
  }
  private release(owner: string): void { for (const [adapter, id] of this.entries) if (id === owner) this.drop(adapter); }
  private clear(): void { for (const adapter of [...this.entries.keys()]) this.drop(adapter); for (const id of this.conflicts) clearProblem(id); this.conflicts.clear(); }
  private purge(): void { if (this.viewer.isDisposed) this.clear(); }
  private changed(): void { this.revision++; for (const fn of [...this.listeners]) { try { fn(); } catch (error) { console.warn('[point-kinds] Listener failed', error); } } }
}
const registries = new WeakMap<RVViewer, PointEditKindRegistry>();
export function pointKindsFor(viewer: RVViewer): PointEditKindRegistry {
  let registry = registries.get(viewer);
  if (!registry) { registry = new PointEditKindRegistry(viewer); registries.set(viewer, registry); }
  return registry;
}
