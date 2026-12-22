// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface CarriageTrackerState { e: number; v: number; primed: boolean }
export interface CarriageTrackerLimits { vmax: number; accel: number; lower?: number; upper?: number }

// Absolute endpoint tolerance in mm absorbs accumulated discrete-landing roundoff.
const CARRIAGE_LANDING_TOLERANCE_MM = 1e-9;

/** Exact discrete stopping sequence, in mm and seconds. */
export function carriageStopSpeed(distance: number, accel: number, dt: number): number {
  if (!Number.isFinite(distance)) return distance === Infinity || distance === -Infinity ? distance : 0;
  const d = Math.abs(distance);
  if (d === 0) return 0;
  const n = Math.floor((Math.sqrt(1 + 8 * d / (accel * dt * dt)) - 1) / 2);
  return Math.sign(distance) * Math.min((d / dt + accel * dt * n * (n + 1) / 2) / (n + 1), (n + 1) * accel * dt);
}

/** Propose only: the caller commits out after all axes pass IK and authority. */
export function stepCarriageTracker(state: CarriageTrackerState, ref: number,
  limits: CarriageTrackerLimits, dt: number, out: CarriageTrackerState): CarriageTrackerState {
  const lower = Number.isFinite(limits.lower) ? limits.lower! : -Infinity;
  const upper = Number.isFinite(limits.upper) ? limits.upper! : Infinity;
  let vb = carriageStopSpeed(ref - state.e, limits.accel, dt);
  // Also brake against the stroke end when current velocity points away from ref.
  const direction = state.v === 0 ? vb : state.v;
  if (direction > 0 && Number.isFinite(upper))
    vb = Math.min(vb, carriageStopSpeed(upper - state.e, limits.accel, dt));
  if (direction < 0 && Number.isFinite(lower))
    vb = Math.max(vb, carriageStopSpeed(lower - state.e, limits.accel, dt));
  vb = Math.max(-limits.vmax, Math.min(limits.vmax, vb));
  out.v = Math.max(state.v - limits.accel * dt, Math.min(state.v + limits.accel * dt, vb));
  out.e = state.e + out.v * dt;
  out.primed = true;
  // An infeasible initial state cannot satisfy acceleration and stroke together.
  // This includes limits tightened mid-run: NaN intentionally faults the transaction
  // when the new stroke cannot be respected within the acceleration bound.
  // Refuse the proposal rather than silently crossing or clipping the stroke.
  if (out.e < lower || out.e > upper) {
    const bounded = Math.max(lower, Math.min(upper, out.e));
    // Only absorb floating point addition error at an exactly reached endpoint.
    if (Math.abs(bounded - out.e) <= CARRIAGE_LANDING_TOLERANCE_MM) {
      out.e = bounded; out.v = (out.e - state.e) / dt;
    } else out.e = NaN;
  }
  return out;
}

