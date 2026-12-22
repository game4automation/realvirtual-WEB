// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { MuStream, Quat, Vec3 } from './rv-mu-protocol';

export function lerpScalar(a: number, b: number, t: number): number { return a + (b - a) * t; }

/** Outputs may alias either input; callers own and reuse the arrays. */
export function lerpVec3(out: Vec3, a: Readonly<Vec3>, b: Readonly<Vec3>, t: number): Vec3 {
  for (let i = 0; i < 3; i++) out[i] = lerpScalar(a[i], b[i], t);
  return out;
}

/** Shortest-arc quaternion interpolation, including bounded extrapolation. */
export function slerpQuat(out: Quat, a: Readonly<Quat>, b: Readonly<Quat>, t: number): Quat {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = dot < 0 ? -1 : 1;
  dot = Math.min(1, Math.abs(dot));
  let wa = 1 - t, wb = t;
  if (dot < 0.9995) {
    const angle = Math.acos(dot), sin = Math.sin(angle);
    wa = Math.sin((1 - t) * angle) / sin;
    wb = Math.sin(t * angle) / sin;
  }
  const x = wa * a[0] + wb * sign * b[0], y = wa * a[1] + wb * sign * b[1];
  const z = wa * a[2] + wb * sign * b[2], w = wa * a[3] + wb * sign * b[3];
  const length = Math.hypot(x, y, z, w) || 1;
  out[0] = x / length; out[1] = y / length; out[2] = z / length; out[3] = w / length;
  return out;
}

export interface MuInterpolationOptions {
  interpDelayMs?: number;
  broadcastChannel?: boolean;
  capacity?: number;
  /** EWMA weight of the newest leader-time minus arrival-time observation. */
  offsetSmoothing?: number;
}

/** Reused on every sample; consume immediately, do not retain or mutate it. */
export interface InterpolationSample<T> { before: T; after: T; alpha: number }
interface Timed<T> { time: number; value: T }

class StreamBuffer<T> {
  readonly entries: Array<Timed<T> | undefined>;
  count = 0;
  start = 0;
  epoch: string | undefined;
  offsetMs = 0;
  lastLeader = 0;
  lastLocal = 0;
  result: InterpolationSample<T> | undefined;

  constructor(capacity: number) { this.entries = new Array(capacity); }
  clear(): void {
    this.entries.fill(undefined);
    this.count = this.start = 0;
    this.epoch = undefined;
    this.result = undefined;
  }
  at(i: number): Timed<T> { return this.entries[(this.start + i) % this.entries.length]!; }
}

/** Independent bounded rings and clock estimates for drive, MU and view streams.
 * simTime is seconds; local timestamps and delay are milliseconds (performance.now).
 * Arrival allocates at most one ring entry; sampling never allocates. */
export class MuInterpolation<T> {
  readonly interpDelayMs: number;
  private readonly smoothing: number;
  private readonly latestOnly: boolean;
  private readonly streams: Record<MuStream, StreamBuffer<T>>;

  constructor(options: MuInterpolationOptions = {}) {
    const capacity = options.capacity ?? 32;
    const delay = options.interpDelayMs ?? (options.broadcastChannel ? 0 : 100);
    const smoothing = options.offsetSmoothing ?? 0.1;
    if (!Number.isSafeInteger(capacity) || capacity < 2 || !Number.isFinite(delay) || delay < 0
      || !Number.isFinite(smoothing) || smoothing <= 0 || smoothing > 1) {
      throw new RangeError('Invalid interpolation options');
    }
    this.interpDelayMs = delay;
    this.smoothing = smoothing;
    this.latestOnly = options.broadcastChannel === true && delay === 0;
    this.streams = { drive: new StreamBuffer(capacity), mu: new StreamBuffer(capacity), view: new StreamBuffer(capacity) };
  }

  /** Returns true when an epoch or >250 ms clock discontinuity reset this ring. */
  push(stream: MuStream, hostEpoch: string, simTime: number, localMs: number, value: T): boolean {
    if (!Number.isFinite(simTime) || !Number.isFinite(localMs)) throw new RangeError('Invalid sample time');
    const b = this.streams[stream], leaderMs = simTime * 1000;
    const reset = b.epoch !== hostEpoch || (b.count > 0 && (leaderMs < b.lastLeader
      || Math.abs((leaderMs - b.lastLeader) - (localMs - b.lastLocal)) > 250));
    if (reset) b.clear();
    const offset = leaderMs - localMs;
    b.offsetMs = b.count === 0 ? offset : lerpScalar(b.offsetMs, offset, this.smoothing);
    b.epoch = hostEpoch; b.lastLeader = leaderMs; b.lastLocal = localMs;
    // Equal simulation times occur while paused: replace rather than divide by zero.
    if (b.count && b.at(b.count - 1).time === leaderMs) {
      b.at(b.count - 1).value = value;
      return reset;
    }
    let index: number;
    if (b.count === b.entries.length) { index = b.start; b.start = (b.start + 1) % b.entries.length; }
    else { index = (b.start + b.count++) % b.entries.length; }
    const entry = b.entries[index];
    if (entry) { entry.time = leaderMs; entry.value = value; }
    else b.entries[index] = { time: leaderMs, value };
    if (!b.result) b.result = { before: value, after: value, alpha: 0 };
    return reset;
  }

  sample(stream: MuStream, localMs: number): InterpolationSample<T> | undefined {
    const b = this.streams[stream];
    if (!b.count) return undefined;
    if (this.latestOnly) {
      // Same-origin zero-delay playback applies the current authoritative pose.
      // EWMA clock lag must neither blend it with an old pose nor extrapolate
      // past the final value when the leader pauses or changes simulation speed.
      const result = b.result!, newest = b.at(b.count - 1).value;
      result.before = result.after = newest; result.alpha = 0;
      return result;
    }
    const target = localMs + b.offsetMs - this.interpDelayMs;
    let a = b.at(0), z = a;
    if (target > a.time && b.count > 1) {
      for (let i = 1; i < b.count; i++) {
        z = b.at(i);
        if (target <= z.time || i === b.count - 1) break;
        a = z;
      }
    }
    const result = b.result!;
    result.before = a.value; result.after = z.value;
    // Hold the pose reached after ONE interval of extrapolation, indefinitely.
    result.alpha = z.time > a.time ? Math.max(0, Math.min(2, (target - a.time) / (z.time - a.time))) : 0;
    return result;
  }

  size(stream: MuStream): number { return this.streams[stream].count; }
  offsetMs(stream: MuStream): number | undefined {
    const b = this.streams[stream]; return b.count ? b.offsetMs : undefined;
  }
  reset(stream?: MuStream): void {
    if (stream) this.streams[stream].clear();
    else { this.streams.drive.clear(); this.streams.mu.clear(); this.streams.view.clear(); }
  }
}
