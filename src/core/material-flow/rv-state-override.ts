// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-state-override.ts — the state override of a component (plan-971).
 *
 * ONE function for every writer (the `StateSignal` slot, the ST built-ins
 * SET_STATE / CLEAR_STATE, a command): `set(node, state, source)`. Precedence in
 * the statistics: override > reported (`self.statState`) > derived
 * (`reportWorkState`). An empty string clears the override.
 *
 * The override affects STATISTICS only. A target (the DES component, the
 * continuous accumulator) books the effective state; the operative state and the
 * progress watchdog stay untouched (gate finding 2).
 *
 * Unknown state names are validated against the core vocabulary plus the extra
 * states the component definition declares; an unknown name is refused with a
 * `component-state-unknown` Problem and never booked.
 */

import type { Object3D } from 'three';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import { resolveComponentState } from './rv-component-state';
import { ensureStateTargets, StateTargets, type StateOverrideTarget } from './rv-state-targets';

export interface StateOverrideResult { ok: boolean; error?: string }

export interface StateOverrideApi {
  /** Sets the override state of the component on `node` (precedence over reported/derived). Empty string = clear. */
  set(node: Object3D, state: string, source: string): StateOverrideResult;
  clear(node: Object3D, source: string): StateOverrideResult;
}

export type { StateOverrideTarget };

export const STATE_UNKNOWN_CODE = 'component-state-unknown';

/** Problem id of an unknown-state report for a node path and state. */
export function stateUnknownProblemId(path: string, state: string): string {
  return `${STATE_UNKNOWN_CODE}:${path}:${state}`;
}

interface ViewerLike {
  registry?: { getPathForNode?(node: Object3D): string | null | undefined } | null;
  stateOverrides?: StateOverrides | null;
}

/** The lazy half of the override registry, built on the eager `StateTargets` (`viewer.stateOverrides`). */
export class StateOverrides implements StateOverrideApi {
  private readonly lastProblem = new Map<Object3D, string>();
  private readonly state: StateTargets;
  private readonly targets: Map<Object3D, Set<StateOverrideTarget>>;
  private readonly current: Map<Object3D, string>;
  private readonly viewer: ViewerLike | null;

  /** Built on a `StateTargets`; the legacy form `new StateOverrides(viewer | null)` creates/reuses the targets of that viewer. */
  constructor(arg: StateTargets | ViewerLike | null = null, viewer: ViewerLike | null = null) {
    this.state = arg instanceof StateTargets ? arg : (ensureStateTargets(arg) ?? new StateTargets());
    this.viewer = arg instanceof StateTargets ? viewer : (arg as ViewerLike | null);
    this.targets = this.state.targets;
    this.current = this.state.current;
    this.state.onForget = (node) => this.dropProblem(node);
  }

  register(node: Object3D, target: StateOverrideTarget): () => void { return this.state.register(node, target); }
  currentOf(node: Object3D): string | undefined { return this.state.currentOf(node); }
  forget(node: Object3D): void { this.state.forget(node); }
  hasTarget(node: Object3D): boolean { return this.state.hasTarget(node); }
  /** Targets of `node` (read-only; tests and the statistics window). */
  targetsOf(node: Object3D): readonly StateOverrideTarget[] { return this.state.targetsOf(node); }

  set(node: Object3D, state: string, source: string): StateOverrideResult {
    const set = this.targets.get(node);
    if (!set || set.size === 0) return { ok: false, error: `"${this.pathOf(node)}" has no component that records a state` };
    if (typeof state !== 'string') return { ok: false, error: 'the state must be a string' };
    if (state === '') return this.clear(node, source);
    // Validate against each target; a name any target does not know is refused for all (no partial booking).
    const resolved: string[] = [];
    for (const t of set) {
      const r = resolveComponentState(state, t.extraStates);
      if (!r) return this.refuse(node, t, state);
      resolved.push(r.name);
    }
    // An ST program calls this on every scan: an identical repeated level is a no-op (no booking, no event).
    if (!this.lastProblem.has(node) && this.holds(set, resolved)) return { ok: true };
    this.dropProblem(node);
    this.current.set(node, resolved[0]);
    let i = 0;
    for (const t of set) t.applyStateOverride(resolved[i++], source);
    return { ok: true };
  }

  clear(node: Object3D, source: string): StateOverrideResult {
    const set = this.targets.get(node);
    if (!set || set.size === 0) return { ok: false, error: `"${this.pathOf(node)}" has no component that records a state` };
    if (!this.lastProblem.has(node) && ![...set].some((t) => t.stateOverride !== undefined ? t.stateOverride !== null : this.current.has(node))) return { ok: true };
    this.dropProblem(node);
    this.current.delete(node);
    for (const t of set) t.applyStateOverride(null, source);
    return { ok: true };
  }

  private holds(set: ReadonlySet<StateOverrideTarget>, resolved: readonly string[]): boolean {
    let i = 0;
    for (const t of set) {
      if (t.stateOverride === undefined || t.stateOverride !== resolved[i]) return false;
      i++;
    }
    return true;
  }

  private pathOf(node: Object3D): string {
    return this.viewer?.registry?.getPathForNode?.(node) ?? node.name;
  }

  private refuse(node: Object3D, target: StateOverrideTarget, state: string): StateOverrideResult {
    const path = this.pathOf(node);
    const extras = (target.extraStates ?? []).map((e) => e.name);
    const error = `Unknown state "${state}" on ${target.type} "${path}"` + (extras.length ? ` (declared extra states: ${extras.join(', ')})` : '');
    const id = stateUnknownProblemId(path, state);
    if (this.lastProblem.get(node) !== id) { this.dropProblem(node); this.lastProblem.set(node, id); }
    reportProblem({
      id, severity: 'warning', code: STATE_UNKNOWN_CODE, title: 'Unknown component state',
      detail: `${error}. The state is not booked; use a core state or a state the component definition declares.`,
      nodePath: path,
    });
    return { ok: false, error };
  }

  private dropProblem(node: Object3D): void {
    const id = this.lastProblem.get(node);
    if (id) { clearProblem(id); this.lastProblem.delete(node); }
  }
}

/** The override API of a viewer; created on first use and kept on `viewer.stateOverrides`. null without a viewer. */
export function getStateOverrideApi(viewer: unknown): StateOverrideApi | null {
  return ensureStateOverrides(viewer);
}

/** The registry (with `register`) of a viewer; created on first use. */
export function ensureStateOverrides(viewer: unknown): StateOverrides | null {
  if (!viewer || typeof viewer !== 'object') return null;
  const v = viewer as ViewerLike;
  return (v.stateOverrides ??= new StateOverrides(ensureStateTargets(v) as StateTargets, v));
}
