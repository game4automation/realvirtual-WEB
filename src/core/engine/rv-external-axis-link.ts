// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2397 NF8: the eager seam of the external axis. Types live in rv-external-axis-types.ts, the registry and the
// limits in rv-external-axis-registry.ts; both load with the feature `external-axis`, which installs the hooks.
import type { ExternalAxisHooks, ExternalAxisLink } from './rv-external-axis-types';
import type { RVRobotIK } from './rv-robot-ik';
export type * from './rv-external-axis-types';

let hooks: ExternalAxisHooks | null = null;
const listeners = new Set<() => void>();

/** Install (or clear with null) the hooks; called by the feature body. */
export function setExternalAxisHooks(next: ExternalAxisHooks | null): void { hooks = next; }

/** The installed hooks, or null (feature not loaded: no robot has an external axis, F15). */
export function externalAxisHooks(): ExternalAxisHooks | null { return hooks; }

/** The usable external axis of `robot`, or null: no feature, no component, or an unusable one. */
export function externalAxisOf(robot: RVRobotIK | null | undefined): ExternalAxisLink | null {
  return robot && hooks ? hooks.linkOf(robot) : null;
}

/** Subscribe to registry changes (a link appeared, disappeared or was replaced); returns the unsubscribe. */
export function onExternalAxisLinksChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Called by the registry after every change. */
export function notifyExternalAxisLinksChanged(): void {
  for (const fn of [...listeners]) {
    try { fn(); } catch (e) { console.warn('[ExternalAxis] link listener failed', e); }
  }
}
