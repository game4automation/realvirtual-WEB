// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-state-signal.ts — lazy half (the wiring) of the `StateSignal` slot of a material-flow component (plan-971).
 *
 * `StateSignal` is a schema-declared text signal slot (contract-signals rule 2):
 * the controller writes a state NAME into it, the component books that state in the
 * statistics (override > reported > derived). An empty string releases the override.
 * The level is applied once at wire time, on every change, and replayed after a
 * reset / reconnect through the shared re-apply registry (contract-signals rule 7).
 */

import type { Object3D } from 'three';
import type { SignalValue } from '../../interfaces/base-industrial-interface';
import { wireValueSignal } from '../engine/rv-signal-wiring';
import { getActiveSignalReapplyRegistry } from '../engine/rv-signal-reapply-registry';
import { ensureStateOverrides } from './rv-state-override';
import { stateSignalPathOf } from './rv-state-signal-schema';

export { STATE_SIGNAL_KINDS, STATE_SIGNAL_FIELD, stateSignalPathOf } from './rv-state-signal-schema';

interface StoreLike {
  getByPath?(path: string): SignalValue | undefined;
  subscribeByPath?(path: string, cb: (v: SignalValue) => void): () => void;
}
interface ViewerLike { signalStore?: StoreLike | null }

/**
 * Wires the slot of `root` (if it carries a `StateSignal` value) to the override
 * API. Returns the unsubscribe, or null when the slot is empty or no store exists.
 */
export function wireStateSignal(viewer: unknown, root: Object3D, extras: unknown): (() => void) | null {
  const path = stateSignalPathOf(extras);
  if (!path) return null;
  const store = (viewer as ViewerLike | null)?.signalStore as Parameters<typeof wireValueSignal>[0] | null | undefined;
  const overrides = ensureStateOverrides(viewer);
  if (!store || !overrides) return null;
  const wired = wireValueSignal(store, path, (value) => {
    // Text levels only; a number or bool on the slot is no state name and releases nothing.
    if (typeof value !== 'string') return;
    overrides.set(root, value, `signal:${path}`);
  }, `StateSignal ${root.name}`, getActiveSignalReapplyRegistry() ?? undefined);
  return wired.unsubscribe;
}
