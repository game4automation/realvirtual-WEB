// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * signal-trace-commands.test.ts — plan-2337 Phase 5: `signal.trace.*` records
 * value changes in the tab and compares two recordings by their value sequences.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { CommandRegistry, type ExecuteResult } from '../src/core/hmi/rv-command-registry';
import { createSignalTraceCommandDescriptors } from '../src/core/hmi/signal-trace-commands';
import { SignalTraceBook, TRACE_MAX_EVENTS, TRACE_MAX_RECORDINGS, TRACE_MAX_SEC, TRACE_MAX_SIGNALS } from '../src/core/engine/rv-signal-trace';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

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
  const events = new Events();
  const viewer = { signalStore: store, simTime: 0, modes: { activeMode: 'hmi' }, on: (e: string, cb: () => void) => events.on(e, cb) };
  const registry = new CommandRegistry();
  for (const d of createSignalTraceCommandDescriptors()) registry.register(d);
  const run = async <T = Record<string, unknown>>(id: string, args: Record<string, unknown> = {}) => {
    const r: ExecuteResult<T> = await registry.execute<T>(id, args, { origin: 'mcp', viewer: viewer as never });
    if (!r.ok) throw new Error(r.reason);
    return r.value;
  };
  return { store, events, viewer, registry, run };
}

/** One "run" of a little sequence: step 0 → 10 → 20 with the valve on in step 10. */
function drive(store: SignalStore, viewer: { simTime: number }, offsetSec: number, valveInStep20 = false) {
  viewer.simTime = offsetSec + 1; store.set('Step', 10); store.set('Valve', true);
  viewer.simTime = offsetSec + 2; store.set('Step', 20); store.set('Valve', valveInStep20);
  viewer.simTime = offsetSec + 3; store.set('Step', 0);
}

afterEach(() => { vi.useRealTimers(); });

describe('plan-2337 signal.trace', () => {
  it('roundtrips a text recording through JSON and replays exact levels', () => {
    const { store, viewer } = setup();
    store.register('Text', 'Signals/Text', '', 'PLCOutputText');
    const book = new SignalTraceBook(viewer);
    const first = book.start(['Text'], 30).id;
    const levels = ['0042', 'P-0042 "quoted"\\path\n\u{1f600}', ''];
    for (const value of levels) { viewer.simTime++; store.set('Text', value); }
    book.stop(first);
    const samples = JSON.parse(JSON.stringify(book.samples(first, 'Text'))) as Array<{ value: string }>;
    expect(samples.map(sample => sample.value)).toEqual(['', ...levels]);
    const second = book.start(['Text'], 30).id;
    const replay = store.createWriter('test:text-replay', 'replay');
    for (const sample of samples) { viewer.simTime++; replay.set('Text', sample.value); }
    book.stop(second);
    expect(book.samples(second, 'Text')?.map(sample => sample.value)).toEqual(['', ...levels]);
    expect(book.compare(first, second)?.differences).toEqual([]);
    book.dispose();
  });
  it('start returns an id, stop ends the recording', async () => {
    const { store, run } = setup();
    const started = await run<{ id: string; state: string; signals: string[] }>('signal.trace.start', { signals: ['Step', 'Valve', 'Missing'], maxSec: 30 });
    expect(started.id).toMatch(/^trace-/);
    expect(started.state).toBe('recording');
    expect(started).toMatchObject({ signals: ['Step', 'Valve'], missing: ['Missing'] });
    store.set('Step', 10);
    const stopped = await run<{ state: string; events: number }>('signal.trace.stop', { id: started.id });
    expect(stopped).toMatchObject({ state: 'stopped', events: 1 });
    store.set('Step', 20);
    expect((await run<{ traces: { events: number }[] }>('signal.trace.list')).traces[0].events).toBe(1);
  });

  it('enforces its limits: signals, maxSec, events (truncated)', async () => {
    const { store, registry, viewer } = setup();
    const many = Array.from({ length: TRACE_MAX_SIGNALS + 1 }, (_, i) => `S${i}`);
    const r1 = await registry.execute('signal.trace.start', { signals: many, maxSec: 10 }, { origin: 'mcp', viewer: viewer as never });
    expect(r1.ok).toBe(false);
    const r2 = await registry.execute('signal.trace.start', { signals: ['Step'], maxSec: 601 }, { origin: 'mcp', viewer: viewer as never });
    expect(r2.ok).toBe(false);

    vi.useFakeTimers();
    const book = new SignalTraceBook(viewer);
    const t = book.start(['Step'], 2);
    vi.advanceTimersByTime(2000);
    expect(book.list().find((x) => x.id === t.id)).toMatchObject({ state: 'stopped', truncated: 'max-sec' });

    const e = book.start(['Pos'], 600);
    for (let i = 1; i <= TRACE_MAX_EVENTS + 10; i++) store.set('Pos', i);
    expect(book.list().find((x) => x.id === e.id)).toMatchObject({ state: 'stopped', truncated: 'max-events', events: TRACE_MAX_EVENTS });
  });

  it('keeps at most four recordings — the oldest goes', () => {
    const { viewer } = setup();
    const book = new SignalTraceBook(viewer);
    const ids = Array.from({ length: TRACE_MAX_RECORDINGS + 1 }, () => book.start(['Step'], 10).id);
    expect(book.list().map((t) => t.id)).toEqual(ids.slice(1));
    book.dispose();
  });

  it('identical runs show no difference; a time-shifted run only timing info', async () => {
    const { store, viewer, run } = setup();
    const a = (await run<{ id: string }>('signal.trace.start', { signals: ['Step', 'Valve'], maxSec: 60 })).id;
    drive(store, viewer, 0);
    await run('signal.trace.stop', { id: a });
    const b = (await run<{ id: string }>('signal.trace.start', { signals: ['Step', 'Valve'], maxSec: 60 })).id;
    drive(store, viewer, 0);
    await run('signal.trace.stop', { id: b });
    const same = await run<{ differences: unknown[]; equal: string[]; timing: unknown[] }>('signal.trace.compare', { a, b });
    expect(same.differences).toEqual([]);
    expect(same.equal.sort()).toEqual(['Step', 'Valve']);

    viewer.simTime = 100;
    const c = (await run<{ id: string }>('signal.trace.start', { signals: ['Step', 'Valve'], maxSec: 60 })).id;
    // Same sequence, slower: each step one second later than in run a.
    viewer.simTime = 102; store.set('Step', 10); store.set('Valve', true);
    viewer.simTime = 104; store.set('Step', 20); store.set('Valve', false);
    viewer.simTime = 106; store.set('Step', 0);
    await run('signal.trace.stop', { id: c });
    const shifted = await run<{ differences: unknown[]; timing: { signal: string; maxShiftSec: number }[] }>('signal.trace.compare', { a, b: c });
    expect(shifted.differences).toEqual([]);
    expect(shifted.timing.find((t) => t.signal === 'Step')?.maxShiftSec).toBeGreaterThan(0);
  });

  it('a real difference reports the first differing index per signal', async () => {
    const { store, viewer, run } = setup();
    const a = (await run<{ id: string }>('signal.trace.start', { signals: ['Step', 'Valve'], maxSec: 60 })).id;
    drive(store, viewer, 0, false);
    await run('signal.trace.stop', { id: a });
    store.set('Valve', false);
    const b = (await run<{ id: string }>('signal.trace.start', { signals: ['Step', 'Valve'], maxSec: 60 })).id;
    drive(store, viewer, 0, true);
    await run('signal.trace.stop', { id: b });
    const r = await run<{ differences: { signal: string; index: number; a: { value: unknown } | null; b: { value: unknown } | null }[]; equal: string[] }>('signal.trace.compare', { a, b });
    expect(r.equal).toEqual(['Step']);
    // Run a: false(start), true; run b: false(start), true, ... — b keeps the valve on, so a has no 2nd change.
    expect(r.differences).toEqual([expect.objectContaining({ signal: 'Valve', index: 2, a: expect.objectContaining({ value: false }), b: null })]);
  });

  it('two constant but different values differ at the start value', async () => {
    const { store, run } = setup();
    store.set('Pos', 1.0);
    const a = (await run<{ id: string }>('signal.trace.start', { signals: ['Pos'], maxSec: 60 })).id;
    await run('signal.trace.stop', { id: a });
    store.set('Pos', 2.0);
    const b = (await run<{ id: string }>('signal.trace.start', { signals: ['Pos'], maxSec: 60 })).id;
    await run('signal.trace.stop', { id: b });
    const r = await run<{ differences: { index: number }[] }>('signal.trace.compare', { a, b });
    expect(r.differences).toEqual([expect.objectContaining({ signal: 'Pos', index: 0 })]);
    // Within the float tolerance there is none.
    store.set('Pos', 2.0004);
    const c = (await run<{ id: string }>('signal.trace.start', { signals: ['Pos'], maxSec: 60 })).id;
    await run('signal.trace.stop', { id: c });
    expect((await run<{ differences: unknown[] }>('signal.trace.compare', { a: b, b: c })).differences).toEqual([]);
  });

  it('pins the plan limits as literals: 64 signals, 600 s, 200 000 events, 4 recordings — each limit allowed, each excess refused or truncated', async () => {
    const { store, registry, viewer } = setup();
    expect([TRACE_MAX_SIGNALS, TRACE_MAX_SEC, TRACE_MAX_EVENTS, TRACE_MAX_RECORDINGS]).toEqual([64, 600, 200_000, 4]);
    const names = Array.from({ length: 65 }, (_, i) => `S${i}`);
    for (const n of names) store.register(n, `Signals/${n}`, 0, 'PLCOutputInt');
    const start = (args: Record<string, unknown>) => registry.execute<{ id: string; signals: string[] }>('signal.trace.start', args, { origin: 'mcp', viewer: viewer as never });
    const at64 = await start({ signals: names.slice(0, 64), maxSec: 600 });
    expect(at64.ok && at64.value.signals).toHaveLength(64);
    expect((await start({ signals: names, maxSec: 10 })).ok).toBe(false);          // 65 signals
    expect((await start({ signals: ['Step'], maxSec: 600.001 })).ok).toBe(false);  // above 600 s

    const book = new SignalTraceBook(viewer);
    const e = book.start(['Pos'], 600);
    for (let i = 1; i <= 199_999; i++) store.set('Pos', i);
    expect(book.list().find((x) => x.id === e.id)).toMatchObject({ state: 'recording', events: 199_999 });
    expect(book.list().find((x) => x.id === e.id)?.truncated).toBeUndefined();
    store.set('Pos', 200_000);
    expect(book.list().find((x) => x.id === e.id)).toMatchObject({ state: 'stopped', truncated: 'max-events', events: 200_000 });
    book.dispose();

    const four = new SignalTraceBook(viewer);
    const ids = [1, 2, 3, 4].map(() => four.start(['Step'], 10).id);
    expect(four.list().map((t) => t.id)).toEqual(ids);                             // four fit
    const fifth = four.start(['Step'], 10).id;
    expect(four.list().map((t) => t.id)).toEqual([...ids.slice(1), fifth]);       // the fifth drops the oldest
    four.dispose();
  });

  it('an unchanged repeat (SignalStore.redispatch) is neither recorded nor counted', async () => {
    const { store, run } = setup();
    const a = (await run<{ id: string }>('signal.trace.start', { signals: ['Step'], maxSec: 60 })).id;
    store.set('Step', 10);
    await run('signal.trace.stop', { id: a });
    store.set('Step', 0);
    const b = (await run<{ id: string }>('signal.trace.start', { signals: ['Step'], maxSec: 60 })).id;
    store.redispatch('Step');                 // start value repeated
    store.set('Step', 10);
    store.redispatch('Step');                 // 10 repeated (e.g. the re-apply after a reset)
    store.redispatch('Step');
    const stopped = await run<{ events: number }>('signal.trace.stop', { id: b });
    expect(stopped.events).toBe(1);
    const r = await run<{ differences: unknown[]; equal: string[] }>('signal.trace.compare', { a, b });
    expect(r.differences).toEqual([]);
    expect(r.equal).toEqual(['Step']);
  });

  it('differences at two signals: first index per signal with both values, simulation and wall time, under an explicit tol', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-12T08:00:00Z'));
    const { store, viewer, run } = setup();
    const record = async (step2: number, pos1: number) => {
      store.set('Step', 0); store.set('Pos', 0);
      viewer.simTime = 0;
      const id = (await run<{ id: string }>('signal.trace.start', { signals: ['Step', 'Pos'], maxSec: 60 })).id;
      vi.advanceTimersByTime(1000); viewer.simTime = 1; store.set('Step', 10); store.set('Pos', pos1);
      vi.advanceTimersByTime(1000); viewer.simTime = 2; store.set('Step', step2); store.set('Pos', 2);
      await run('signal.trace.stop', { id });
      return id;
    };
    const a = await record(20, 1.0);
    const b = await record(30, 1.05);
    type Diff = { signal: string; index: number; a: { value: unknown; sim: number; wall: number } | null; b: { value: unknown; sim: number; wall: number } | null };
    const r = await run<{ tolerance: number; differences: Diff[]; equal: string[] }>('signal.trace.compare', { a, b, tol: 0.01 });
    expect(r.tolerance).toBe(0.01);
    expect(r.equal).toEqual([]);
    const bySignal = Object.fromEntries(r.differences.map((d) => [d.signal, d]));
    expect(bySignal.Step).toEqual({ signal: 'Step', index: 2, a: { value: 20, sim: 2, wall: 2000 }, b: { value: 30, sim: 2, wall: 2000 } });
    expect(bySignal.Pos).toEqual({ signal: 'Pos', index: 1, a: { value: 1, sim: 1, wall: 1000 }, b: { value: 1.05, sim: 1, wall: 1000 } });
    // A tolerance wider than the Pos deviation leaves only Step.
    const wide = await run<{ differences: Diff[]; equal: string[] }>('signal.trace.compare', { a, b, tol: 0.1 });
    expect(wide.equal).toEqual(['Pos']);
    expect(wide.differences.map((d) => d.signal)).toEqual(['Step']);
  });

  it('a model change discards every recording', async () => {
    const { events, run } = setup();
    await run('signal.trace.start', { signals: ['Step'], maxSec: 60 });
    events.emit('model-loaded');
    expect((await run<{ traces: unknown[] }>('signal.trace.list')).traces).toEqual([]);
  });

  it('runtime commands: no history step, no macro; start/stop edit, list/compare read', () => {
    const ds = createSignalTraceCommandDescriptors();
    for (const d of ds) {
      expect(d.undoLabel).toBeUndefined();
      expect(d.macro).toBeUndefined();
    }
    const cls = Object.fromEntries(ds.map((d) => [d.id, commandClassOf(d)]));
    expect(cls).toEqual({
      'signal.trace.start': 'edit', 'signal.trace.stop': 'edit',
      'signal.trace.list': 'read', 'signal.trace.compare': 'read', 'signal.trace.result': 'read',
    });
  });
});
