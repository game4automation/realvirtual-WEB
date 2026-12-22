// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import {
  AdaptiveLadder, CAP_INTERVAL_S, TICK_MS, contributionFor, isEffective, leverIds, leverLabels, leverNames,
  type LeverBase,
} from '../src/features/adaptive-quality/ladder';

const BASE: LeverBase = { reflection: true, ao: true, frameIntervalS: 0 };
const WIREFRAME = { ...BASE, reflection: false, ao: false };

// Both endpoints are evaluation ticks. At 60 Hz each subsequent tick receives 15 frames.
function drive(ladder: AdaptiveLadder, first: number, last: number,
  cpu: number | ((frame: number) => number) = 40, base = BASE) {
  const changes: [number, number][] = [];
  for (let now = first; now <= last; now += TICK_MS) {
    const end = now * 60 / 1000;
    for (let frame = Math.max(0, end - 14); frame <= end; frame++) {
      ladder.addSample(frame * 1000 / 60, typeof cpu === 'number' ? cpu : cpu(frame));
    }
    const before = ladder.level;
    const level = ladder.evaluate(now, false, base);
    if (level !== before) changes.push([now, level]);
  }
  return changes;
}

function lowered() {
  const ladder = new AdaptiveLadder();
  drive(ladder, 0, 2250);
  return ladder;
}

describe('adaptive quality timing', () => {
  it('uses the open lower window boundary and nearest rank with at least ten samples', () => {
    const ladder = new AdaptiveLadder();
    for (let i = 0; i < 20; i++) ladder.addSample(i * 100, 20 - i);
    expect(ladder.p95(1900)).toBe(19);
    expect(ladder.samples(2000)).toBe(19);
    expect(ladder.p95(2000)).toBe(19);
    expect(ladder.p95(2900)).toBe(10);
    expect(ladder.samples(3000)).toBe(9);
    expect(ladder.p95(3000)).toBeNull();
  });

  it('keeps the most recent samples when the ring wraps', () => {
    const ladder = new AdaptiveLadder();
    for (let i = 0; i < 600; i++) ladder.addSample(i, i);
    expect(ladder.samples(600)).toBe(512);
    expect(ladder.p95(600)).toBe(574);
  });

  it('steps down within one tick of 2 s from frame zero and waits for lock plus hold each time', () => {
    const ladder = new AdaptiveLadder();
    expect(drive(ladder, 0, 2250)).toEqual([[2250, 1]]);
    expect(ladder.trigger).toBe('render-time');
    expect(ladder.samples(2250)).toBe(0);
    expect(ladder.p95(2250)).toBeNull();
    expect(drive(ladder, 2500, 15000)).toEqual([[6250, 2], [10250, 3]]);
  });

  it('holds at both thresholds and recovers within one tick of 10 s from the first low p95', () => {
    const ladder = lowered();
    expect(drive(ladder, 2500, 15000, 33)).toEqual([]);
    expect(drive(ladder, 15250, 27000, 19.8)).toEqual([]);
    let firstLow: number | undefined;
    for (let frame = 1621; frame <= 2460; frame++) {
      const now = frame * 1000 / 60;
      ladder.addSample(now, 10);
      if (firstLow === undefined && (ladder.p95(now) ?? Infinity) < 19.8) firstLow = now;
      if (frame % 15 === 0 && ladder.evaluate(now, false, BASE) === 0) {
        expect(firstLow).toBeDefined();
        expect(now - firstLow!).toBeGreaterThanOrEqual(10000);
        expect(now - firstLow!).toBeLessThanOrEqual(10250);
        break;
      }
    }
    expect(ladder.level).toBe(0);
    expect(ladder.trigger).toBeNull();
  });

  it.each([
    { name: 'square', cpu: (i: number) => i % 360 < 180 ? 40 : 10 },
    { name: 'sawtooth', cpu: (i: number) => 10 + (i % 360) / 9 },
    ...[4, 8, 12].map(period => ({
      name: `spike every ${period} frames`, cpu: (i: number) => i % period === 0 ? 60 : 10,
    })),
  ])('does not oscillate over 60 s of $name load', ({ cpu }) => {
    const changes = drive(new AdaptiveLadder(), 0, 60000, cpu);
    expect(changes.length).toBeGreaterThan(0);
    let previous = 0, direction = 0, reversals = 0;
    for (const [, level] of changes) {
      const next = Math.sign(level - previous);
      if (direction && direction !== next) reversals++;
      previous = level;
      direction = next;
    }
    expect(reversals).toBeLessThanOrEqual(1);
  });

  it('detects an inter-sample gap even when no tick sees a stale sample', () => {
    const ladder = new AdaptiveLadder();
    drive(ladder, 0, 1500);
    ladder.evaluate(1750, false, BASE);
    ladder.evaluate(2000, false, BASE);
    ladder.addSample(2001, 40);
    ladder.addSample(2237, 40);
    expect(ladder.evaluate(2250, false, BASE)).toBe(0);
    expect(drive(ladder, 2500, 4250)).toEqual([[4250, 1]]);
  });

  it('allows exactly 500 ms between samples but never changes with stale or missing data', () => {
    const ladder = new AdaptiveLadder();
    drive(ladder, 0, 1500);
    ladder.evaluate(1750, false, BASE);
    ladder.evaluate(2000, false, BASE);
    expect(ladder.evaluate(2250, true, BASE)).toBe(0);
    expect(ladder.evaluate(5000, true, BASE)).toBe(0);
    for (let now = 5250; now <= 7250; now += 250) {
      if (now % 500 === 250) ladder.addSample(now, 10);
      expect(ladder.evaluate(now, true, BASE)).toBe(now < 7250 ? 0 : 1);
    }
  });

  it('restarts pending overload and recovery holds on reader overrun', () => {
    const ladder = new AdaptiveLadder();
    drive(ladder, 0, 2000);
    ladder.markOverrun();
    expect(drive(ladder, 2250, 4250)).toEqual([[4250, 1]]);
    drive(ladder, 4500, 16000, 10);
    ladder.markOverrun();
    expect(drive(ladder, 16250, 26250, 10)).toEqual([[26250, 0]]);
  });

  it('suspends decisions, resumes with a fresh unlocked window and releases on reset', () => {
    const ladder = lowered();
    drive(ladder, 2500, 6000);
    ladder.suspend();
    expect(drive(ladder, 6250, 12000)).toEqual([]);
    expect(ladder.level).toBe(1);
    ladder.resume(12000);
    expect(ladder.samples(12000)).toBe(0);
    expect(drive(ladder, 12250, 14250)).toEqual([[14250, 2]]);
    ladder.reset(14250);
    expect(ladder.level).toBe(0);
    expect(ladder.trigger).toBeNull();
    expect(ladder.samples(14250)).toBe(0);
  });
});

describe('render-bound overload', () => {
  // Deliberately too few samples for the CPU signal.
  function tick(ladder: AdaptiveLadder, now: number, bound: boolean) {
    ladder.addSample(now, 10);
    return ladder.evaluate(now, bound, BASE);
  }

  it('counts immediately at start, then ignores 5 s and requires another full 2 s', () => {
    const ladder = new AdaptiveLadder();
    ladder.reset(0);
    for (let now = 0; now <= 9000; now += 250) {
      expect(tick(ladder, now, true)).toBe(now < 2000 ? 0 : now < 9000 ? 1 : 2);
    }
    expect(ladder.trigger).toBe('render-bound');
  });

  it('restarts on withdrawal and never accumulates alternating mode signals', () => {
    const ladder = new AdaptiveLadder();
    for (let now = 0; now < 6000; now += 250) {
      expect(tick(ladder, now, now % 500 === 0)).toBe(0);
    }
    for (let now = 6000; now <= 10000; now += 250) {
      expect(tick(ladder, now, now !== 7750)).toBe(now < 10000 ? 0 : 1);
    }
  });

  it('ignores pre-suspension diagnostics on resume', () => {
    const ladder = new AdaptiveLadder();
    ladder.suspend();
    ladder.resume(1000);
    for (let now = 1000; now <= 8000; now += 250) {
      expect(tick(ladder, now, true)).toBe(now < 8000 ? 0 : 1);
    }
  });
});

describe('effective quality levels', () => {
  it('skips disabled reflection both ways and respects a slower external cap', () => {
    const ladder = new AdaptiveLadder();
    const base = { ...BASE, reflection: false, frameIntervalS: 1 / 10 };
    expect(drive(ladder, 0, 10000, 40, base)).toEqual([[2250, 2]]);
    expect(drive(ladder, 10250, 22500, 10, base)).toEqual([[22000, 0]]);
    expect(isEffective(3, { ...BASE, frameIntervalS: CAP_INTERVAL_S - 1e-10 })).toBe(false);
    expect(isEffective(3, { ...BASE, frameIntervalS: CAP_INTERVAL_S - 2e-9 })).toBe(true);
  });

  it('stays at zero when all three levers are ineffective', () => {
    const ladder = new AdaptiveLadder();
    expect(drive(ladder, 0, 15000, 40, { ...WIREFRAME, frameIntervalS: 1 / 15 })).toEqual([]);
    expect(ladder.trigger).toBeNull();
  });

  it('rebases on preset changes and starts a locked generation only on a level change', () => {
    const ladder = lowered();
    drive(ladder, 2500, 6500);
    expect(ladder.rebase(BASE)).toBe(2);
    expect(ladder.samples(6500)).toBe(15);
    const preset = { ...BASE, ao: false };
    expect(ladder.rebase(preset)).toBe(1);
    expect(ladder.samples(6500)).toBe(0);
    expect(drive(ladder, 6750, 10500, 40, preset)).toEqual([[10500, 3]]);
  });

  it('drops both overrides on wireframe entry and keeps them released on exit', () => {
    const ladder = lowered();
    drive(ladder, 2500, 6250);
    expect(ladder.level).toBe(2);
    expect(ladder.rebase(WIREFRAME)).toBe(0);
    expect(ladder.rebase(BASE)).toBe(0);
  });

  it('reuses the contribution and reports only effective levers in level order', () => {
    const out = contributionFor(3, BASE);
    expect(out).toEqual({ reflection: false, ao: false, frameIntervalS: 1 / 15 });
    expect(leverNames(3, BASE)).toEqual(['reflection', 'ao', 'frameIntervalS']);
    expect(leverLabels(3, BASE)).toEqual(['reflection off', 'AO off', '15 fps cap']);
    expect(leverIds(3, BASE)).toEqual(['reflection:off', 'ao:off', 'fps:15']);
    const base = { ...BASE, reflection: false };
    expect(contributionFor(2, base, out)).toBe(out);
    expect(out).toStrictEqual({ ao: false });
    expect(leverLabels(2, base)).toEqual(['AO off']);
    expect(leverIds(3, WIREFRAME)).toEqual(['fps:15']);
    expect(contributionFor(0, BASE, out)).toStrictEqual({});
    expect(leverNames(0, BASE)).toEqual([]);
  });
});
