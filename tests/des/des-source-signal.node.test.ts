// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { requestSourceGeneration, scriptSources } from '../../src/behaviors/_shared/source-des-arrival';
import { sourceArrivalFixture } from './source-arrival-fixture';

afterEach(() => vi.restoreAllMocks());

const PATH = 'Plc/Generate';

/** A Source whose SourceGenerate slot is wired to a PLC output: one MU per rising edge. */
function signalFixture(options: { gate?: boolean; startTrue?: boolean; props?: Record<string, unknown> } = {}) {
  const store = new SignalStore();
  store.register('Generate', PATH, false, 'PLCOutputBool');
  store.buildIndex();
  if (options.startTrue) store.set('Generate', true);   // the level is already true when the run starts
  const f = sourceArrivalFixture({ signalStore: store, gate: options.gate,
    props: { AutomaticGeneration: false, Interval: 0, SourceGenerate: PATH, ...options.props } });
  return { ...f, store, level: (v: boolean) => store.set('Generate', v),
    /** The script-API entry point (`self.source(p).spawn()`): the runner hands the call to this function. */
    call: () => requestSourceGeneration(f.source.self) };
}

describe('Source DES: one MU per rising edge of SourceGenerate', () => {
  it('generates nothing without an edge, also not with a bound slot and an Interval', async () => {
    const f = signalFixture({ props: { Interval: 2, AutomaticGeneration: true } });
    await f.step(100);
    expect(f.arrivals).toEqual([]);
  });

  it('mints one MU at the sim time of each rising edge', async () => {
    const f = signalFixture();
    await f.step(10); f.level(true);
    await f.step(15); f.level(false);
    await f.step(20); f.level(true);
    await f.step(25); f.level(false);
    await f.step(30); f.level(true);
    await f.step(100);
    expect(f.arrivals).toEqual([10, 20, 30]);
    expect(f.downstream.totalProcessed).toBe(3);
  });

  it('a level that stays true generates nothing more', async () => {
    const f = signalFixture();
    await f.step(10); f.level(true); f.level(true);
    await f.step(200);
    expect(f.arrivals).toEqual([10]);
  });

  it('respects LimitNumber', async () => {
    const f = signalFixture({ props: { LimitNumber: true, MaxNumberMUs: 2 } });
    for (let t = 10; t <= 40; t += 10) { await f.step(t); f.level(true); await f.step(t + 5); f.level(false); }
    await f.step(100);
    expect(f.arrivals).toEqual([10, 20]);
  });

  it('loses no request under back-pressure: held units go out in order as the successor frees', async () => {
    const f = signalFixture({ gate: true });
    await f.step(1); f.downstream.setFailure(true);
    for (const t of [10, 20, 25]) { await f.step(t); f.level(true); await f.step(t + 1); f.level(false); }
    await f.step(40);
    expect(f.arrivals).toEqual([10]);            // the first unit exists and is held; two requests are open
    expect(f.downstream.totalProcessed).toBe(0);
    f.downstream.setFailure(false);
    await f.step(100);
    expect(f.arrivals).toHaveLength(3);
    expect(f.arrivals.slice(1).every(t => t >= 40)).toBe(true);
    expect(f.pending).toBeNull();
  });
});

describe('Source DES: a SourceGenerate level already true at start is one edge (parity with continuous)', () => {
  it('creates exactly one MU at the start sim time', async () => {
    const f = signalFixture({ startTrue: true });
    await f.step(100);
    expect(f.arrivals).toEqual([0]);
    expect(f.downstream.totalProcessed).toBe(1);
  });

  it('a level that stays true after the start creates nothing more', async () => {
    const f = signalFixture({ startTrue: true });
    await f.step(10); f.level(true);
    await f.step(200);
    expect(f.arrivals).toEqual([0]);
  });

  it('the next false->true edge is a new request', async () => {
    const f = signalFixture({ startTrue: true });
    await f.step(10); f.level(false);
    await f.step(20); f.level(true);
    await f.step(100);
    expect(f.arrivals).toEqual([0, 20]);
  });

  it('respects LimitNumber for the start request', async () => {
    const f = signalFixture({ startTrue: true, props: { LimitNumber: true, MaxNumberMUs: 1 } });
    await f.step(10); f.level(false); await f.step(20); f.level(true);
    await f.step(100);
    expect(f.arrivals).toEqual([0]);
  });

  it('a snapshot restore is not an edge: no extra MU', async () => {
    const f = signalFixture({ startTrue: true });
    await f.step(10);
    const snapshot = f.runner.fullSnapshot();
    const processed = f.downstream.totalProcessed;
    const before = f.arrivals.length;
    expect(before).toBe(1);                       // the start request created the one MU being snapshotted
    f.runner.restoreFull(snapshot);
    await f.step(100);
    expect(f.arrivals.length).toBe(before);
    expect(f.downstream.totalProcessed).toBe(processed);
  });
});

describe('Source DES: the script-API call shares the request path of the edge', () => {
  it('one call = one MU at the sim time of the call', async () => {
    const f = signalFixture();
    await f.step(7);
    expect(f.call()).not.toBeNull();
    await f.step(50);
    expect(f.arrivals).toEqual([7]);
    expect(f.downstream.totalProcessed).toBe(1);
  });

  it('calls and edges interleave on one counter and one queue, LimitNumber included', async () => {
    const f = signalFixture({ gate: true, props: { LimitNumber: true, MaxNumberMUs: 3 } });
    await f.step(1); f.downstream.setFailure(true);
    await f.step(10); f.level(true); await f.step(11); f.level(false);
    await f.step(20); expect(f.call()).toBeNull();     // held behind the first unit: queued, not lost
    await f.step(30); f.call();
    expect(f.arrivals).toEqual([10]);
    f.downstream.setFailure(false);
    await f.step(100);
    expect(f.arrivals).toHaveLength(3);                // the third request hit the limit
    expect(f.downstream.totalProcessed).toBe(3);
  });
});

describe('Source DES: the runner hands self.source(path).spawn() to the same request path', () => {
  it('a script call through the runner source ref mints one MU and counts like an edge', async () => {
    const f = signalFixture({ props: { LimitNumber: true, MaxNumberMUs: 2 } });
    const sources = scriptSources(f.runner.liveInstances, fn => fn, null);
    const ref = sources.find('', f.node)!;
    expect(ref).not.toBeNull();
    await f.step(5); expect(ref.request()).not.toBeNull();
    await f.step(8); f.level(true);
    await f.step(9); expect(ref.request()).toBeNull();     // the limit of 2 is reached
    await f.step(50);
    expect(f.arrivals).toEqual([5, 8]);
  });
});
