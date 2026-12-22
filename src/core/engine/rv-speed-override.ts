// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Central simulation speed of the continuous simulation — one master factor.
 *
 * 1 = normal, 0.5 = half speed, 2 = double, 0 = stopped. Since plan-2676 it is a TIME
 * SCALE of the simulation loop (Unity FixedUpdate with timeScale): the loop multiplies
 * the wall frame time by it before the accumulator, so a faster simulation runs MORE
 * fixed steps per frame, never longer ones. Drives, paths, jog, playback, the sim clock,
 * Source intervals, LogicStep delays, script/material-flow timers and PLC scans all read
 * the nominal step - none of them multiplies by this factor any more, and every sim
 * second has the same number of steps (and PLC scans) at every factor.
 *
 * The viewer wires it into `SimulationLoop.speedProvider` (factor 1 while DES is active,
 * D6). The sim toolbar ("Simulation speed") and the command `sim.speedOverride` set it;
 * this value is the REQUESTED factor - the reached one is the loop's load meter
 * (`SimLoadSnapshot.loopPace`). Not persisted — it is a live override.
 */

let _factor = 1;
let neutralDepth = 0;
const listeners = new Set<() => void>();

/** Current master speed factor (1 = normal) - the requested time scale of the loop. */
export function getDriveSpeedOverride(): number {
  return _factor;
}

/** Set the master speed factor. Clamped to [0, 100]. */
export function setDriveSpeedOverride(factor: number): number {
  const f = Number.isFinite(factor) ? Math.max(0, Math.min(factor, 100)) : 1;
  if (f !== _factor) {
    _factor = f;
    for (const l of listeners) l();
  }
  return _factor;
}

/**
 * plan-2676: the production `SimulationLoop.speedProvider` of a viewer - the requested
 * factor, and 1 while DES is active (D6: DES has its own multiplier; scaling the loop as
 * well would accelerate twice). `desActive` must not create anything (the viewer passes
 * its existing kernel, never the lazily creating `simulationKernel` getter). Called once
 * per loop block; no allocation.
 */
export function loopTimeScaleProvider(desActive: () => boolean): () => number {
  return () => (desActive() ? 1 : _factor);
}

/** True inside a {@link withSpeedOverrideNeutral} scope (diagnostics only). */
export function isSpeedOverrideNeutral(): boolean { return neutralDepth > 0; }

/**
 * Synchronous DES scope; nested calls and exceptions preserve the outer scope. Since
 * plan-2676 (D6) a no-op for the simulation: no step reads the factor any more and the loop
 * runs at x1 while DES is active. Kept unchanged as API (callers, sync-only contract).
 */
export function withSpeedOverrideNeutral<T>(fn: () => T): T {
  neutralDepth++;
  try {
    const result = fn();
    if (result != null && typeof (result as { then?: unknown }).then === 'function') {
      throw new TypeError('withSpeedOverrideNeutral requires a synchronous callback');
    }
    return result;
  } finally { neutralDepth--; }
}

/** Subscribe to override changes (for reactive UI). Returns an unsubscribe fn. */
export function subscribeDriveSpeedOverride(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
