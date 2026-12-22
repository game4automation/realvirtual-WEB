// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnosticsCollector, type DiagEntry } from '../src/core/diagnostics/rv-diagnostics-collector';
import { batchByUtf8, DiagnosticsStreamer } from '../src/core/diagnostics/rv-diagnostics-streamer';

const entry = (msg: string, stack?: string): DiagEntry => ({
  t: new Date().toISOString(), src: 'web', lvl: 'error', cat: 'window', msg, stack, tab: 'tab',
});

beforeEach(() => diagnosticsCollector.clear());

describe('DiagnosticsStreamer', () => {
  it('waits for every batch through the captured queue watermark', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const streamer = new DiagnosticsStreamer({ fetch: fetchFn, servedByConnect: async () => true });
    try {
      await streamer.start(); streamer.clearQueueForTests();
      for (let i = 0; i < 450; i++) streamer.enqueue(entry(`queued-${i}`));
      let complete = false;
      const waiting = streamer.flushAndWait().then(acknowledged => { complete = true; return acknowledged; });
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(complete).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await waiting).toBe(true);
      expect(fetchFn.mock.calls.map(call => JSON.parse(String(call[1].body)).entries.length)).toEqual([200, 200, 50]);
      expect(streamer.getStatus().queued).toBe(0);
    } finally { streamer.stop(); vi.useRealTimers(); }
  });

  it('waits for an in-flight request and then the remaining batches', async () => {
    vi.useFakeTimers();
    let acknowledge!: (response: Response) => void;
    const fetchFn = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { acknowledge = resolve; }))
      .mockResolvedValue(new Response('', { status: 200 }));
    const streamer = new DiagnosticsStreamer({ fetch: fetchFn, servedByConnect: async () => true });
    try {
      await streamer.start(); streamer.clearQueueForTests();
      for (let i = 0; i < 250; i++) streamer.enqueue(entry(`queued-${i}`));
      const sending = streamer.flush();
      let complete = false;
      const waiting = streamer.flushAndWait().then(acknowledged => { complete = true; return acknowledged; });
      await vi.advanceTimersByTimeAsync(1200);
      expect(complete).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      acknowledge(new Response('', { status: 200 }));
      await sending;
      await vi.advanceTimersByTimeAsync(1100);
      expect(await waiting).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(streamer.getStatus().queued).toBe(0);
    } finally { streamer.stop(); vi.useRealTimers(); }
  });

  it('does not extend the watermark for entries enqueued while waiting', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    const streamer = new DiagnosticsStreamer({ fetch: fetchFn, servedByConnect: async () => true });
    try {
      await streamer.start(); streamer.clearQueueForTests();
      streamer.enqueue(entry('before snapshot'));
      const waiting = streamer.flushAndWait();
      streamer.enqueue(entry('after watermark'));
      await vi.advanceTimersByTimeAsync(25);
      expect(await waiting).toBe(true);
      expect(streamer.getQueueForTests().map(item => item.msg)).toEqual(['after watermark']);
    } finally { streamer.stop(); vi.useRealTimers(); }
  });

  it('bounds waiting for a never-resolving in-flight request', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(() => new Promise<Response>(() => {}));
    const streamer = new DiagnosticsStreamer({ fetch: fetchFn, servedByConnect: async () => true });
    try {
      await streamer.start(); streamer.clearQueueForTests();
      streamer.enqueue(entry('stuck'));
      const waiting = streamer.flushAndWait();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await waiting).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(streamer.getStatus().queued).toBe(1);
    } finally { streamer.stop(); vi.useRealTimers(); }
  });

  it('does not treat a rejected batch as an acknowledgement', async () => {
    const streamer = new DiagnosticsStreamer({
      fetch: vi.fn().mockResolvedValue(new Response('', { status: 403 })), servedByConnect: async () => true,
    });
    try {
      await streamer.start(); streamer.clearQueueForTests();
      streamer.enqueue(entry('rejected'));
      expect(await streamer.flushAndWait()).toBe(false);
      expect(streamer.getStatus().rejectedBatches).toBe(1);
    } finally { streamer.stop(); }
  });

  it.each([404, 405])('disables permanently on %s and preserves the capped queue', async status => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchFn = vi.fn().mockResolvedValue(new Response('', { status }));
    const clearTimeoutFn = vi.fn();
    const setTimeoutFn = vi.fn(() => 1);
    const streamer = new DiagnosticsStreamer({
      fetch: fetchFn, now: () => 1000, servedByConnect: async () => true,
      setTimeout: setTimeoutFn as unknown as typeof setTimeout, clearTimeout: clearTimeoutFn,
    });
    try {
      await streamer.start(); streamer.clearQueueForTests();
      streamer.enqueue(entry('one'));
      await streamer.flush();
      expect(streamer.getStatus()).toMatchObject({ active: false, disabledReason: expect.stringContaining(String(status)), queued: 1 });
      expect(clearTimeoutFn).toHaveBeenCalled();
      setTimeoutFn.mockClear();
      streamer.enqueue(entry('two'));
      await streamer.flush(); await streamer.flushAndWait(); await streamer.flush();
      streamer.stop(); await streamer.start();
      expect(streamer.flushBeacon()).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(streamer.getStatus().queued).toBe(2);
      for (let i = 0; i < 5001; i++) streamer.enqueue(entry('capped'));
      expect(streamer.getStatus().queued).toBe(5000);
      expect(setTimeoutFn).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(`[diagnostics] CONNECT has no client-log receiver (${status}): browser log streaming is off for this session.`);
    } finally { warn.mockRestore(); }
  });

  it.each([401, 403])('counts rejected batches on %s and keeps streaming', async status => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let now = 1000;
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response('', { status }))
      .mockResolvedValue(new Response('', { status: 200 }));
    const streamer = new DiagnosticsStreamer({ fetch: fetchFn, now: () => now,
      servedByConnect: async () => true, setTimeout: (() => 1) as unknown as typeof setTimeout });
    try {
      await streamer.start(); streamer.clearQueueForTests();
      streamer.enqueue(entry('one')); streamer.enqueue(entry('two'));
      await streamer.flush();
      expect(streamer.getStatus()).toEqual({ active: true, disabledReason: null, rejectedBatches: 1,
        droppedEntries: 2, lastRejectedStatus: status, queued: 0 });
      now += 1000; streamer.enqueue(entry('next')); await streamer.flush();
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(streamer.getStatus().queued).toBe(0);
      expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); error.mockRestore(); }
  });

  it.each([429, 500, 503])('backs off on %s without dropping entries', async status => {
    const delays: number[] = [];
    const streamer = new DiagnosticsStreamer({
      fetch: vi.fn().mockResolvedValue(new Response('', { status })), now: () => 1000,
      servedByConnect: async () => true,
      setTimeout: ((_: TimerHandler, delay?: number) => { delays.push(delay ?? 0); return 1; }) as unknown as typeof setTimeout,
    });
    await streamer.start(); streamer.clearQueueForTests(); streamer.enqueue(entry('retry'));
    await streamer.flush();
    expect(delays).toContain(2000);
    expect(streamer.getStatus()).toMatchObject({ active: true, queued: 1, rejectedBatches: 0 });
  });

  it('cuts batches by UTF-8 bytes with multibyte messages and long stacks', () => {
    const entries = Array.from({ length: 200 }, () => entry('ä'.repeat(2000), 'x'.repeat(20_000)));
    const batch = batchByUtf8(entries);
    expect(batch.length).toBeLessThan(200);
    expect(new TextEncoder().encode(JSON.stringify({ entries: batch })).byteLength).toBeLessThanOrEqual(200 * 1024);
    expect(batch[0].stack?.length).toBe(16_000);
  });

  it('halves a 413 batch and succeeds', async () => {
    let now = 1000;
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 413 }))
      .mockResolvedValueOnce(new Response('{"accepted":1}', { status: 200 }));
    const streamer = new DiagnosticsStreamer({
      fetch: fetchFn, now: () => now, servedByConnect: async () => true,
      setTimeout: (() => 1) as unknown as typeof setTimeout,
    });
    await streamer.start();
    streamer.clearQueueForTests();
    streamer.enqueue(entry('one')); streamer.enqueue(entry('two'));
    await streamer.flush();
    now += 1000;
    await streamer.flush();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchFn.mock.calls[1][1]?.body)).entries).toHaveLength(1);
    expect(streamer.getQueueForTests()).toHaveLength(1);
  });

  it('hard-truncates a single oversized entry instead of looping', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 413 }))
      .mockResolvedValueOnce(new Response('{"accepted":1}', { status: 200 }));
    const streamer = new DiagnosticsStreamer({
      fetch: fetchFn, now: (() => { let now = 0; return () => (now += 1000); })(), servedByConnect: async () => true,
      setTimeout: (() => 1) as unknown as typeof setTimeout,
    });
    await streamer.start(); streamer.clearQueueForTests();
    streamer.enqueue(entry('m'.repeat(8000), 's'.repeat(16000)));
    await streamer.flush();
    await streamer.flush();
    const sent = JSON.parse(String(fetchFn.mock.calls[1][1]?.body)).entries[0];
    expect(sent.msg).toHaveLength(2000);
    expect(sent.stack).toHaveLength(4000);
  });

  it('backs off network failures and never uses console', async () => {
    const delays: number[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const streamer = new DiagnosticsStreamer({
      fetch: vi.fn().mockRejectedValue(new TypeError('offline')), now: () => 1000,
      servedByConnect: async () => true,
      setTimeout: ((_: TimerHandler, delay?: number) => { delays.push(delay ?? 0); return 1; }) as unknown as typeof setTimeout,
    });
    await streamer.start(); streamer.clearQueueForTests(); streamer.enqueue(entry('offline'));
    await streamer.flush();
    expect(delays).toContain(2000);
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    error.mockRestore(); warn.mockRestore();
  });
});
