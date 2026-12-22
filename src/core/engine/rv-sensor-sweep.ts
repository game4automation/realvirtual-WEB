// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Vector3 } from 'three';
import { AABB } from './rv-aabb';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';

const AXES = ['x', 'y', 'z'] as const;

/** Lazily allocated, runtime-only transport observation. Never used by physics or grips. */
export class MUTransportSweep {
  readonly prev = new Vector3();
  readonly curr = new Vector3();
  readonly delta = new Vector3();
  readonly aabb = new AABB();
  tick = -1;

  constructor(readonly mu: RVMovingUnit | InstancedMovingUnit) {}

  begin(tick: number): void {
    this.tick = tick;
    this.mu.getWorldPosition(this.prev);
    const box = this.mu.detectAabb;
    this.aabb.min.copy(box.min);
    this.aabb.max.copy(box.max);
  }

  end(): void {
    this.mu.getWorldPosition(this.curr);
    this.delta.subVectors(this.curr, this.prev);
    this.aabb.min.min(this.mu.detectAabb.min);
    this.aabb.max.max(this.mu.detectAabb.max);
    // Also enclose the translated current shape at the start position. This
    // covers externally refreshed collider extents without relying on stale bounds.
    for (const axis of AXES) {
      this.aabb.min[axis] = Math.min(this.aabb.min[axis], this.mu.detectAabb.min[axis] - this.delta[axis]);
      this.aabb.max[axis] = Math.max(this.aabb.max[axis], this.mu.detectAabb.max[axis] - this.delta[axis]);
    }
  }
}

/** Intersect |offset + speed*t| <= radius with a normalized tick interval. */
function slab(out: Float64Array, offset: number, speed: number, radius: number): boolean {
  if (Math.abs(speed) < 1e-12) return Math.abs(offset) <= radius;
  let a = (-radius - offset) / speed;
  let b = (radius - offset) / speed;
  if (a > b) { const swap = a; a = b; b = swap; }
  out[0] = Math.max(out[0], a);
  out[1] = Math.min(out[1], b);
  return out[0] <= out[1];
}

/**
 * Exact interval for a translating detection AABB against a stationary sensor
 * AABB. Keep the untruncated times: an exit exactly on the tick boundary must
 * be distinguishable from a box that remains inside after the tick.
 */
export function sweepBox(box: AABB, delta: Vector3, target: AABB, out: Float64Array): boolean {
  out[0] = -Infinity; out[1] = Infinity;
  for (const axis of AXES) {
    const offset = box.center[axis] - delta[axis] - target.center[axis];
    if (!slab(out, offset, delta[axis], box.halfSize[axis] + target.halfSize[axis])) return false;
  }
  return out[0] <= 1 + 1e-10 && out[1] >= -1e-10;
}

const c = new Float64Array(3);
const v = new Float64Array(3);
const d = new Float64Array(3);
const h = new Float64Array(3);
const interior = new Float64Array(2);

/**
 * Exact segment vs translating OBB, using the six separating axes of a box and
 * a segment. Orientation is the transport tick's box frame; motion is linear
 * between the observed positions. Returns up to two intervals, excluding the
 * time the ray origin is inside the collider (the ordinary ray test's rule).
 * All scratch is reused; out has four elements.
 */
export function sweepRayBox(
  box: AABB, delta: Vector3, origin: Vector3, dir: Vector3, maxDist: number,
  rotation: ArrayLike<number>, half: Vector3, out: Float64Array,
): number {
  if (maxDist <= 0) return 0;
  out[0] = -Infinity; out[1] = Infinity;
  for (let i = 0; i < 3; i++) {
    const k = i * 4;
    const ax = rotation[k], ay = rotation[k + 1], az = rotation[k + 2];
    c[i] = ax * (box.center.x - delta.x - origin.x)
      + ay * (box.center.y - delta.y - origin.y) + az * (box.center.z - delta.z - origin.z);
    v[i] = ax * delta.x + ay * delta.y + az * delta.z;
    d[i] = (ax * dir.x + ay * dir.y + az * dir.z) * maxDist * 0.5;
    h[i] = i === 0 ? half.x : i === 1 ? half.y : half.z;
    if (!slab(out, c[i] - d[i], v[i], h[i] + Math.abs(d[i]))) return 0;
  }
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3, k = (i + 2) % 3;
    if (!slab(out, c[j] * d[k] - c[k] * d[j], v[j] * d[k] - v[k] * d[j],
      h[j] * Math.abs(d[k]) + h[k] * Math.abs(d[j]))) return 0;
  }
  if (out[0] > 1 + 1e-10 || out[1] < -1e-10) return 0;
  interior[0] = -Infinity; interior[1] = Infinity;
  for (let i = 0; i < 3; i++) {
    if (!slab(interior, c[i], v[i], h[i])) return 1;
    // An origin on the surface is a hit, not strictly inside.
    if (Math.abs(v[i]) < 1e-12 && Math.abs(c[i]) >= h[i]) return 1;
  }
  const a = Math.max(out[0], interior[0]), b = Math.min(out[1], interior[1]);
  if (b <= a) return 1;
  const entry = out[0], exit = out[1];
  if (a > entry) {
    out[1] = a;
    if (b < exit) { out[2] = b; out[3] = exit; return 2; }
    return 1;
  }
  if (b < exit) { out[0] = b; return 1; }
  return 0;
}
