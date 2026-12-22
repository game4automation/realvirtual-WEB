// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { SignalWriterKind } from './rv-signal-store';

/**
 * A value transformation installed on a signal channel. The store supplies raw
 * values and simulation time in SECONDS, independently of wall-clock liveness.
 * Implementations allocate their state at construction, never in transform().
 * Repeated samples of the same raw value must not restart a pending transition.
 */
export interface SignalOverlay {
  /** Writer credited for installation, transitions and release. */
  writer?: { readonly writerId: string; readonly writerKind: SignalWriterKind };
  /** Stable identity of the authored transformation configuration, excluding
   * mutable state and deadlines. Configurable providers must supply this key;
   * omit only for transformations with no configuration. */
  readonly configurationKey?: string;
  /** Mutable runtime state for DES continuation. Flat, writable primitive fields;
   * omit only for stateless transformations. The object identity survives restore. */
  readonly state?: object;
  transform(raw: boolean | number, simTime: number): boolean | number;
  /** Absolute simulation time of the next transition, or Infinity when idle. */
  nextTransition(simTime: number): number;
  /** Move pending deadlines on a reset or a clock-domain change (in either direction). */
  rebaseTime?(fromTime: number, toTime: number): void;
}

/** Sorted channel set + authored configuration, independent of runtime state. */
export function signalOverlayFingerprint(entries: ReadonlyMap<string, SignalOverlay>): string {
  return JSON.stringify([...entries].map(([name, overlay]) => [name, overlay.configurationKey ?? null] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

export const SIGNAL_OVERLAY_SET_MISMATCH = 'The snapshot was taken with a different set of signal overlays; restore the same overlay configuration before restoring the snapshot.';
