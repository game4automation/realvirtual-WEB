// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdUntilSceneReady } from '../src/core/hmi/splash-scene-ready-hold';

function fixture(total = 3) {
  let ready!: () => void;
  const sceneReady = new Promise<void>(resolve => { ready = resolve; });
  const progress = { total, pending: total, materialized: 0, missing: 0 };
  const listeners = new Map<string, Set<() => void>>();
  const host = {
    placements: { progress },
    whenSceneReady: () => sceneReady,
    on(event: string, fn: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return () => { listeners.get(event)!.delete(fn); };
    },
  };
  const emit = (event: string) => listeners.get(event)?.forEach(fn => fn());
  const ui = {
    setStatus: vi.fn(),
    hide: vi.fn((afterHidden?: () => void) => afterHidden?.()),
    notice: vi.fn(),
    isStale: vi.fn(() => false),
  };
  const start = () => holdUntilSceneReady(host, ui, 1000);
  const expectClean = () => {
    for (const callbacks of listeners.values()) expect(callbacks.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  };
  return { start, ready, progress, emit, ui, expectClean };
}

describe('layout loading overlay', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('updates both progress events and holds through final regeneration', async () => {
    const { start, ready, progress, emit, ui, expectClean } = fixture();
    const done = start();
    await Promise.resolve();
    expect(ui.setStatus).toHaveBeenLastCalledWith('Creating layout… 0 / 3');
    expect(ui.hide).not.toHaveBeenCalled();
    Object.assign(progress, { materialized: 1, pending: 2 });
    emit('layout-content-added');
    expect(ui.setStatus).toHaveBeenLastCalledWith('Creating layout… 1 / 3');
    Object.assign(progress, { materialized: 2, pending: 0, missing: 1 });
    emit('placements-state-changed');
    expect(ui.setStatus).toHaveBeenLastCalledWith('Creating layout… 3 / 3');
    emit('placements-materialized');
    expect(ui.hide).not.toHaveBeenCalled();
    ready();
    await done;
    expect(ui.hide).toHaveBeenCalledTimes(1);
    expect(ui.notice).not.toHaveBeenCalled();
    expectClean();
  });

  it.each([0, 3])('hides an already ready scene with %i references without a timer or status', async total => {
    const { start, ready, progress, ui, expectClean } = fixture(total);
    Object.assign(progress, { materialized: total, pending: 0 });
    ready();
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      await start();
      expect(timer).not.toHaveBeenCalled();
      expect(ui.hide).toHaveBeenCalledTimes(1);
      expect(ui.setStatus).not.toHaveBeenCalled();
      expectClean();
    } finally { timer.mockRestore(); }
  });

  it('times out once and waits for the splash to finish fading before the notice', async () => {
    const { start, ready, ui, expectClean } = fixture();
    let finishFade!: () => void;
    ui.hide.mockImplementation(afterHidden => { finishFade = afterHidden!; });
    const done = start();
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expectClean();
    expect(ui.hide).toHaveBeenCalledTimes(1);
    expect(ui.notice).not.toHaveBeenCalled();
    finishFade();
    expect(ui.notice).toHaveBeenCalledWith('Layout is still loading — some parts may appear later.');
    ready();
    await Promise.resolve();
    expect(ui.hide).toHaveBeenCalledTimes(1);
    expect(ui.notice).toHaveBeenCalledTimes(1);
  });

  it.each(['ready', 'timeout'])('leaves a newer load or error alone at %s', async outcome => {
    const { start, ready, emit, ui, expectClean } = fixture();
    const done = start();
    await Promise.resolve();
    ui.isStale.mockReturnValue(true);
    ui.setStatus.mockClear();
    emit('layout-content-added');
    if (outcome === 'ready') ready();
    else await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(ui.setStatus).not.toHaveBeenCalled();
    expect(ui.hide).not.toHaveBeenCalled();
    expect(ui.notice).not.toHaveBeenCalled();
    expectClean();
  });
});
