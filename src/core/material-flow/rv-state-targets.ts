// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-state-targets.ts — eager half of the plan-971 state override.
 *
 * The per-node bookkeeping (which component takes an override, which level is
 * current) lives here and is all material-flow-self needs at bind time. The lazy
 * half — set / clear / validation / Problems — is rv-state-override.ts, loaded
 * on first use. Keep this module free of imports except types.
 */

import type { Object3D } from 'three';
import type { ExtraStateDecl } from './rv-state-names';

/** What a component exposes to take an override. `state` is the canonical name, or null = no override. */
export interface StateOverrideTarget {
  /** Component type (for messages). */
  readonly type: string;
  /** Extra states the component definition declares. */
  readonly extraStates?: readonly ExtraStateDecl[];
  /** Books `state` (canonical spelling) as the effective statistics state; null releases the override. */
  applyStateOverride(state: string | null, source: string): void;
  /** The override the target currently holds (null = none). Lets a repeated level be skipped only while the target really holds it (a reset clears the target, not the registry). */
  readonly stateOverride?: string | null;
}

/** Per-node targets and the remembered current level, one per viewer (`viewer.stateTargets`). */
export class StateTargets {
  readonly targets = new Map<Object3D, Set<StateOverrideTarget>>();
  readonly current = new Map<Object3D, string>();
  /** Set by the lazy part: drops the unknown-state Problem of a node. */
  onForget?: (node: Object3D) => void;

  /** Registers a target on `node`; returns the unregister function. */
  register(node: Object3D, target: StateOverrideTarget): () => void {
    let set = this.targets.get(node);
    if (!set) { set = new Set(); this.targets.set(node, set); }
    set.add(target);
    // A target bound after the override was set (mode switch, rebind) takes the current level.
    const cur = this.current.get(node);
    if (cur) target.applyStateOverride(cur, 'register');
    return () => {
      const s = this.targets.get(node);
      if (!s) return;
      s.delete(target);
      if (s.size === 0) this.targets.delete(node);
    };
  }

  /** The override currently set on `node` (canonical name), undefined = none. A late-bound target applies it. */
  currentOf(node: Object3D): string | undefined {
    return this.current.get(node);
  }

  /** A simulation reset: forgets the remembered override and its Problem for `node` (the targets clear themselves). */
  forget(node: Object3D): void {
    this.onForget?.(node);
    this.current.delete(node);
  }

  hasTarget(node: Object3D): boolean {
    return (this.targets.get(node)?.size ?? 0) > 0;
  }

  /** Targets of `node` (read-only; tests and the statistics window). */
  targetsOf(node: Object3D): readonly StateOverrideTarget[] {
    return [...(this.targets.get(node) ?? [])];
  }
}

/** The targets of a viewer; created on first use and kept on `viewer.stateTargets`. null without a viewer. */
export function ensureStateTargets(viewer: unknown): StateTargets | null {
  if (!viewer || typeof viewer !== 'object') return null;
  const v = viewer as { stateTargets?: StateTargets | null };
  return (v.stateTargets ??= new StateTargets());
}
