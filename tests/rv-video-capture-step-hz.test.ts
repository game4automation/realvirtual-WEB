// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3b (V2) — video capture, still and stage record step the model in
 * the loop's step (`loop.setFixedTimeStepHz`, engine API), with a time accumulator: frame k
 * ends on the step boundary nearest to sim time warmup + k/fps.
 *
 *  - pure time model: 60 Hz = exactly 60/fps steps per frame (the pre-3b sequence),
 *    250 Hz / 30 fps = 8 or 9 steps per frame, never drifting;
 *  - real viewer at 250 Hz: every step gets dt = 1/250 and frame k shows sim time
 *    k/fps (± half a step);
 *  - `ctx.simCapture` ticks are model ticks (1/250 s at 250 Hz, 1/60 s by default).
 *
 * The default 60 Hz capture is guarded by the existing `rv-video-capture*.test.ts`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { loadVideoFixture } from './helpers/video-capture-fixture';
import {
  FIXED_STEP_HZ, captureStepHz, captureStepsBeforeFrame, captureStepsOfFrame, normalizeVideoOptions, recordVideo,
} from '../src/core/engine/rv-video-capture';
import { createSimCaptureFacade, type SimCaptureHost } from '../src/core/facades/stage-record-facades';
import { CaptureController } from '../src/core/viewer/rv-viewer-capture';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVViewerPlugin } from '../src/core/rv-plugin';

describe('capture collision evaluation blocks', () => {
  it('flushes each six-step block and the remainder without resetting matrix substeps', () => {
    const flushSteps: number[] = [];
    let steps = 0;
    let walks = 0;
    const host = {
      _capture: { blockStep: 0 },
      loop: { fixedTimeStep: 1 / 60, maxSubSteps: 6 },
      // plan-2676 F8: the scene walk before every step but the first of a capture block.
      scene: { updateMatrixWorld: () => { walks++; } },
      fixedUpdate: () => { steps++; },
      collisionManager: { flushDue: () => { flushSteps.push(steps); return true; } },
      markRenderDirty: () => {},
    };
    const capture = new CaptureController(host as unknown as RVViewer);
    capture.captureStep(180);
    expect(flushSteps).toEqual(Array.from({ length: 30 }, (_, i) => (i + 1) * 6));
    expect(host._capture.blockStep).toBe(180);
    expect(walks).toBe(179);
    capture.captureStep(7);
    expect(flushSteps.slice(-2)).toEqual([186, 187]);
    expect(host._capture.blockStep).toBe(187);
    expect(walks).toBe(186); // the block continues: every further step walks first
    capture.captureStep(0);
    expect(flushSteps).toHaveLength(32);
  });
});

describe('capture time model (pure)', () => {
  it('60 Hz: exactly 60/fps steps per frame — the sequence before plan-2330', () => {
    for (const fps of [30, 60]) {
      for (let i = 0; i < 300; i++) expect(captureStepsOfFrame(i, 60, fps)).toBe(60 / fps);
    }
    expect(normalizeVideoOptions({ seconds: 1, fps: 30, warmupSeconds: 0.5 })).toMatchObject({ warmupSteps: 30, stepsPerFrame: 2 });
  });

  it('250 Hz / 30 fps: 8 or 9 steps per frame, frame k ends at the step nearest to k/fps, no drift', () => {
    let total = 0;
    for (let i = 0; i < 300; i++) {
      const n = captureStepsOfFrame(i, 250, 30);
      expect([8, 9]).toContain(n);
      total += n;
      expect(Math.abs(total / 250 - (i + 1) / 30)).toBeLessThanOrEqual(0.5 / 250 + 1e-12);
    }
    expect(total).toBe(2500); // 10 s
    expect(captureStepsBeforeFrame(30, 250, 30)).toBe(250);
    expect(normalizeVideoOptions({ seconds: 1, fps: 30, warmupSeconds: 0.5 }, 250)).toMatchObject({ warmupSteps: 125 });
  });

  it('the capture rate is the viewer model step, else the 60 Hz default', () => {
    expect(captureStepHz({})).toBe(FIXED_STEP_HZ);
    expect(captureStepHz({ simStepHz: 250 })).toBe(250);
    expect(captureStepHz({ simStepHz: Number.NaN })).toBe(FIXED_STEP_HZ);
  });
});

describe('ctx.simCapture ticks are model ticks', () => {
  function host(hz?: number) {
    const calls: Array<[number, number | undefined]> = [];
    const frameDts: number[] = [];
    const h: SimCaptureHost = {
      capturePreflight: () => null,
      beginCapture: (o) => { frameDts.push(o.frameDt); },
      captureStep: (steps, dt) => { calls.push([steps, dt]); },
      endCapture: () => {},
      captureAbortReason: null,
      ...(hz !== undefined ? { simStepHz: hz } : {}),
    };
    return { h, calls, frameDts };
  }

  it('250 Hz: step(1) advances 1/250 s; default: 1/60 s', () => {
    for (const [hz, dt] of [[250, 1 / 250], [undefined, 1 / 60]] as const) {
      const { h, calls, frameDts } = host(hz);
      const begun = createSimCaptureFacade(h).begin();
      if (!('session' in begun)) throw new Error('refused');
      begun.session.step(1);
      begun.session.end();
      expect(calls).toEqual([[1, dt]]);
      expect(frameDts).toEqual([dt]);
    }
  });

  it('pins each session to its initial step across 250 -> 100 -> 60 Hz changes', () => {
    const { h, calls, frameDts } = host(250);
    const facade = createSimCaptureFacade(h);
    const first = facade.begin();
    if (!('session' in first)) throw new Error('refused');
    first.session.step(1);
    Object.assign(h, { simStepHz: 100 });
    first.session.step(2);
    Object.assign(h, { simStepHz: 60 });
    first.session.step(3);
    first.session.end();
    const second = facade.begin();
    if (!('session' in second)) throw new Error('refused');
    second.session.step(1);
    second.session.end();
    expect(calls).toEqual([[1, 1 / 250], [2, 1 / 250], [3, 1 / 250], [1, 1 / 60]]);
    expect(frameDts).toEqual([1 / 250, 1 / 60]);
  });
});

describe('video capture of a 250 Hz model (real viewer)', () => {
  let handle: TestViewerHandle;
  let viewer: RVViewer;

  beforeAll(async () => {
    handle = await createTestViewer('webgl', { width: 400, height: 300 });
    viewer = handle.viewer;
    await loadVideoFixture(viewer);
  }, 120_000);
  afterAll(() => {
    viewer?.loop.setFixedTimeStepHz(60);
    handle?.dispose();
  });
  beforeEach(() => { viewer.loop.setFixedTimeStepHz(250); viewer.resetSimulation(); viewer.loop.setFixedTimeStepHz(250); });

  it('steps in 1/250 s, frame k at sim time warmup + k/fps (± half a step)', async () => {
    expect(viewer.simStepHz).toBe(250);
    const dts = new Set<number>();
    let steps = 0;
    const probe: RVViewerPlugin = {
      id: 'capture-step-hz-probe',
      onFixedUpdatePre: (dt: number) => { dts.add(dt); steps++; },
    } as RVViewerPlugin;
    viewer.use(probe);
    try {
      const start = viewer.simTime;
      const sims: number[] = [];
      const r = await recordVideo(viewer, {
        width: 320, height: 240, fps: 30, seconds: 0.5, warmupSeconds: 0.25, quality: 'standard',
        path: { kind: 'fixed' },
        onProgress: () => { sims.push(viewer.simTime - start); },
      });
      expect(r.frames).toBe(15);
      expect([...dts]).toEqual([1 / 250]);
      // warmup round(0.25 · 250) = 63 steps (0.252 s) + 0.5 s of frames = 125 steps
      expect(steps).toBe(63 + 125);
      expect(r.simEnd - r.simStart).toBeCloseTo(0.5, 9);
      const warm = 63 / 250;
      sims.forEach((s, i) => expect(Math.abs(s - (warm + (i + 1) / 30))).toBeLessThanOrEqual(0.5 / 250 + 1e-9));
    } finally {
      viewer.removePlugin('capture-step-hz-probe');
    }
  }, 90_000);
});
