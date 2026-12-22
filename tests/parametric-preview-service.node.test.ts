// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ParametricEditStore } from '../src/core/editor/rv-parametric-edit-store';
import { ParametricPreviewService, parametricPreviewFor, type ParametricPreviewHost } from '../src/core/editor/rv-parametric-preview-service';

afterEach(() => vi.useRealTimers());

function fixture(duration: number) {
  vi.useFakeTimers(); vi.setSystemTime(0);
  const store = new ParametricEditStore({ L: 100, B: 50 });
  const service = new ParametricPreviewService(store);
  const started: { time: number; values: Readonly<Record<string, unknown>>; signal: AbortSignal }[] = [];
  const shown: unknown[] = [];
  const released: unknown[] = [];
  let active = 0; let maxActive = 0; let valid = true;
  const close = vi.fn();
  const host: ParametricPreviewHost = {
    valid: () => valid, close,
    async calculate(values, signal) {
      started.push({ time: Date.now(), values, signal });
      maxActive = Math.max(maxActive, ++active);
      await new Promise(resolve => setTimeout(resolve, duration));
      active--;
      return { show: () => { shown.push(values.L); }, release: () => { released.push(values.L); } };
    },
  };
  return { store, service, started, shown, released, close, host, maxActive: () => maxActive,
    invalidate: () => { valid = false; }, draft: (L: number) => service.draft({ L }, () => host) };
}

describe('target-bound parametric preview scheduling', () => {
  it('shares a service exactly with the target store', () => {
    const a = new ParametricEditStore({}); const b = new ParametricEditStore({});
    expect(parametricPreviewFor(a)).toBe(parametricPreviewFor(a));
    expect(parametricPreviewFor(a)).not.toBe(parametricPreviewFor(b));
  });

  it.each([200, 400])('keeps displaying during continuous dragging with %i ms calculations', async (duration) => {
    const f = fixture(duration);
    f.draft(101); await vi.advanceTimersByTimeAsync(0);
    expect(f.store.getSnapshot().previewBusy).toBe(true);
    for (let i = 1; i <= 20; i++) {
      await vi.advanceTimersByTimeAsync(50); f.draft(101 + i);
    }
    // Geometry appears repeatedly BEFORE release; raw input never resets a deadline.
    expect(f.shown.length).toBeGreaterThanOrEqual(Math.floor(1000 / Math.max(250, duration)));
    const period = Math.max(250, duration);
    expect(f.started.slice(0, 3).map(r => r.time)).toEqual([0, period, period * 2]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.shown.at(-1)).toBe(121);
    expect(f.store.getSnapshot().previewBusy).toBe(false);
    expect(f.maxActive()).toBe(1);
    expect(f.store.getSnapshot().sceneValues).toEqual({ L: 100, B: 50 });
    f.service.cancel();
    expect(f.store.getSnapshot().draft).toEqual({ L: 100, B: 50 });
    expect(f.store.getSnapshot().previewing).toBe(false);
    expect(f.close).toHaveBeenCalledOnce();
  });

  it('coalesces intermediate drafts while busy and calculates only the newest pending one', async () => {
    const f = fixture(400);
    f.draft(200); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100); f.draft(300);
    await vi.advanceTimersByTimeAsync(100); f.draft(400);
    await vi.advanceTimersByTimeAsync(50);
    expect(f.started[0].signal.aborted).toBe(false);
    expect(f.started).toHaveLength(1); // shared computation is still awaited
    await vi.advanceTimersByTimeAsync(149);
    expect(f.started).toHaveLength(1);
    expect(f.shown).toEqual([]);
    await vi.advanceTimersByTimeAsync(1); // first calculation finishes at 400 ms
    expect(f.released).toEqual([]); expect(f.shown).toEqual([200]);
    expect(f.started[1].values).toEqual({ L: 400, B: 50 });
    await vi.advanceTimersByTimeAsync(400);
    expect(f.shown).toEqual([200, 400]); expect(f.released).toEqual([200]); expect(f.maxActive()).toBe(1);
    f.service.cancel(); expect(f.released).toEqual([200, 400]);
  });

  it('discards an obsolete gesture result before starting the newest gesture', async () => {
    const f = fixture(400);
    f.draft(200); await vi.advanceTimersByTimeAsync(0);
    f.service.cancel(); f.draft(300); f.draft(400);
    expect(f.started[0].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(399);
    expect(f.started).toHaveLength(1);
    expect(f.shown).toEqual([]); expect(f.released).toEqual([]);
    await vi.advanceTimersByTimeAsync(1); // await/release the obsolete job before starting another
    expect(f.shown).toEqual([]); expect(f.released).toEqual([200]);
    expect(f.started[1].values.L).toBe(400);
    await vi.advanceTimersByTimeAsync(400);
    expect(f.shown).toEqual([400]); expect(f.maxActive()).toBe(1);
    f.service.cancel();
  });

  it('releases a result arriving after Escape and closes its source only when idle', async () => {
    const f = fixture(400);
    f.draft(200); await vi.advanceTimersByTimeAsync(0);
    f.service.cancel(); f.service.cancel();
    expect(f.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(f.shown).toEqual([]); expect(f.released).toEqual([200]);
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.store.getSnapshot().draft).toEqual({ L: 100, B: 50 });
  });

  it('drops results from a deleted target or a replaced document', async () => {
    const f = fixture(200);
    f.draft(200); await vi.advanceTimersByTimeAsync(0);
    f.invalidate(); await vi.advanceTimersByTimeAsync(200);
    expect(f.shown).toEqual([]); expect(f.released).toEqual([200]);
    expect(f.store.getSnapshot().previewing).toBe(false);
    expect(f.close).toHaveBeenCalledOnce();
  });

  it('reports a calculation failure without changing committed values', async () => {
    const f = fixture(0);
    f.host.calculate = async () => { throw new Error('Invalid geometry'); };
    f.draft(200); await vi.advanceTimersByTimeAsync(0);
    expect(f.store.getSnapshot().error).toBe('Invalid geometry');
    expect(f.store.getSnapshot().sceneValues.L).toBe(100);
    f.service.cancel();
  });
});
