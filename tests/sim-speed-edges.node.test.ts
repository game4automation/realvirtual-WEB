// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2676 9.8 (F7, D10, T3) — the edge readers of the speed factor:
 *  - video: the factor enters BEFORE the cumulative step rounding (frame k ends after
 *    round(k·hz/fps·factor) steps), the fixed dt stays; the raster and the cinematic path share
 *    `captureStepsOfFrame`, and the factor comes from the loop's time scale (x1 in DES);
 *  - sound: the engine gets the REACHED factor (a follower: the leader's);
 * WebStartLayout.SpeedFactor reaches `sim.speedOverride` unchanged (0 = keep, unchanged code); the old-value
 * mapping is the command's rule, pinned for every origin in sim-speed-command.node.test.ts. The no-data
 * window (sim time divided by the factor, now fed the reached one) is pinned in sim-speed-scaling.node.test.ts.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  captureSpeedFactor, captureStepsBeforeFrame, captureStepsOfFrame,
} from '../src/core/engine/rv-video-capture';
import { SoundSystemPlugin } from '../src/plugins/sound-system-plugin';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';

afterEach(() => { setDriveSpeedOverride(1); });

describe('video capture records like the live view (F7)', () => {
  const total = (frames: number, hz: number, fps: number, f: number) => {
    let n = 0;
    for (let i = 0; i < frames; i++) n += captureStepsOfFrame(i, hz, fps, f);
    return n;
  };

  it('x0.25 / x0.5 / x2.5: cumulative steps = round(k·hz/fps·factor), whole steps only, no drift', () => {
    for (const fps of [30, 60]) {
      for (const f of [0.25, 0.5, 2.5]) {
        let cum = 0;
        for (let i = 0; i < 240; i++) {
          const n = captureStepsOfFrame(i, 60, fps, f);
          expect(Number.isInteger(n)).toBe(true);
          cum += n;
          expect(cum).toBe(captureStepsBeforeFrame(i + 1, 60, fps, f));
          expect(Math.abs(cum / 60 - ((i + 1) * f) / fps)).toBeLessThanOrEqual(0.5 / 60 + 1e-12);
        }
      }
    }
    // x0.25 at 60 Hz / 60 fps: one step every 4th frame; 10 s of video = 2.5 s simulated.
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(i => captureStepsOfFrame(i, 60, 60, 0.25)).reduce((a, b) => a + b, 0)).toBe(2);
    expect(total(600, 60, 60, 0.25)).toBe(150);
    expect(total(300, 60, 30, 2.5)).toBe(1500);
  });

  it('x1 is the sequence before plan-2676', () => {
    for (let i = 0; i < 100; i++) {
      expect(captureStepsOfFrame(i, 60, 30, 1)).toBe(captureStepsOfFrame(i, 60, 30));
      expect(captureStepsOfFrame(i, 250, 30, 1)).toBe(captureStepsOfFrame(i, 250, 30));
    }
  });

  it('the factor is the loop time scale; missing, zero or invalid records at x1', () => {
    expect(captureSpeedFactor({})).toBe(1);
    expect(captureSpeedFactor({ loop: null })).toBe(1);
    expect(captureSpeedFactor({ loop: { speedProvider: () => 4 } })).toBe(4);
    expect(captureSpeedFactor({ loop: { speedProvider: () => 0 } })).toBe(1);
    expect(captureSpeedFactor({ loop: { speedProvider: () => Number.NaN } })).toBe(1);
    expect(captureSpeedFactor({ loop: { speedProvider: () => { throw new Error('no kernel'); } } })).toBe(1);
  });
});

describe('sound gets the reached factor (D10, D8)', () => {
  function rendered(viewer: Record<string, unknown>) {
    const plugin = new SoundSystemPlugin();
    const frames: number[] = [];
    const p = plugin as unknown as Record<string, unknown>;
    p._viewer = viewer;
    p._engine = { enabled: true, previewing: false, frame: (f: { timeFactor: number }) => { frames.push(f.timeFactor); } };
    p._mod = { listenerCameraOf: () => null };
    plugin.onRender(1 / 60);
    return frames.at(-1);
  }
  const base = { isSimulationPaused: false, fixedStepCount: 0, loop: { fixedTimeStep: 1 / 60 } };

  it('fresh load sample: the reached factor; no sample: the requested one', () => {
    setDriveSpeedOverride(20);
    expect(rendered({ ...base, simLoad: { active: true, sampleAtMs: performance.now(), loopPace: 7.3 } })).toBe(7.3);
    expect(rendered({ ...base, simLoad: { active: true, sampleAtMs: performance.now() - 5000, loopPace: 7.3 } })).toBe(20);
    expect(rendered({ ...base })).toBe(20);
  });

  it('a follower sounds at the leader\'s reached (else requested) factor', () => {
    const handlers: Array<(s: unknown) => void> = [];
    const viewer = { ...base, on: (event: string, cb: (s: unknown) => void) => { if (event === 'multiuser-changed') handlers.push(cb); return () => {}; } };
    const plugin = new SoundSystemPlugin();
    const p = plugin as unknown as Record<string, unknown>;
    const frames: number[] = [];
    // init wires the subscriptions; the rest of init needs no scene.
    try { plugin.init(viewer as never); } catch { /* sound hub / settings may be absent in node */ }
    p._engine = { enabled: true, previewing: false, frame: (f: { timeFactor: number }) => { frames.push(f.timeFactor); } };
    p._mod = { listenerCameraOf: () => null };
    for (const h of handlers) h({ leaderRunState: { running: true, paused: false, speed: 10, resetCount: 0, reachedSpeed: 9.1 } });
    plugin.onRender(1 / 60);
    expect(frames.at(-1)).toBe(9.1);
    for (const h of handlers) h({ leaderRunState: { running: true, paused: false, speed: 10, resetCount: 0 } });
    plugin.onRender(1 / 60);
    expect(frames.at(-1)).toBe(10);
    p._engine = null;
    plugin.dispose();
  });
});
