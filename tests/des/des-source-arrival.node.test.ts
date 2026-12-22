// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { sourceArrivalFixture } from './source-arrival-fixture';
import { assertContinuation } from '../helpers/des-continuation-harness';

afterEach(() => vi.restoreAllMocks());

describe('Source DES arrival clock (plan-2435, interval mode)', () => {
  it('generates the first MU at start and then exactly 30 per hour at 120 s', async () => {
    const f = sourceArrivalFixture({ props: { Interval: 120 } });
    await f.step(119.75); expect(f.arrivals).toEqual([0]);
    // A ready successor cannot pull an arrival ahead of its deadline.
    for (let i = 0; i < 20; i++) f.source.onDownstreamReady(f.downstream);
    expect(f.arrivals).toEqual([0]);
    await f.step(3599);
    expect(f.arrivals).toEqual(Array.from({ length: 30 }, (_, i) => i * 120));
    expect(f.downstream.totalProcessed).toBe(30);
  });

  it('holds one due MU during a long blockage and starts the next clock only on hand-over', async () => {
    const f = sourceArrivalFixture({ gate: true });
    await f.step(0); f.downstream.setFailure(true);   // the start MU passes, the gate then fails
    await f.step(3); expect(f.pending).not.toBeNull(); expect(f.generated).toBe(2);   // the arrival at 2 waits
    const pending = f.pending;
    await f.step(100);
    for (let i = 0; i < 20; i++) f.source.onDownstreamReady(f.downstream);
    expect(f.pending).toBe(pending); expect(f.arrivals).toEqual([0, 2]);
    // While a unit is held no arrival is scheduled; only ONE release-only retry is queued.
    expect(f.runner.fullSnapshot().eventQueue.filter(e => e.action === 'MF.Source.Generate')).toHaveLength(1);
    expect(f.source.self.prop.__sourceArrivalDue).toBeUndefined();
    f.downstream.setFailure(false);
    expect(f.pending).toBeNull(); expect(f.generated).toBe(2);
    for (let i = 0; i < 20; i++) f.source.onDownstreamReady(f.downstream);
    await f.step(101.75); expect(f.arrivals).toEqual([0, 2]);
    await f.step(102); expect(f.arrivals).toEqual([0, 2, 102]);
  });

  it('generates nothing with AutomaticGeneration=false and no Interval', async () => {
    const f = sourceArrivalFixture({ props: { Interval: 0 } });
    await f.step(100);
    f.source.onDownstreamReady(f.downstream);
    expect(f.generated).toBe(0); expect(f.pending).toBeNull();
  });

  it.each([true, false])('respects the lifetime quantity limit (AutomaticGeneration=%s)', async AutomaticGeneration => {
    const f = sourceArrivalFixture({ props: { AutomaticGeneration, Interval: 2, LimitNumber: true, MaxNumberMUs: 3 } });
    await f.step(100);
    expect(f.generated).toBe(3); expect(f.downstream.totalProcessed).toBe(3);
  });

  it('hands over the last allowed pending unit after a blockage', async () => {
    const f = sourceArrivalFixture({ gate: true, props: { LimitNumber: true, MaxNumberMUs: 2 } });
    await f.step(0); f.downstream.setFailure(true); await f.step(50);
    expect(f.generated).toBe(2); expect(f.pending).not.toBeNull();
    f.downstream.setFailure(false); await f.step(100);
    expect(f.pending).toBeNull(); expect(f.generated).toBe(2);
  });

  it('waits for the actual hand-over when an existing Processing attachment defers transfer', async () => {
    const f = sourceArrivalFixture();
    f.source.configureProcessingAttachment(5, 'SyntheticProcessing');
    await f.step(2);                                   // the start MU (t=0) passed before the attachment existed
    expect(f.arrivals).toEqual([0, 2]); expect(f.pending).not.toBeNull();
    await f.step(6.75);
    expect(f.downstream.totalProcessed).toBe(1); expect(f.arrivals).toEqual([0, 2]);
    await f.step(7);
    expect(f.downstream.totalProcessed).toBe(2); expect(f.pending).toBeNull();
    // The next arrival is due one interval after the hand-over at 7.
    expect(f.source.self.prop.__sourceArrivalDue).toBe(9);
    await f.step(9); expect(f.arrivals).toEqual([0, 2, 9]);
  });

  it('snapshots one absolute arrival deadline', async () => {
    const f = sourceArrivalFixture({ props: { Interval: 7 } });
    await f.step(1);
    const snapshot = f.runner.fullSnapshot();
    expect(snapshot.eventQueue.filter(e => e.action === 'MF.Source.Generate').map(e => e.time)).toEqual([7]);
    expect(f.source.toSnapshot().prop.__sourceArrivalDue).toBe(7);
  });

  it.each([0.1, 0.05])('bounds a stored mean of %s to at least 0.1 s', async Interval => {
    const f = sourceArrivalFixture({ props: { Interval } });
    await f.step(0.25);
    expect(f.arrivals).toEqual([0, 0.1, 0.2]);
    expect(f.source.self.prop.Interval).toBe(Interval); // opening/running never rewrites authored data
  });

  it('uses the fixed-seed exponential mean and the source purpose stream', async () => {
    const f = sourceArrivalFixture({ props: { Interval: 2, ArrivalDistribution: 'Exponential', LimitNumber: true, MaxNumberMUs: 5000 }, rngVersion: 2 });
    await f.step(20_000);
    expect(f.arrivals).toHaveLength(5000);
    // Fixed sample size, fixed seed: 5% is >3 standard errors for the sample mean.
    expect(f.arrivals.at(-1)! / (f.arrivals.length - 1)).toBeGreaterThan(1.9);
    expect(f.arrivals.at(-1)! / (f.arrivals.length - 1)).toBeLessThan(2.1);
    expect(JSON.stringify(f.manager.snapshot().rngStreams)).toContain('source:arrival');
  });

  it.each([1, 2] as const)('same seed produces the same byte-identical dispatch sequence (RNG v%s)', async rngVersion => {
    const options = { props: { ArrivalDistribution: 'Exponential' }, seed: 1234, rngVersion };
    const a = sourceArrivalFixture(options); await a.step(200);
    const arrivals = [...a.arrivals], trace = JSON.stringify(a.trace()); a.runner.dispose();
    const b = sourceArrivalFixture(options); await b.step(200);
    expect(b.arrivals).toEqual(arrivals); expect(JSON.stringify(b.trace())).toBe(trace);
    b.runner.dispose();
    const c = sourceArrivalFixture({ ...options, seed: 4321 }); await c.step(200);
    expect(c.arrivals).not.toEqual(arrivals);
  });

  for (const rngVersion of [1, 2] as const) for (const mode of ['A', 'B', 'B-immediate'] as const) {
    it(`${mode}: restores an exponential arrival mid-wait, RNG v${rngVersion}`, async () => {
      await assertContinuation({ buildWorld: () => sourceArrivalFixture({ props: { ArrivalDistribution: 'Exponential' }, rngVersion }),
        mode, T: 7.25, TPrime: 40, T2: 80 });
    });
    it(`${mode}: restores a pending arrival under back-pressure, RNG v${rngVersion}`, async () => {
      const buildWorld = () => {
        const f = sourceArrivalFixture({ gate: true, props: { ArrivalDistribution: 'Exponential' }, rngVersion });
        f.downstream.setFailure(true);
        return { ...f, async step(toT: number) {
          if (f.manager.currentTime < 50 && toT >= 50) {
            await f.step(50); f.downstream.setFailure(false);
          }
          await f.step(toT);
        } };
      };
      await assertContinuation({ buildWorld, mode, T: 20, TPrime: 60, T2: 100 });
    });
  }

  it.each(['A', 'B', 'B-immediate'] as const)('%s: restores a deferred outgoing transfer before starting the next arrival clock', async mode => {
    const buildWorld = () => {
      const f = sourceArrivalFixture();
      f.source.configureProcessingAttachment(5, 'SyntheticProcessing');
      return f;
    };
    await assertContinuation({ buildWorld, mode, T: 4, TPrime: 20, T2: 40 });
  });

  it('keeps the pre-arrival-mode OnDemand cadence, immediate first MU and event trace', async () => {
    const f = sourceArrivalFixture({ props: { AutomaticGeneration: true, Interval: 2 } });
    await f.step(10);
    expect(f.arrivals).toEqual([0, 2, 4, 6, 8, 10]);
    expect(f.trace().map(e => [e.time, e.action])).toEqual([2, 4, 6, 8, 10].map(t => [t, 'MF.Source.Generate']));
    const trace = JSON.stringify(f.trace()); f.runner.dispose();
    const legacy = sourceArrivalFixture({ props: { AutomaticGeneration: undefined, Interval: 2 } });
    await legacy.step(10);
    expect(legacy.arrivals).toEqual([0, 2, 4, 6, 8, 10]);
    expect(JSON.stringify(legacy.trace())).toBe(trace);
  });

  // Re-recorded on the DES base 33dcaad00 (no arrival mode, probe run 970-probe: same arrivals and trace;
  // the gate Station passes parts since the base's Station fixes). First recorded with Source.ts 222a7e8a1:
  // OnDemand (the default) must keep exactly this dispatch sequence (F6).
  it.each([
    [{ AutomaticGeneration: true, Interval: 2 }, [0, 2, 4, 6, 8, 10, 12], [2, 4, 6, 8, 10, 12]],
    [{ Interval: 0 }, [0, 3, 6, 9, 12], [3, 6, 9, 12]],
  ] as const)('OnDemand %j matches the recorded pre-change trace', async (props, arrivals, times) => {
    const f = sourceArrivalFixture({ props: { AutomaticGeneration: true, ...props }, gate: true });
    await f.step(12);
    expect(f.arrivals).toEqual(arrivals);
    expect(f.trace()).toEqual(times.map(time => ({ time, action: 'MF.Source.Generate', componentId: '#Source@Source', muId: -1 })));
  });

  it('adds no arrival-clock state to an OnDemand source snapshot', async () => {
    const f = sourceArrivalFixture({ props: { AutomaticGeneration: true, Interval: 2 } });
    await f.step(5);
    const prop = f.source.toSnapshot().prop as Record<string, unknown>;
    expect(Object.keys(prop).filter(k => k.startsWith('__sourceArrival'))).toEqual([]);
  });

  it('keeps immediate OnDemand pull between heartbeat events', async () => {
    const f = sourceArrivalFixture({ props: { AutomaticGeneration: true, Interval: 100 } });
    await f.step(1); f.source.onDownstreamReady(f.downstream);
    expect(f.arrivals).toEqual([0, 1]);
    expect(f.manager.snapshot().events.filter(e => e.action === 'MF.Source.Generate').map(e => e.time)).toEqual([100]);
  });
});
