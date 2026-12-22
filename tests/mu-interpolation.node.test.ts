// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { MuInterpolation, lerpScalar, lerpVec3, slerpQuat } from '../src/core/multiuser/rv-mu-interpolation';
import type { Quat, Vec3 } from '../src/core/multiuser/rv-mu-protocol';

describe('MU interpolation without viewer or Three.js', () => {
  it('interpolates native drive position/speed, Vec3 and the shortest quaternion arc', () => {
    expect(lerpScalar(100, 200, 0.25)).toBe(125);
    const out: Vec3 = [0, 0, 0];
    expect(lerpVec3(out, [0, 10, 20], [10, 20, 30], 0.5)).toBe(out);
    expect(out).toEqual([5, 15, 25]);
    const q: Quat = [0, 0, 0, 1];
    expect(slerpQuat(q, q, [0, 0, 1, 0], 0.5)).toBe(q);
    expect(q[2]).toBeCloseTo(Math.SQRT1_2);
    expect(q[3]).toBeCloseTo(Math.SQRT1_2);
    slerpQuat(q, [0, 0, 0, 1], [0, 0, 0, -1], 0.5);
    expect(q).toEqual([0, 0, 0, 1]);
  });

  it('uses leader seconds, local milliseconds and a 100 ms delayed playback clock', () => {
    const buffer = new MuInterpolation<number>();
    buffer.push('drive', 'A', 5, 1000, 0);
    buffer.push('drive', 'A', 5.1, 1100, 100);
    expect(buffer.offsetMs('drive')).toBe(4000);
    const sample = buffer.sample('drive', 1150)!;
    expect(lerpScalar(sample.before, sample.after, sample.alpha)).toBeCloseTo(50);
    expect(buffer.sample('drive', 1160)).toBe(sample);
    expect(new MuInterpolation({ broadcastChannel: true }).interpDelayMs).toBe(0);
    expect(new MuInterpolation({ broadcastChannel: true, interpDelayMs: 25 }).interpDelayMs).toBe(25);
  });

  it('smooths offsets independently for each stream', () => {
    const buffer = new MuInterpolation<number>({ offsetSmoothing: 0.1 });
    buffer.push('drive', 'A', 10, 1000, 0);
    buffer.push('drive', 'A', 10.1, 1120, 1);
    expect(buffer.offsetMs('drive')).toBeCloseTo(8998);
    buffer.push('mu', 'A', 10, 1500, 2);
    buffer.push('view', 'A', 10, 1600, 3);
    expect(buffer.offsetMs('mu')).toBe(8500);
    expect(buffer.offsetMs('view')).toBe(8400);
    expect(buffer.size('drive')).toBe(2);
  });

  it('holds the latest zero-delay BC value despite clock lag, with delayed playback still interpolating', () => {
    const local = new MuInterpolation<number>({ broadcastChannel: true });
    const delayed = new MuInterpolation<number>({ broadcastChannel: true, interpDelayMs: 5 });
    const remote = new MuInterpolation<number>({ interpDelayMs: 0 });
    for (const buffer of [local, delayed, remote]) {
      buffer.push('drive', 'A', 0, 1000, 0);
      buffer.push('drive', 'A', .1, 1000, 42);
    }
    const value = (buffer: MuInterpolation<number>, now: number) => {
      const sample = buffer.sample('drive', now)!;
      return lerpScalar(sample.before, sample.after, sample.alpha);
    };
    expect(value(local, 1000)).toBe(42);
    expect(value(local, 10_000)).toBe(42);
    // Healthy counterparts retain EWMA-based interpolation/extrapolation.
    expect(value(remote, 1000)).toBeCloseTo(4.2);
    expect(value(delayed, 1000)).toBeCloseTo(2.1);
    expect(value(remote, 10_000)).toBe(84);
    for (const stream of ['mu', 'view'] as const) {
      local.push(stream, 'A', 0, 1000, 0);
      local.push(stream, 'A', .1, 1000, 42);
      expect(local.sample(stream, 1000)).toMatchObject({ before: 42, after: 42, alpha: 0 });
    }
  });

  it('resets on >250 ms discontinuities, backwards time and hostEpoch changes', () => {
    const buffer = new MuInterpolation<number>();
    buffer.push('drive', 'A', 1, 1000, 0);
    expect(buffer.push('drive', 'A', 1.1, 1100, 1)).toBe(false);
    expect(buffer.push('drive', 'A', 1.6, 1200, 2)).toBe(true);
    expect(buffer.size('drive')).toBe(1);
    expect(buffer.push('drive', 'A', 0, 1300, 3)).toBe(true);
    expect(buffer.push('drive', 'B', 0.1, 1400, 4)).toBe(true);
    expect(buffer.sample('drive', 1400)).toMatchObject({ before: 4, after: 4, alpha: 0 });
    buffer.reset();
    expect(buffer.sample('drive', 1500)).toBeUndefined();
    expect(buffer.offsetMs('drive')).toBeUndefined();
  });

  it('bounds capacity and extrapolation to one interval, then holds that pose', () => {
    const buffer = new MuInterpolation<number>({ capacity: 2, interpDelayMs: 0 });
    buffer.push('drive', 'A', 0, 0, 0);
    buffer.push('drive', 'A', 0.1, 100, 10);
    buffer.push('drive', 'A', 0.2, 200, 20);
    expect(buffer.size('drive')).toBe(2);
    let sample = buffer.sample('drive', 250)!;
    expect(lerpScalar(sample.before, sample.after, sample.alpha)).toBeCloseTo(25);
    sample = buffer.sample('drive', 10000)!;
    expect(lerpScalar(sample.before, sample.after, sample.alpha)).toBe(30);
    expect(buffer.sample('drive', 0)).toMatchObject({ before: 10, after: 10, alpha: 0 });
  });

  it('replaces paused samples, clamps before the oldest and isolates resets', () => {
    const buffer = new MuInterpolation<number>();
    buffer.push('drive', 'A', 1, 1000, 1);
    buffer.push('mu', 'A', 1, 1000, 7);
    buffer.push('drive', 'A', 1, 1010, 2);
    expect(buffer.size('drive')).toBe(1);
    expect(buffer.sample('drive', 1010)?.before).toBe(2);
    buffer.reset('drive');
    expect(buffer.size('drive')).toBe(0);
    expect(buffer.size('mu')).toBe(1);
  });
});
