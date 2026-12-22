// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { waitForSignal, waitUntil, type WaitReason } from '../src/core/testing/sim-wait-core';
import { waitSimSeconds } from '../src/core/testing/sim-wait-time-command';

function setup() {
  const store = new SignalStore(); store.register('Ready', 'Signals/Ready', false, 'PLCOutputBool');
  const listeners = new Map<string, Set<() => void>>();
  const viewer = { signalStore: store, simTime: 0,
    on: (event: string, cb: () => void) => {
      const set = listeners.get(event) ?? new Set<() => void>();
      listeners.set(event, set); set.add(cb); return () => { set.delete(cb); };
    },
  };
  const emit = (event: string) => { for (const cb of [...(listeners.get(event) ?? [])]) cb(); };
  const count = () => [...listeners.values()].reduce((n, set) => n + set.size, 0);
  return { store, viewer, emit, count };
}
afterEach(() => vi.useRealTimers());

for (const kind of ['signal', 'time'] as const) describe(`${kind} wait cleanup`, () => {
  function start(viewer: ReturnType<typeof setup>['viewer'], signal?: AbortSignal) {
    return kind === 'signal'
      ? waitForSignal(viewer as never, { signal: 'Ready', value: true, timeoutSec: 1 }, { signal })
      : waitSimSeconds(viewer as never, { simSeconds: 1, timeoutSec: 1 }, { signal });
  }
  it('pre-aborted signals install no subscription, event listener or timer', async () => {
    vi.useFakeTimers(); const { viewer, store, count } = setup();
    const subscribe = vi.spyOn(store, 'subscribe'); const on = vi.spyOn(viewer, 'on');
    const controller = new AbortController(); controller.abort();
    expect(await start(viewer, controller.signal)).toMatchObject({ reason: 'aborted' });
    expect(subscribe).not.toHaveBeenCalled(); expect(on).not.toHaveBeenCalled();
    expect(count()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['abort', 'timeout', 'met', 'model-cleared', 'model-loaded', 'simulation-reset'])('releases every resource on %s', async (ending) => {
    vi.useFakeTimers(); const { viewer, store, emit, count } = setup();
    const baselineOff = store.subscribe('Ready', () => {});
    const baseline = store.listenerCount('Ready');
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const p = start(viewer, controller.signal);
    expect(count()).toBeGreaterThan(0);
    if (ending === 'abort') controller.abort();
    else if (ending === 'timeout') await vi.advanceTimersByTimeAsync(1000);
    else if (ending === 'met') {
      store.set('Ready', true); viewer.simTime = 1; emit('simulation-tick-start');
    } else emit(ending);
    const reason = ending === 'abort' ? 'aborted' : ending.startsWith('model') ? 'model-changed' : ending === 'simulation-reset' ? 'sim-reset' : ending;
    expect(await p).toMatchObject({ reason });
    expect(store.listenerCount('Ready')).toBe(baseline);
    expect(count()).toBe(0); expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    controller.abort(); emit('simulation-reset');
    expect(await p).toMatchObject({ reason }); baselineOff();
  });
});

describe('waitUntil registration and completion', () => {
  it.each(['on', 'subscribe'] as const)('handles abort during %s registration and releases the late unsubscribe once', async (phase) => {
    vi.useFakeTimers();
    const { viewer, count, emit } = setup();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const answer = vi.fn((reason: WaitReason) => reason);
    const lateOff = vi.fn();
    const originalOn = viewer.on;
    if (phase === 'on') vi.spyOn(viewer, 'on').mockImplementation((event, cb) => {
      const off = originalOn(event, cb);
      controller.abort();
      return () => { off(); lateOff(); };
    });
    let active = 0;
    const subscribe = vi.fn((_finish: (reason: WaitReason) => void, add: (off: () => void) => void) => {
      active++;
      controller.abort();
      add(() => { active--; lateOff(); });
    });
    const p = waitUntil(viewer as never, 1, controller.signal, subscribe, answer);
    expect(await p).toBe('aborted');
    emit('simulation-reset'); controller.abort();
    expect(answer).toHaveBeenCalledTimes(1); expect(answer).toHaveBeenCalledWith('aborted');
    expect(lateOff).toHaveBeenCalledTimes(1);
    expect(active).toBe(0); expect(count()).toBe(0); expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledTimes(1);
    if (phase === 'on') expect(subscribe).not.toHaveBeenCalled();
  });

  it('finishes before subscribe returns its unsubscribe and ignores competing finishes', async () => {
    vi.useFakeTimers();
    const { viewer, count, emit } = setup();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const answer = vi.fn((reason: WaitReason) => { emit('simulation-reset'); return reason; });
    let active = 0;
    const lateOff = vi.fn(() => { active--; });
    const p = waitUntil(viewer as never, 1, controller.signal, (finish, add) => {
      active++;
      finish('met');
      finish('timeout'); controller.abort(); emit('model-cleared');
      add(lateOff);
      finish('sim-reset');
    }, answer);
    expect(await p).toBe('met');
    expect(answer).toHaveBeenCalledTimes(1); expect(answer).toHaveBeenCalledWith('met');
    expect(lateOff).toHaveBeenCalledTimes(1);
    expect(active).toBe(0); expect(count()).toBe(0); expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it.each(['subscribe', 'answer', 'on', 'pre-aborted-answer'] as const)('rejects and cleans up when %s throws', async (phase) => {
    vi.useFakeTimers();
    const { viewer, count, emit } = setup();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const error = new Error(phase);
    let active = 0;
    const off = vi.fn(() => { active--; });
    const answer = vi.fn((reason: WaitReason) => {
      if (phase === 'answer' || phase === 'pre-aborted-answer') throw error;
      return reason;
    });
    if (phase === 'pre-aborted-answer') controller.abort();
    if (phase === 'on') {
      const originalOn = viewer.on;
      let calls = 0;
      vi.spyOn(viewer, 'on').mockImplementation((event, cb) => {
        if (++calls === 2) throw error;
        return originalOn(event, cb);
      });
    }
    const p = waitUntil(viewer as never, 1, controller.signal, (finish, add) => {
      active++; add(off);
      if (phase === 'subscribe') throw error;
      finish('met'); finish('timeout');
    }, answer);
    await expect(p).rejects.toBe(error);
    controller.abort(); emit('model-loaded');
    expect(answer).toHaveBeenCalledTimes(phase === 'answer' || phase === 'pre-aborted-answer' ? 1 : 0);
    expect(off).toHaveBeenCalledTimes(phase === 'subscribe' || phase === 'answer' ? 1 : 0);
    expect(active).toBe(0); expect(count()).toBe(0); expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledTimes(phase === 'pre-aborted-answer' ? 0 : 1);
  });
});
