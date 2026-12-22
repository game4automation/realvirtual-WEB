// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * signal-trace-ai.test.ts — plan-2467: an AI traces chosen signals over MCP and
 * reads the entries back (`signal.trace.result`): only the listed signals,
 * `*` patterns (at most 20 matches), old/new value and the writer's source, a
 * bounded ring with a dropped counter, the rv-debug mirror, auto-stop on time
 * (fake timers) and on a model change, and zero cost while nothing traces.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { CommandRegistry, type ExecuteResult } from '../src/core/hmi/rv-command-registry';
import { createSignalTraceCommandDescriptors } from '../src/core/hmi/signal-trace-commands';
import {
  SignalTraceBook, TRACE_LOG_MAX, TRACE_MAX_PATTERN_MATCHES, traceSourceOf, type TraceEntry, type TraceResult,
} from '../src/core/engine/rv-signal-trace';
import { clearLogBuffer, queryLogs } from '../src/core/engine/rv-debug';
import { signalTracePillLabel } from '../src/core/hmi/SignalTracePill';

class Events {
  private readonly map = new Map<string, Set<() => void>>();
  on(event: string, cb: () => void): () => void {
    const set = this.map.get(event) ?? new Set();
    set.add(cb); this.map.set(event, set);
    return () => { set.delete(cb); };
  }
  emit(event: string): void { for (const cb of [...(this.map.get(event) ?? [])]) cb(); }
}

function setup() {
  const store = new SignalStore();
  store.register('Step', 'Signals/Step', 0, 'PLCOutputInt');
  store.register('Valve', 'Signals/Valve', false, 'PLCOutputBool');
  store.register('Pos', 'Signals/Pos', 0, 'PLCInputFloat');
  for (let i = 0; i < 25; i++) store.register(`Conv${String(i).padStart(2, '0')}_Run`, `Signals/Conv${i}`, false, 'PLCOutputBool');
  const events = new Events();
  const viewer = { signalStore: store, simTime: 0, modes: { activeMode: 'hmi' }, on: (e: string, cb: () => void) => events.on(e, cb) };
  const registry = new CommandRegistry();
  for (const d of createSignalTraceCommandDescriptors()) registry.register(d);
  const exec = <T>(id: string, args: Record<string, unknown> = {}) => registry.execute<T>(id, args, { origin: 'mcp', viewer: viewer as never });
  const run = async <T = Record<string, unknown>>(id: string, args: Record<string, unknown> = {}) => {
    const r: ExecuteResult<T> = await exec<T>(id, args);
    if (!r.ok) throw new Error(r.reason);
    return r.value;
  };
  return { store, events, viewer, registry, exec, run };
}

afterEach(() => { vi.useRealTimers(); });

describe('plan-2467 signal.trace for AI debugging', () => {
  it('records only the listed signals, with old value, new value and simulation time', async () => {
    const { store, viewer, run } = setup();
    await run('signal.trace.start', { signals: ['Step'], maxSec: 60 });
    viewer.simTime = 1.5; store.set('Step', 10);
    store.set('Valve', true); store.set('Pos', 3);
    viewer.simTime = 2; store.set('Step', 20);
    const r = await run<TraceResult>('signal.trace.result');
    expect(r.entries.map((e) => [e.signal, e.old, e.value, e.sim])).toEqual([['Step', 0, 10, 1.5], ['Step', 10, 20, 2]]);
    expect(r.trace).toMatchObject({ state: 'recording', signals: ['Step'], entries: 2, dropped: 0 });
    expect(r.nextSince).toBe(r.entries[1].seq);
    // `since` returns only newer entries; `signal` filters; `limit` keeps the newest.
    store.set('Step', 30);
    const newer = await run<TraceResult>('signal.trace.result', { since: r.nextSince });
    expect(newer.entries.map((e) => e.value)).toEqual([30]);
    expect((await run<TraceResult>('signal.trace.result', { limit: 1 })).entries.map((e) => e.value)).toEqual([30]);
    expect((await run<TraceResult>('signal.trace.result', { signal: 'Valve' })).entries).toEqual([]);
  });

  it('expands * patterns and refuses a pattern with more than 20 matches', async () => {
    const { exec, run } = setup();
    const ok = await run<{ signals: string[]; missing?: string[] }>('signal.trace.start', { signals: ['Conv0*_Run', 'Nope*', 'Step'], maxSec: 60 });
    expect(ok.signals).toEqual([...Array.from({ length: 10 }, (_, i) => `Conv0${i}_Run`), 'Step']);
    expect(ok.missing).toEqual(['Nope*']);
    expect(TRACE_MAX_PATTERN_MATCHES).toBe(20);
    const tooMany = await exec('signal.trace.start', { signals: ['Conv*'], maxSec: 60 });
    expect(tooMany.ok).toBe(false);
    expect(!tooMany.ok && tooMany.reason).toMatch(/matches 25 signals; at most 20/);
  });

  it('attributes the source from the writer identity', async () => {
    const { store, run } = setup();
    await run('signal.trace.start', { signals: ['Step', 'Valve', 'Pos'], maxSec: 60 });
    store.createWriter('plc:s7', 'interface').set('Step', 1);
    store.createWriter('drive:conveyor', 'component').set('Pos', 2);
    store.forceSignal('Valve', true);
    store.createWriter('mcp:agent', 'mcp').setMany({ Step: 2, Pos: 3 });
    store.set('Step', 3); // raw legacy write: no identity
    const r = await run<TraceResult>('signal.trace.result');
    expect(r.entries.map((e) => [e.signal, e.source, e.writer])).toEqual([
      ['Step', 'plc-connect', 'plc:s7'],
      ['Pos', 'simulation', 'drive:conveyor'],
      ['Valve', 'forced', 'hmi:force'],
      ['Step', 'mcp', 'mcp:agent'],
      ['Pos', 'mcp', 'mcp:agent'],
      ['Step', 'unknown', undefined],
    ]);
    expect(traceSourceOf({ writerId: 'hmi:panel', writerKind: 'hmi' })).toBe('ui');
    expect(traceSourceOf({ writerId: 'script:x', writerKind: 'plugin' })).toBe('script');
  });

  it('keeps at most 2000 entries per recording and counts the dropped ones', () => {
    const { store, viewer } = setup();
    const book = new SignalTraceBook(viewer);
    const t = book.start(['Pos'], 600);
    for (let i = 1; i <= TRACE_LOG_MAX + 5; i++) store.set('Pos', i);
    const r = book.result({ id: t.id, limit: TRACE_LOG_MAX })!;
    expect(TRACE_LOG_MAX).toBe(2000);
    expect(r.trace).toMatchObject({ entries: 2000, dropped: 5, events: 2005 });
    expect(r.entries[0].value).toBe(6);
    expect(r.entries.at(-1)!.value).toBe(2005);
    book.dispose();
  });

  it('mirrors traced changes into the rv-debug log at level trace / category signal — and only those', () => {
    const { store, viewer } = setup();
    clearLogBuffer();
    const book = new SignalTraceBook(viewer);
    book.start(['Step'], 60);
    store.set('Step', 5);
    store.set('Pos', 7); // not traced
    const lines = queryLogs({ category: 'signal', level: 'trace' }).filter((e) => e.message.startsWith('trace '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'trace', message: 'trace "Step" 0 -> 5 (unknown)' });
    expect((lines[0].data as TraceEntry).value).toBe(5);
    book.dispose();
  });

  it('stops on its own after maxSec (fake timers), on signal.trace.stop and on a model change', async () => {
    vi.useFakeTimers();
    const { store, events, run } = setup();
    const a = await run<{ id: string; remainingSec: number }>('signal.trace.start', { signals: ['Step'], maxSec: 2 });
    expect(a.remainingSec).toBe(2);
    vi.advanceTimersByTime(2000);
    store.set('Step', 1);
    expect((await run<TraceResult>('signal.trace.result', { id: a.id })).trace).toMatchObject({ state: 'stopped', truncated: 'max-sec', entries: 0 });

    await run('signal.trace.start', { signals: ['Step'], maxSec: 60 });
    await run('signal.trace.start', { signals: ['Valve'], maxSec: 60 });
    const stopped = await run<{ stopped: { state: string }[] }>('signal.trace.stop');
    expect(stopped.stopped.map((s) => s.state)).toEqual(['stopped', 'stopped']);

    await run('signal.trace.start', { signals: ['Step'], maxSec: 60 });
    events.emit('model-cleared');
    expect((await run<{ traces: unknown[] }>('signal.trace.list')).traces).toEqual([]);
    store.set('Step', 9);
    expect(store.changeWriter()).toBeNull();
  });

  it('costs nothing without a trace: no entries, no attribution, no log lines', async () => {
    const { store, viewer, exec } = setup();
    clearLogBuffer();
    const writer = store.createWriter('plc:s7', 'interface');
    let seen: unknown = 'not-called';
    store.subscribe('Step', () => { seen = store.changeWriter(); });
    writer.set('Step', 4);
    expect(seen).toBeNull();                                   // attribution off: the store records no writer
    expect(queryLogs({ category: 'signal', level: 'trace' }).filter((e) => e.message.startsWith('trace '))).toEqual([]);
    const none = await exec('signal.trace.result');
    expect(none.ok).toBe(false);
    // With a trace the same listener sees the writer, and after the stop it is off again.
    const book = new SignalTraceBook(viewer);
    const t = book.start(['Step'], 60);
    writer.set('Step', 5);
    expect(seen).toMatchObject({ writerId: 'plc:s7' });
    book.stop(t.id);
    writer.set('Step', 6);
    expect(seen).toBeNull();
    book.dispose();
  });

  it('the indicator label counts signals and the longest remaining time', () => {
    expect(signalTracePillLabel([
      { id: 'a', state: 'recording', signals: ['A', 'B'], maxSec: 60, events: 0, durationSec: 1, remainingSec: 42, entries: 0, dropped: 0 },
      { id: 'b', state: 'recording', signals: ['B'], maxSec: 10, events: 0, durationSec: 1, remainingSec: 9, entries: 0, dropped: 0 },
    ])).toBe('Signal trace · 2 signals · 42 s');
  });
});
