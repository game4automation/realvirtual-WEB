// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { readSamples, readStatus, readWindow } from '../src/core/engine/rv-render-stats';
import { runBenchmark } from '../src/core/engine/rv-render-benchmark';
import { activateRenderTiming, type RenderTimingHost, RVRenderTiming } from '../src/core/engine/rv-render-timing';
import { createFrameStats } from '../src/core/engine/rv-frame-stats';

const frame = createFrameStats();
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fakeTimer() {
  const canvas = new EventTarget();
  let active: object | null = null;
  let disjoint = false;
  const submissions: object[] = [];
  const ready = new Map<object, number>();
  const gl = {
    canvas, QUERY_RESULT_AVAILABLE: 1, QUERY_RESULT: 2,
    getExtension: () => ({ TIME_ELAPSED_EXT: 3, GPU_DISJOINT_EXT: 4 }),
    isContextLost: () => false,
    createQuery: vi.fn(() => ({})),
    deleteQuery: vi.fn(),
    beginQuery: vi.fn((_: number, q: object) => {
      if (active) throw new Error('nested query');
      active = q;
      ready.delete(q);
      submissions.push(q);
    }),
    endQuery: vi.fn(() => { active = null; }),
    getParameter: () => { const result = disjoint; disjoint = false; return result; },
    getQueryParameter(q: object, key: number) {
      if (key === 1) return ready.has(q);
      if (!ready.has(q)) throw new Error('blocking read');
      return ready.get(q);
    },
  };
  return {
    gl, context: gl as unknown as WebGL2RenderingContext,
    complete(i: number, ms: number) { ready.set(submissions[i], ms * 1e6); },
    disjoint() { disjoint = true; },
  };
}

describe('main render submissions', () => {
  it('renews the lease for sample readers and releases GPU resources without another frame', () => {
    vi.useFakeTimers();
    const loop: RenderTimingHost = { renderTiming: null };
    const timer = fakeTimer();
    expect(readStatus(loop)).toEqual({ active: false });
    const t = activateRenderTiming(loop);
    expect(loop.renderTiming).toBe(t);
    t.begin(timer.context);
    t.end(0, 1, true, frame);
    vi.advanceTimersByTime(9000);
    const { lastSeq } = readSamples(t, 0);
    expect(lastSeq).toBe(1);
    vi.advanceTimersByTime(9999);
    expect(loop.renderTiming).toBe(t);
    expect(timer.gl.deleteQuery).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(loop.renderTiming).toBeNull();
    expect(timer.gl.deleteQuery).toHaveBeenCalledTimes(4);
    timer.gl.canvas.dispatchEvent(new Event('webglcontextlost'));
    timer.gl.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(timer.gl.createQuery).toHaveBeenCalledTimes(4);
    expect(readStatus(loop)).toEqual({ active: false });
    const next = activateRenderTiming(loop);
    next.begin(timer.context);
    next.end(19000, 19002, true, frame);
    expect(readSamples(next, lastSeq)).toMatchObject({ lastSeq: 2, overrun: false, samples: [{ seq: 2 }] });
    expect(timer.gl.createQuery).toHaveBeenCalledTimes(8);
    next.dispose();
    expect(readStatus(loop)).toEqual({ active: false });
    expect(readSamples(next, lastSeq).lastSeq).toBe(2);
    next.dispose();
  });

  it('holds a long benchmark past idle expiry, then releases immediately unless a reader renewed', async () => {
    vi.useFakeTimers();
    const loop: RenderTimingHost = { renderTiming: null };
    const t = activateRenderTiming(loop), timer = fakeTimer();
    const run = runBenchmark(t, 12);
    vi.advanceTimersByTime(11_000);
    expect(loop.renderTiming).toBe(t);
    t.begin(timer.context);
    t.end(11_000, 11_001, true, frame);
    vi.advanceTimersByTime(1000);
    expect(await run).toMatchObject({ frames: 1 });
    expect(loop.renderTiming).toBeNull();
    expect(timer.gl.deleteQuery).toHaveBeenCalledTimes(4);
    const second = runBenchmark(activateRenderTiming(loop), 12);
    vi.advanceTimersByTime(11_000);
    readStatus(loop);
    vi.advanceTimersByTime(1000);
    await second;
    expect(loop.renderTiming).toBe(t);
    vi.advanceTimersByTime(9000);
    expect(loop.renderTiming).toBeNull();
  });

  it('uses the original frame time and independent thresholds and nearest ranks', () => {
    const t = new RVRenderTiming(), timer = fakeTimer();
    for (let i = 1; i <= 20; i++) {
      t.begin(timer.context);
      t.end(100 - i, 100, true, frame);
      if (i <= 9) timer.complete(i - 1, i * 2);
    }
    const first = readWindow(t, 2000);
    expect(first.cpu).toMatchObject({ p50: 10, p95: 19, samples: 20 });
    expect(first.gpu).toMatchObject({ p50: null, p95: null, samples: 9 });
    timer.complete(9, 20);
    expect(readWindow(t, 2000).gpu).toMatchObject({ p50: 10, p95: 20, samples: 10 });
    expect(readWindow(t, 2101).cpu).toMatchObject({ samples: 0, p95: null });
    expect(readWindow(t, 2101).gpu.samples).toBe(0);
    t.dispose();
    expect(readWindow(t, 2000).gpu).toMatchObject({ p95: null, samples: 0 });
  });

  it('keeps cursors independent, skips invalid submissions and reports only actual gaps', () => {
    vi.useFakeTimers();
    const t = activateRenderTiming({ renderTiming: null });
    expect(readSamples(t, 0)).toEqual({ lastSeq: 0, lastSampleMs: null, overrun: false, samples: [] });
    t.end(0, 1, true, frame);
    t.end(1, 2, false, frame);
    t.end(2, 5, true, frame);
    const second = readSamples(t, 1);
    expect(second).toEqual({ samples: [{ seq: 2, tMs: 5, cpuMs: 3, gpuMs: null }],
      lastSeq: 2, lastSampleMs: 5, overrun: false });
    expect(readSamples(t, 2)).toEqual({ ...second, samples: [] });
    expect(readSamples(t, 0).samples.map(s => s.seq)).toEqual([1, 2]);
    for (let i = 3; i <= 5000; i++) t.end(i, i + 5, true, frame);
    const { samples, overrun, lastSeq } = readSamples(t, 0);
    expect(overrun).toBe(true);
    expect(lastSeq).toBe(5000);
    expect(samples.length).toBeGreaterThan(100);
    expect(samples.every((s, i) => s.seq === 5001 - samples.length + i && s.tMs === s.seq + 5)).toBe(true);
    expect(readSamples(t, samples[0].seq - 1).overrun).toBe(false);
    expect(readSamples(t, samples[0].seq - 2).overrun).toBe(true);
  });

  it('reuses sample storage across wraps, also while accumulating a benchmark', async () => {
    vi.useFakeTimers();
    const loop: RenderTimingHost = { renderTiming: null };
    const t = activateRenderTiming(loop);
    const run = runBenchmark(t, 10);
    const storage = Object.values(t).filter(ArrayBuffer.isView);
    expect(storage.length).toBeGreaterThanOrEqual(4);
    const allocations = vi.fn();
    vi.stubGlobal('Float64Array', new Proxy(Float64Array, {
      construct(target, args) { allocations(); return Reflect.construct(target, args); },
    }));
    for (let i = 0; i < 5000; i++) {
      t.begin(null);
      t.end(i, i + (i < 1000 ? 50 : 1), i !== 4999, frame);
    }
    vi.unstubAllGlobals();
    expect(allocations).not.toHaveBeenCalled();
    const after = Object.values(t).filter(ArrayBuffer.isView);
    storage.forEach((v, i) => expect(after[i]).toBe(v));
    expect(readWindow(t, 5000).cpu.p95).toBe(1);
    vi.advanceTimersByTime(10_000);
    expect(await run).toMatchObject({ frames: 4999, invalidSamples: 1,
      cpuMs: { p50: 1, p95: 50, max: 50 }, gpuMs: { samples: 0, p95: null } });
  });

  it('fills four slots, skips GPU on saturation and associates late results by sequence', () => {
    const t = new RVRenderTiming(), timer = fakeTimer();
    for (let i = 0; i < 5; i++) {
      t.begin(timer.context);
      t.end(i, i + 1, true, frame);
    }
    expect(timer.gl.beginQuery).toHaveBeenCalledTimes(4);
    timer.complete(3, 0.75);
    timer.complete(1, 2);
    expect(readSamples(t, 0).samples.map(s => s.gpuMs)).toEqual([null, 2, null, 0.75, null]);
    timer.complete(0, 10);
    timer.disjoint();
    readSamples(t, 0);
    timer.complete(2, 11);
    expect(readSamples(t, 0).samples.map(s => s.gpuMs)).toEqual([null, 2, null, 0.75, null]);
    t.begin(timer.context);
    expect(t.begin(timer.context)).toBe(false);
    t.end(8, 9, false, frame);
    expect(timer.gl.endQuery).toHaveBeenCalledTimes(5);
    expect(timer.gl.createQuery).toHaveBeenCalledTimes(4);
    expect(readSamples(t, 5).samples).toHaveLength(0);
    t.dispose();
    expect(timer.gl.deleteQuery).toHaveBeenCalledTimes(4);
  });

  it('rejects a run on loss, forgets pending results and starts a fresh ring after restore', async () => {
    const t = new RVRenderTiming(), timer = fakeTimer();
    const run = runBenchmark(t, 10);
    t.begin(timer.context);
    t.end(1, 2, true, frame);
    timer.gl.canvas.dispatchEvent(new Event('webglcontextlost'));
    timer.complete(0, 4);
    await expect(run).rejects.toThrow(/context lost/i);
    expect(readWindow(t).gpuTimer).toBe('unavailable');
    timer.gl.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(timer.gl.createQuery).toHaveBeenCalledTimes(8);
    t.begin(timer.context);
    t.end(3, 4, true, frame);
    timer.complete(1, 6);
    expect(readSamples(t, 0).samples.map(s => s.gpuMs)).toEqual([null, 6]);
    t.dispose();
    timer.gl.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(timer.gl.createQuery).toHaveBeenCalledTimes(8);
  });

  it('isolates the benchmark from previous GPU work and averages even intermittent passes', async () => {
    vi.useFakeTimers();
    const t = new RVRenderTiming(), timer = fakeTimer(), stats = createFrameStats();
    t.begin(timer.context);
    t.end(0, 1, true, stats);
    const run = runBenchmark(t, 10);
    stats.reflection.triangles = 14;
    t.begin(timer.context);
    t.end(5, 6, true, stats);
    stats.reflection.triangles = 0;
    t.begin(timer.context);
    t.end(10, 12, true, stats);
    timer.complete(0, 100);
    timer.complete(1, 7);
    timer.complete(2, 9);
    vi.advanceTimersByTime(10_000);
    expect(await run).toMatchObject({ frames: 2, gpuMs: { samples: 2, p50: 7, p95: 9, max: 9 },
      passes: { mirror: { tris: 7, calls: 0 } } });
  });
});
