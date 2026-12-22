// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ik-external-profile.ts - the ONE motion profile of an IKPath segment on a robot with an external axis
 * (plan-2397 2.7a B/C/D/E).
 *
 * A single scalar path parameter u runs from 0 to 1; every channel (the six joints and the rail, or the tool
 * path and the rail) is a function of u, so all of them arrive in the same step. The limits of every moving
 * channel are converted into the unit of u ONE BY ONE (a joint in degrees, the rail in mm: a mixed-unit norm
 * is never formed - that mix was the cause of the creeping of plan-2422) and the profile limits are the
 * minima: velocity from every channel, acceleration only from channels that accelerate (`UseAcceleration`),
 * jerk only from channels that are jerk limited (`UseAcceleration && SmoothAcceleration`).
 *
 * Without any acceleration limit the profile is rectangular (full speed at once, like a drive with
 * `UseAcceleration = false`). With an acceleration limit it is the trapezoid of the LIN replay
 * (`linProfileStep`). With a jerk limit it is the jerk limited S-curve of the protected smooth core
 * (`smoothMotionRegistry`); without that provider the trapezoid runs and the host reports ONE hint per path
 * (`degraded`).
 */

import { smoothMotionRegistry, createMotionSnapshot, createMotionState, SMOOTH_OK, type MotionSnapshot, type MotionState } from './rv-smooth-motion-port';

/** Limits of a profile in units of u (1/s, 1/s^2, 1/s^3). Infinity = unlimited. */
export interface ExternalProfileLimits { vmax: number; amax: number; jerk: number }

/** A proposed coupled tick can be rejected before any axis commit (plan-2561 V11). */
export interface ExternalProfileCheckpoint {
  u: number; speed: number; decel: boolean; degraded: boolean; native: MotionState | null;
}

/** One moving channel: the distance it travels (|delta|, in its own unit) and the limits of its drive (same unit). */
export interface ProfileChannel {
  delta: number;
  /** Maximum speed per second in the channel's unit (already scaled by the target's speed factor). */
  speed: number;
  /** Acceleration per s^2; <= 0 or not finite = the channel does not accelerate (unlimited). */
  acceleration: number;
  /** Jerk per s^3; only meaningful when `acceleration` is a limit and the channel is jerk limited, else <= 0. */
  jerk: number;
}

/**
 * The reason a segment cannot run, or null. A moving channel whose speed limit is not a positive number would
 * otherwise be read as "unlimited" and jump to its target in one step: that is refused by name, never skipped.
 */
export function externalProfileRefusal(channels: readonly ProfileChannel[]): string | null {
  for (const c of channels) {
    if (c.delta > 1e-12 && !(c.speed > 0 && Number.isFinite(c.speed))) {
      return `a moving channel has speed ${c.speed}; a speed of 0 (or a non-number) cannot move it, set a positive TargetSpeed or LinearSpeedToTarget`;
    }
  }
  return null;
}

/** Minimum of the per-channel limits, each converted into u (channels without travel do not limit). */
export function externalProfileLimits(channels: readonly ProfileChannel[]): ExternalProfileLimits {
  let vmax = Infinity, amax = Infinity, jerk = Infinity;
  for (const c of channels) {
    if (!(c.delta > 1e-12)) continue;
    if (c.speed > 0) vmax = Math.min(vmax, c.speed / c.delta);
    if (c.acceleration > 0 && Number.isFinite(c.acceleration)) amax = Math.min(amax, c.acceleration / c.delta);
    if (c.jerk > 0 && Number.isFinite(c.jerk)) jerk = Math.min(jerk, c.jerk / c.delta);
  }
  return { vmax, amax, jerk };
}

/** The running profile of one segment. */
export class ExternalProfile {
  private u = 0;
  private speed = 0;
  private decel = false;
  private limits: ExternalProfileLimits = { vmax: 1, amax: Infinity, jerk: Infinity };
  private handle = 0;
  private snapshot: MotionSnapshot | null = null;
  /** True when a jerk limit was requested but the trapezoid runs instead (no provider, or the core refused the limits). */
  degraded = false;

  /** Begin a segment. A zero or unlimited velocity limit makes the segment complete in one step. */
  start(limits: ExternalProfileLimits): void {
    this.dispose();
    this.u = 0; this.speed = 0; this.decel = false;
    this.limits = limits;
    this.degraded = false;
    if (!Number.isFinite(limits.jerk)) return;
    const provider = smoothMotionRegistry.provider;
    if (provider && Number.isFinite(limits.amax) && Number.isFinite(limits.vmax)) {
      const handle = provider.create();
      if (handle !== 0) {
        const snapshot = createMotionSnapshot();
        const state = createMotionState();
        if (provider.configure(handle, limits.vmax, limits.amax, limits.jerk) === SMOOTH_OK
          && provider.setState(handle, state) === SMOOTH_OK
          && provider.setTarget(handle, 1, 0, snapshot) === SMOOTH_OK) {
          this.handle = handle; this.snapshot = snapshot;
          return;
        }
        provider.destroy(handle);
      }
    }
    this.degraded = true;
  }

  /** Advance by `dt` seconds with the speed override applied to the velocity (and, in the S-curve, to time). Returns u in [0, 1]. */
  step(dt: number, override: number): number {
    if (this.handle !== 0 && this.snapshot) {
      const provider = smoothMotionRegistry.provider;
      if (provider && provider.stepInto(this.handle, dt, override, this.snapshot) === SMOOTH_OK) {
        const done = this.snapshot.finished || this.snapshot.position >= 1;
        this.u = done ? 1 : Math.max(0, this.snapshot.position);
        return this.u;
      }
      // The core failed mid-segment: finish on the trapezoid from the current state, never freeze.
      this.dispose();
      this.degraded = true;
    }
    const { vmax, amax } = this.limits;
    const vMax = (Number.isFinite(vmax) ? vmax : 1 / Math.max(dt, 1e-9)) * override;
    if (!Number.isFinite(amax)) {
      // Rectangular: full speed at once; the last step only covers the rest.
      this.speed = vMax;
      this.u = Math.min(1, this.u + vMax * dt);
      return this.u;
    }
    // Trapezoid, integrated EXACTLY inside the step (plan-2397 second rework): acceleration, cruise and
    // braking are separate phases with their analytic switching times, so a step may contain all three and the
    // limits hold in every step whatever dt is (also across a change of dt). Braking is a constant deceleration
    // v^2 / (2 r) that ends exactly at u = 1 with speed 0, so the segment always terminates: the remainder is
    // closed by the stop time of the braking phase, never by a snap from a distance or an epsilon floor.
    let t = dt;
    for (let guard = 0; guard < 16 && t > 1e-15; guard++) {
      const r = 1 - this.u;
      const v = this.speed;
      if (r <= 1e-12 && v / amax <= t) { this.u = 1; this.speed = 0; return 1; }
      if (!this.decel && r <= v * v / (2 * amax) * (1 + 1e-9)) this.decel = true;
      if (this.decel) {
        if (!(v > 0)) { this.u = 1; this.speed = 0; return 1; }
        const a = Math.min(amax, v * v / (2 * r));
        const ts = v / a;
        if (ts <= t) { this.u = 1; this.speed = 0; return 1; }
        this.u = Math.max(this.u, Math.min(1 - Number.EPSILON, this.u + v * t - 0.5 * a * t * t));
        this.speed = v - a * t;
        return this.u;
      }
      // Accelerating (s = +amax), slowing to a lowered limit (s = -amax) or cruising (s = 0).
      const s = v < vMax ? amax : v > vMax ? -amax : 0;
      let tp = t;
      let brakes = false;
      if (s > 0) {
        const tv = (vMax - v) / amax;
        const tb = Math.max(0, (-v + Math.sqrt(v * v / 2 + amax * r)) / amax);
        if (tb <= tv && tb <= tp) { tp = tb; brakes = true; } else if (tv < tp) tp = tv;
      } else if (s < 0) {
        tp = Math.min(tp, (v - vMax) / amax);
      } else if (v > 0) {
        const tb = Math.max(0, (r - v * v / (2 * amax)) / v);
        if (tb <= tp) { tp = tb; brakes = true; }
      } else return this.u; // paused: nothing moves
      this.u = Math.min(1, this.u + v * tp + 0.5 * s * tp * tp);
      this.speed = s === 0 ? v : Math.max(0, v + s * tp);
      if (s > 0 && tp === (vMax - v) / amax) this.speed = vMax;
      if (s < 0 && tp >= (v - vMax) / amax) this.speed = vMax;
      if (brakes) this.decel = true;
      t -= tp;
    }
    return this.u;
  }

  /** Save numerical state without advancing time or changing the native planner. */
  checkpoint(out: ExternalProfileCheckpoint = { u: 0, speed: 0, decel: false, degraded: false, native: null },
    nativeOut?: MotionState): ExternalProfileCheckpoint {
    const native = this.handle && this.snapshot ? nativeOut ?? out.native ?? createMotionState() : null;
    if (native && this.snapshot) {
      native.position = this.snapshot.position;
      native.velocity = this.snapshot.velocity;
      native.acceleration = this.snapshot.acceleration;
    }
    out.u = this.u; out.speed = native?.velocity ?? this.speed;
    out.decel = this.decel; out.degraded = this.degraded; out.native = native;
    return out;
  }

  /** Reject one proposed tick. Replan the native continuation from the held
   * state; no dt is integrated and no axis is touched. Normal steps are unchanged.
   */
  restore(checkpoint: ExternalProfileCheckpoint): void {
    this.u = checkpoint.u; this.speed = checkpoint.speed;
    this.decel = checkpoint.decel; this.degraded = checkpoint.degraded;
    if (!checkpoint.native) return;
    const provider = smoothMotionRegistry.provider;
    if (provider) {
      if (!this.handle) this.handle = provider.create();
      this.snapshot ??= createMotionSnapshot();
      if (this.handle && provider.configure(this.handle, this.limits.vmax, this.limits.amax, this.limits.jerk) === SMOOTH_OK
        && provider.setState(this.handle, checkpoint.native) === SMOOTH_OK
        && provider.setTarget(this.handle, 1, 0, this.snapshot) === SMOOTH_OK) return;
    }
    this.dispose(); this.degraded = true;
  }

  /** Release the smooth-core context (segment end, cancel, reset, dispose). Safe to call repeatedly. */
  dispose(): void {
    if (this.handle !== 0) smoothMotionRegistry.provider?.destroy(this.handle);
    this.handle = 0; this.snapshot = null;
  }
}
