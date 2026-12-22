// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { createBindContext } from '../../src/core/behavior-runtime';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { createSelf, type MaterialFlowSelf } from '../../src/core/material-flow/material-flow-self';
import { RVMovingUnit } from '../../src/core/engine/rv-mu';
import { registerAction } from '../../src/plugins/des/rv-des-named-actions';
import { cycleRunnerFixture } from './cycle-runner-fixture';

// A real geometry consumer keeps DESRunner's normal event-time settle wired.
const probe: MaterialFlowDefinition<MaterialFlowSelf> = {
  type: 'TimeAdvanceOrder533', kind: 'source', schema: {}, continuous: {},
  des: { samplesLiveGeometry: true },
};
const action = registerAction('Test.TimeAdvanceOrder533', ctx => {
  (ctx.data as () => void)();
}, 'non-persistent');

function world() {
  const w = cycleRunnerFixture({ core: false });
  const node = new Object3D(); node.name = 'Probe'; w.scene.add(node);
  const { ctx } = createBindContext(node, w.host, {});
  const self = createSelf(ctx, probe, { mode: 'des' });
  w.runner.addInstance(probe, self, node);
  w.runner.start([probe], { root: w.scene, host: w.host });

  const visualNode = new Object3D(); visualNode.name = 'MU'; w.scene.add(visualNode);
  const visual = new RVMovingUnit(visualNode, 'Test533', new Vector3(0.1, 0.1, 0.1));
  w.runner.getTweenRegistry().addPosition(visual, new Vector3(), new Vector3(20, 0, 0), 0, 20);
  const sample = (time: number) => ({ time, clock: w.manager.currentTime, x: visualNode.position.x });
  const schedule = (time: number, fn: () => void) => w.manager.scheduleEventByIndex(time, action, -1, -1, 0, fn);

  // Establish t0 = 2 through a real event-time settle, without a render pass.
  schedule(2, () => {});
  w.manager.processStep();
  return { ...w, visual, sample, schedule };
}

type World = ReturnType<typeof world>;
const paths: Array<[string, (w: World) => void]> = [
  ['manager.processAnimated', w => { w.manager.processAnimated(8); }],
  ['manager.processEvents', w => { w.manager.processEvents(100); }],
  ['manager.processStep', w => { w.manager.processStep(); w.manager.processStep(); }],
  ['manager.processUpTo', w => { w.manager.processUpTo(10, 100); }],
  ['manager.runBatch (FastForward / experiment batches)', w => { w.manager.runBatch(100); }],
  ['manager.runBatch with target (run-until)', w => {
    w.manager.setProcessingTarget(10); w.manager.runBatch(100);
  }],
  ['runner animated tick', w => { w.runner.setSubMode('animated'); w.runner.tick(10); }],
  ['runner hybrid tick', w => { w.runner.setSubMode('hybrid'); w.runner.tick(10); }],
  ['runner step', w => { w.runner.step(); w.runner.step(); }],
];

describe('LOP #533: time-advance order', () => {
  it.each(paths)('%s: settle, listener and dispatch see t1 clock and MU pose', (_name, advance) => {
    const w = world();
    const order: string[] = [];
    const listeners: ReturnType<World['sample']>[] = [];
    const settles: Array<ReturnType<World['sample']> & { pending: number }> = [];
    const dispatched: ReturnType<World['sample']>[] = [];
    const settle = w.manager.onTimeAdvance!;
    w.manager.onTimeAdvance = time => {
      settle(time);
      settles.push({ ...w.sample(time), pending: w.manager.pendingEventCount });
      order.push('settle');
    };
    w.runner.addTimeAdvanceListener(time => {
      listeners.push(w.sample(time)); order.push('listener');
    });
    for (let i = 0; i < 2; i++) w.schedule(10, () => {
      dispatched.push(w.sample(10)); order.push('dispatch');
    });
    advance(w);

    // LOP #533: sampled at the new time: listeners see clock and pose after settle.
    expect(listeners).toEqual([{ time: 10, clock: 10, x: 10 }]);
    // LOP #533: sampled at the new time: clock assignment precedes settle; both events stay queued.
    expect(settles).toEqual([{ time: 10, clock: 10, x: 10, pending: 2 }]);
    // LOP #533: today / documented: handlers already see the correct time and pose; reorder must preserve this.
    expect(dispatched).toEqual([{ time: 10, clock: 10, x: 10 }, { time: 10, clock: 10, x: 10 }]);
    // LOP #533: the new clock and settle precede listeners, then dequeue and dispatch.
    expect(order).toEqual(['settle', 'listener', 'dispatch', 'dispatch']);
  });

  it.each(paths.flatMap(([name, advance]) => [2, 6].map(insertedTime =>
    [`${name} (T'=${insertedTime})`, advance, insertedTime] as const,
  )))('%s: listener rejects an event in [t0,t1) without changing the queue or clock', (_name, advance, insertedTime) => {
    const w = world();
    const listenerTimes: number[] = [];
    const dispatched: ReturnType<World['sample']>[] = [];
    w.runner.addTimeAdvanceListener(time => {
      listenerTimes.push(time);
      const queue = w.manager.getEventQueueSnapshot();
      expect(() => {
        try { w.schedule(insertedTime, () => dispatched.push(w.sample(insertedTime))); }
        catch (error) { expect(error).toBeInstanceOf(RangeError); throw error; }
      }).toThrowError(new RangeError(
        `DES: cannot schedule 'Test.TimeAdvanceOrder533' at t=${insertedTime} — event times must be finite and `
        + 'not earlier than the current simulation time (10).',
      ));
      expect(w.manager.getEventQueueSnapshot()).toEqual(queue);
      expect(w.sample(time)).toEqual({ time: 10, clock: 10, x: 10 });
    });
    w.schedule(10, () => dispatched.push(w.sample(10)));
    advance(w);

    // LOP #533: sampled at the new time: the rejected insertion leaves the original event dispatchable.
    expect(dispatched).toEqual([{ time: 10, clock: 10, x: 10 }]);
    // LOP #533: today / documented: listener announces peeked t1 only, never T'; t1 is not announced twice.
    expect(listenerTimes).toEqual([10]);
  });

  it.each(paths.flatMap(([name, advance]) => [10, 12].map(insertedTime =>
    [`${name} (T'=${insertedTime})`, advance, insertedTime] as const,
  )))('%s: scheduling at the new time or later stays legal', (_name, advance, insertedTime) => {
    const w = world();
    const times: number[] = [];
    const dispatched: ReturnType<World['sample']>[] = [];
    w.runner.addTimeAdvanceListener(time => {
      times.push(time);
      if (time === 10) w.schedule(insertedTime, () => dispatched.push(w.sample(insertedTime)));
    });
    w.schedule(10, () => dispatched.push(w.sample(10)));
    advance(w);
    w.manager.processEvents(100);
    expect(dispatched).toEqual([
      { time: 10, clock: 10, x: 10 },
      { time: insertedTime, clock: insertedTime, x: insertedTime },
    ]);
    expect(times).toEqual(insertedTime === 10 ? [10] : [10, 12]);
  });

  it('an uncaught listener error leaves the event queued at the new clock for retry', () => {
    const w = world();
    const dispatched: number[] = [];
    const times: number[] = [];
    w.runner.addTimeAdvanceListener(time => { times.push(time); w.schedule(6, () => {}); });
    w.schedule(10, () => dispatched.push(10));
    const queue = w.manager.getEventQueueSnapshot();
    expect(() => w.manager.processStep()).toThrowError(RangeError);
    expect(w.manager.getEventQueueSnapshot()).toEqual(queue);
    expect(w.sample(10)).toEqual({ time: 10, clock: 10, x: 10 });
    expect(dispatched).toEqual([]);
    expect(w.manager.processStep()).toBe(true);
    expect(dispatched).toEqual([10]);
    expect(times).toEqual([10]); // _lastListenerTime also prevents a duplicate on retry.
  });

  it.each([10, 12, Infinity])('re-peeks after a listener cancels the first event (next=%s)', next => {
    const w = world();
    const times: number[] = [];
    const dispatched: ReturnType<World['sample']>[] = [];
    const cancelled = w.schedule(10, () => { throw new Error('cancelled event dispatched'); });
    if (next !== Infinity) w.schedule(next, () => dispatched.push(w.sample(next)));
    w.runner.addTimeAdvanceListener(time => {
      times.push(time);
      if (time === 10) expect(w.manager.cancelEvent(cancelled)).toBe(true);
    });
    expect(w.manager.processEvents(100)).toBe(next === Infinity ? 0 : 1);
    expect(dispatched).toEqual(next === Infinity ? [] : [{ time: next, clock: next, x: next }]);
    expect(times).toEqual(next === 12 ? [10, 12] : [10]);
    expect(w.manager.currentTime).toBe(next === 12 ? 12 : 10);
  });

  it.each(['settle', 'listener'] as const)('a pause requested by %s finishes the admitted event, then stops', hook => {
    const w = world();
    const times: number[] = [];
    const dispatched: number[] = [];
    const settle = w.manager.onTimeAdvance!;
    w.manager.onTimeAdvance = time => { settle(time); if (hook === 'settle') w.manager.pause(); };
    w.runner.addTimeAdvanceListener(time => {
      times.push(time);
      if (hook === 'listener') w.manager.pause();
    });
    for (const time of [10, 10, 12]) w.schedule(time, () => dispatched.push(time));
    w.manager.pause();
    expect(w.manager.processAnimated(20)).toBe(0);
    expect(times).toEqual([]);
    w.manager.resume();
    expect(w.manager.processAnimated(20)).toBe(1);
    expect(dispatched).toEqual([10]);
    expect(times).toEqual([10]);
    expect(w.manager.currentTime).toBe(10);
    expect(w.manager.nextEventTime).toBe(10);
    w.manager.resume();
    expect(w.manager.processStep()).toBe(true);
    expect(dispatched).toEqual([10, 10]);
    expect(times).toEqual([10]);
    w.manager.resume();
    expect(w.manager.runBatch(100).eventsProcessed).toBe(1); // FF ignores a hook's pause.
    expect(times).toEqual([10, 12]);
    expect(dispatched).toEqual([10, 10, 12]);
  });

  it('budget exhaustion never notifies for the next undispatched time', () => {
    const w = world();
    const times: number[] = [];
    w.runner.addTimeAdvanceListener(time => times.push(time));
    for (const time of [10, 10, 12]) w.schedule(time, () => {});
    expect(w.manager.processUpTo(20, 0)).toEqual({ processed: 0, hitBudget: true });
    expect(times).toEqual([]);
    expect(w.manager.processUpTo(20, 1)).toEqual({ processed: 1, hitBudget: true });
    expect(times).toEqual([10]);
    expect(w.manager.processUpTo(20, 1)).toEqual({ processed: 1, hitBudget: true });
    expect(times).toEqual([10]);
    expect(w.manager.currentTime).toBe(10);
    expect(w.manager.processUpTo(20, 1)).toEqual({ processed: 1, hitBudget: false });
    expect(times).toEqual([10, 12]);
  });

  it.each(['settle', 'listener', 'dispatch'].flatMap(hook =>
    ['animated', 'runBatch'].map(path => [hook, path] as const),
  ))('a reset in %s during %s preserves the replacement clock and queue', (hook, path) => {
    const w = world();
    const times: number[] = [];
    const dispatched: string[] = [];
    const reset = () => {
      w.manager.reset();
      w.schedule(4, () => dispatched.push('replacement'));
    };
    const settle = w.manager.onTimeAdvance!;
    w.manager.onTimeAdvance = time => { settle(time); if (hook === 'settle') reset(); };
    w.runner.addTimeAdvanceListener(time => { times.push(time); if (hook === 'listener') reset(); });
    w.schedule(10, () => { dispatched.push('old'); if (hook === 'dispatch') reset(); });
    if (path === 'animated') w.manager.processAnimated(20);
    else { w.manager.setProcessingTarget(20); w.manager.runBatch(100); }
    expect(times).toEqual(hook === 'settle' ? [] : [10]);
    expect(dispatched).toEqual(hook === 'dispatch' ? ['old'] : []);
    expect(w.manager.currentTime).toBe(0);
    expect(w.manager.nextEventTime).toBe(4);
    expect(w.manager.pendingEventCount).toBe(1);
    expect(w.manager.totalEventsProcessed).toBe(0);
  });

  it.each(['animated', 'runBatch'] as const)('%s trailing clock assignment has no listener or settle', path => {
    const w = world();
    const times: number[] = [];
    const settles: number[] = [];
    w.runner.addTimeAdvanceListener(time => times.push(time));
    w.manager.onTimeAdvance = time => settles.push(time);
    w.schedule(12, () => {});
    if (path === 'animated') w.manager.processAnimated(8);
    else { w.manager.setProcessingTarget(10); w.manager.runBatch(100); }
    expect(w.sample(10)).toEqual({ time: 10, clock: 10, x: 2 });
    expect(times).toEqual([]);
    expect(settles).toEqual([]);
    expect(w.manager.nextEventTime).toBe(12);
  });

  it('warmup and checkpoint hooks run after listeners and dequeue at the settled new time', () => {
    const w = world();
    const seen: Array<ReturnType<World['sample']> & { hook: string; pending: number }> = [];
    const record = (hook: string, time: number) => {
      seen.push({ hook, ...w.sample(time), pending: w.manager.pendingEventCount });
    };
    w.manager.statResetTime = 6;
    w.manager.scheduleCheckpoint(8);
    w.schedule(10, () => record('model', 10));
    w.runner.addTimeAdvanceListener(time => record('listener', time));
    const reset = w.manager.resetStatistics.bind(w.manager);
    w.manager.resetStatistics = () => { record('warmup', 6); reset(); };
    w.manager.onCheckpoint = time => record('checkpoint', time);
    w.manager.processEvents(100);
    expect(seen).toEqual([
      { hook: 'listener', time: 6, clock: 6, x: 6, pending: 3 },
      { hook: 'warmup', time: 6, clock: 6, x: 6, pending: 2 },
      { hook: 'listener', time: 8, clock: 8, x: 8, pending: 2 },
      { hook: 'checkpoint', time: 8, clock: 8, x: 8, pending: 1 },
      { hook: 'listener', time: 10, clock: 10, x: 10, pending: 1 },
      { hook: 'model', time: 10, clock: 10, x: 10, pending: 0 },
    ]);
    expect(w.manager.totalEventsProcessed).toBe(2); // t0 and the model event; system events excluded.
  });

  it('animated clock alignment still fires listeners when the single-slot settle is skipped', () => {
    const w = world();
    // No event is due: processAnimated advances only the clock, leaving the visual at x=2.
    w.manager.processAnimated(8);
    const seen: ReturnType<World['sample']>[] = [];
    w.runner.addTimeAdvanceListener(time => seen.push(w.sample(time)));
    w.schedule(10, () => {});
    w.manager.processStep();

    // LOP #533: today / documented: additional listeners use _lastListenerTime, not the animated clock comparison.
    expect(seen).toEqual([{ time: 10, clock: 10, x: 2 }]);
    // LOP #533: today / documented: the existing single-slot gate skips equal-clock event times; reorder alone preserves it.
    expect(w.sample(10)).toEqual({ time: 10, clock: 10, x: 2 });
  });
});
