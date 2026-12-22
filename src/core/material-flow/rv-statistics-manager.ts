// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-statistics-manager.ts — per-component statistics registry + aggregator
 * (Plan 201, Phase 3).
 *
 * The single PUBLIC registry of every component's `StateStatistics`. It does NOT
 * set states itself (no auto-derive) — components feed their own `StateStatistics`
 * via `self.setState(...)` from their `logic`/`continuous`/`des` code. The
 * manager only collects, aggregates (OEE / utilization / throughput / bottleneck)
 * and exposes a snapshot for UI / export.
 *
 * One manager lives on `RVViewer.statisticsManager`. The continuous bind path
 * (`defineLibraryComponent`) and — once unified (Plan 201 E1) — the DES path
 * register each component's `StateStatistics` here, keyed by node path. Because
 * registration is keyed by path, both engines feed the SAME registry, so the
 * existing DES stats UI can read a single unified source across modes.
 */

import type { Object3D } from 'three';
import { StateStatistics } from './rv-state-statistics';
import type { StateOverrideTarget } from './rv-state-targets';

/** The slice of the viewer's override registry a state row needs (`ensureStateTargets(viewer)`, the eager half). */
export interface RowOverrideRegistry {
  register(node: Object3D, target: StateOverrideTarget): () => void;
  forget(node: Object3D): void;
}

/** Handle of a row created through `registerStateRow` (a plain node, no material-flow component). */
export interface StateRowHandle {
  /** Book a state change into the row (same semantics as `StateStatistics.setState`). */
  setState(name: string): void;
  /** The row's accumulator. */
  readonly stats: StateStatistics;
  /** Remove the row; idempotent. */
  dispose(): void;
}

/** Clock + path resolution the viewer injects (`simTime`, registry path of a node). */
export interface StatisticsManagerEnv {
  clock: () => number;
  pathOf: (node: Object3D) => string;
}

/** One component's row in the aggregate snapshot. */
export interface ComponentStatRow {
  /** Node path (registry key). */
  path: string;
  /** Current state name. */
  state: string;
  /** Utilization 0..1. */
  utilization: number;
  /** Completed-output counter. */
  output: number;
  /** Total tracked time in seconds. */
  totalTime: number;
}

/** Aggregate snapshot across all registered components. */
export interface StatisticsAggregate {
  /** Per-component rows. */
  components: ComponentStatRow[];
  /** Mean utilization across components with tracked time (0..1). */
  meanUtilization: number;
  /** Aggregate throughput (parts per hour) — sum of per-component rates. */
  throughputPerHour: number;
  /**
   * Bottleneck = highest-utilization component (matches the DES KPI convention),
   * or null when nothing has accumulated time yet.
   */
  bottleneck: { path: string; utilization: number } | null;
}

let activeManager: StatisticsManager | null = null;
/** Module slot of the viewer's manager, for components built outside the viewer (same rationale as the active stats registry). */
export function setActiveStatisticsManager(manager: StatisticsManager | null): void { activeManager = manager; }
export function getActiveStatisticsManager(): StatisticsManager | null { return activeManager; }

/** Registry + aggregator of per-component `StateStatistics`. */
export class StatisticsManager {
  private readonly map = new Map<string, StateStatistics>();
  private readonly kinds = new Map<string, string>();
  private readonly handles = new Map<string, StateRowHandle>();
  private readonly rowListeners = new Set<() => void>();
  /** Per state row: its node and the release of its override-target registration. */
  private readonly rowGlue = new Map<string, { node: Object3D; off: () => void }>();

  constructor(
    private readonly clock: () => number = () => 0,
    private readonly pathOf: (node: Object3D) => string = (n) => n.name,
    private readonly overrides: () => RowOverrideRegistry | null = () => null,
  ) {}

  /**
   * Register a plain node as a state row (e.g. a robot driven by PLC programs).
   * Keyed by the node path, clocked by the viewer sim time. A second registration
   * for the same path returns the EXISTING handle (no duplicate row; its `kind` stays).
   * `kind` is display/filter metadata only. Every row is also an override target of the state
   * override registry (override > `setState` of the handle; the core vocabulary validates the name).
   */
  registerStateRow(node: Object3D, kind: string): StateRowHandle {
    const path = this.pathOf(node);
    const existing = this.handles.get(path);
    if (existing) return existing;
    const stats = new StateStatistics(this.clock);
    const handle: StateRowHandle = {
      stats,
      setState: (name) => stats.setState(name),
      dispose: () => {
        if (this.handles.get(path) !== handle) return;
        this.handles.delete(path);
        this.unregister(path);
      },
    };
    this.handles.set(path, handle);
    this.kinds.set(path, kind);
    const off = this.overrides()?.register(node, {
      type: kind || 'StateRow',
      get stateOverride(): string | null { return stats.override; },
      applyStateOverride(state: string | null): void { stats.setOverride(state); },
    });
    if (off) this.rowGlue.set(path, { node, off });
    this.register(path, stats);
    return handle;
  }

  /** Display kind of a row ('' for rows registered without one). */
  kindOf(path: string): string {
    return this.kinds.get(path) ?? '';
  }

  /** Listen for rows being added or removed; returns the unsubscribe. */
  onRowsChanged(listener: () => void): () => void {
    this.rowListeners.add(listener);
    return () => { this.rowListeners.delete(listener); };
  }

  private rowsChanged(): void {
    for (const l of [...this.rowListeners]) l();
  }

  /** Register (or replace) a component's statistics under `path`. */
  register(path: string, stats: StateStatistics): void {
    this.map.set(path, stats);
    this.rowsChanged();
  }

  /** Remove a component's statistics (on component dispose). */
  unregister(path: string): void {
    if (!this.map.delete(path)) return;
    this.rowGlue.get(path)?.off();
    this.rowGlue.delete(path);
    this.kinds.delete(path);
    this.handles.delete(path);
    this.rowsChanged();
  }

  /** Lookup a component's statistics by path. */
  get(path: string): StateStatistics | undefined {
    return this.map.get(path);
  }

  /** Number of registered components. */
  get size(): number {
    return this.map.size;
  }

  /** Live view of all registered entries. */
  entries(): ReadonlyArray<readonly [string, StateStatistics]> {
    return [...this.map.entries()];
  }

  /** Drop all registrations (model unload). */
  clear(): void {
    const had = this.map.size > 0;
    for (const g of this.rowGlue.values()) g.off();
    this.rowGlue.clear();
    this.map.clear();
    this.kinds.clear();
    this.handles.clear();
    if (had) this.rowsChanged();
  }

  /** Reset every registered accumulator without dropping registrations (sim reset / mode switch). */
  resetAll(): void {
    // A simulation reset is a clean run: a state row's override goes away too (as for a component's).
    for (const g of this.rowGlue.values()) { this.overrides()?.forget(g.node); }
    for (const [path, s] of this.map) {
      if (this.rowGlue.has(path)) s.setOverride(null);
      s.reset();
    }
  }

  /** Build the aggregate snapshot (allocates — call at UI poll rate, not per tick). */
  getAggregate(): StatisticsAggregate {
    const components: ComponentStatRow[] = [];
    let utilSum = 0;
    let utilCount = 0;
    let throughput = 0;
    let bottleneck: { path: string; utilization: number } | null = null;

    for (const [path, stats] of this.map) {
      const snap = stats.getSnapshot();
      const utilization = snap.utilization;
      components.push({
        path,
        state: snap.currentState,
        utilization,
        output: snap.output,
        totalTime: snap.totalTime,
      });
      if (snap.totalTime > 0) {
        utilSum += utilization;
        utilCount++;
        throughput += (snap.output / snap.totalTime) * 3600;
        if (!bottleneck || utilization > bottleneck.utilization) {
          bottleneck = { path, utilization };
        }
      }
    }

    return {
      components,
      meanUtilization: utilCount > 0 ? utilSum / utilCount : 0,
      throughputPerHour: throughput,
      bottleneck,
    };
  }
}
