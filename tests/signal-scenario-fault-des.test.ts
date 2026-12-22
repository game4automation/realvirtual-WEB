// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import type { SignalOverlay } from '../src/core/engine/rv-signal-overlay';
import { cycleRunnerFixture } from './des/cycle-runner-fixture';
import { registerAction } from '../src/plugins/des/rv-des-named-actions';

type Value = boolean | number;
type Kind = 'Delayed' | 'Bouncing';
type Mode = 'animated' | 'hybrid' | 'fastforward' | 'step';

/** Generic test timers exercise the public overlay seam without importing Private's fault types. */
function timer(kind: Kind, initial: Value = false): SignalOverlay {
  const state = { raw: initial, output: initial, previous: initial, started: 0, due: Infinity, edge: 0 };
  return {
    state,
    nextTransition: () => state.due,
    rebaseTime(from, to) { state.started += to - from; if (state.due !== Infinity) state.due += to - from; },
    transform(raw, now) {
      if (raw !== state.raw) {
        state.previous = state.output;
        state.raw = raw; state.started = now; state.edge = 0;
        state.due = now + (kind === 'Delayed' ? 500 : 20) / 1000;
        if (kind === 'Bouncing') state.output = raw;
      }
      if (state.due <= now) {
        if (kind === 'Delayed') { state.output = state.raw; state.due = Infinity; }
        else {
          state.edge++;
          state.output = state.edge % 2 ? state.previous : state.raw;
          state.due = state.started + Math.min(200, (state.edge + 1) * 20) / 1000;
          if (now >= state.started + 200 / 1000) { state.output = state.raw; state.due = Infinity; }
        }
      }
      return state.output;
    },
  };
}

function world(kind: Kind, initial: Value = false) {
  const f = cycleRunnerFixture({ core: false });
  const store = f.signalStore;
  store.register('S', 'Signals/S', initial, typeof initial === 'boolean' ? 'PLCOutputBool' : 'PLCOutputFloat');
  const overlay = timer(kind, initial);
  store.setScenarioFault('S', overlay);
  f.start();
  const samples: Array<[number, Value]> = [];
  store.subscribe('S', value => samples.push([f.manager.currentTime, value as Value]));
  return { ...f, store, overlay, samples, writer: store.createWriter('interface:test', 'interface') };
}

async function drain(w: ReturnType<typeof world>, mode: Mode) {
  w.runner.setSubMode(mode);
  if (mode === 'hybrid') w.runner.setMultiplier(10);
  let steps = 0;
  while (w.manager.pendingEventCount > 0 && steps++ < 1000) {
    if (mode === 'step') {
      const count = w.manager.totalEventsProcessed;
      expect(w.runner.step()).toBe(true);
      expect(w.manager.totalEventsProcessed).toBe(count + 1);
    } else w.runner.tick(0.01);
  }
  expect(steps).toBeLessThan(1000);
  expect(w.manager.pendingEventCount).toBe(0);
}

describe('generic signal overlays in DES (plan-2353 piece C)', () => {
  for (const kind of ['Delayed', 'Bouncing'] as const) {
    for (const mode of ['animated', 'hybrid', 'fastforward', 'step'] as const) {
      it(`${kind} publishes every transition at simulation time in ${mode}`, async () => {
        const w = world(kind);
        w.writer.set('S', true);
        expect(w.store.getRaw('S')).toBe(true);
        await drain(w, mode);
        if (kind === 'Delayed') expect(w.samples).toEqual([[0.5, true]]);
        else {
          expect(w.samples.map(([t]) => t)).toEqual([0, 0.02, 0.04, 0.06, 0.08, 0.1, 0.12, 0.14, 0.16, 0.18, 0.2]);
          expect(w.samples.map(([, value]) => value)).toEqual([true, false, true, false, true, false, true, false, true, false, true]);
        }
        expect(w.store.get('S')).toBe(true);
        expect(w.overlay.nextTransition(w.manager.currentTime)).toBe(Infinity);
      });
    }

    it(`${kind} restores raw, timer state and queued deadlines mid-transition, into the same and a fresh runner`, async () => {
      const a = world(kind, 0);
      a.writer.set('S', 7);
      a.manager.processAnimated(kind === 'Delayed' ? 0.25 : 0.07);
      const saved = JSON.parse(JSON.stringify(a.runner.fullSnapshot()));
      const stateAtCapture = structuredClone(a.overlay.state);
      const encoded = JSON.stringify(saved);
      a.samples.length = 0;
      await drain(a, 'fastforward');
      const continuation = [...a.samples];
      a.writer.set('S', -3);
      const notified = vi.fn(), writes = vi.fn(), sink = vi.fn();
      a.store.subscribe('S', notified); a.store.observeWrites(writes); a.store.setForceSink(sink);
      a.runner.restoreFull(saved);
      expect(notified).not.toHaveBeenCalled(); expect(writes).not.toHaveBeenCalled(); expect(sink).not.toHaveBeenCalled();
      expect(a.store.getRaw('S')).toBe(7);
      expect(a.overlay.state).toEqual(stateAtCapture);
      expect(JSON.stringify(a.runner.fullSnapshot())).toBe(encoded);
      a.samples.length = 0;
      await drain(a, 'step');
      expect(a.samples).toEqual(continuation);

      const b = world(kind, 0);
      const identity = b.overlay.state;
      b.runner.restoreFull(saved);
      expect(b.overlay.state).toBe(identity);
      expect(b.overlay.state).toEqual(stateAtCapture);
      expect(b.store.getRaw('S')).toBe(7);
      b.samples.length = 0;
      await drain(b, 'hybrid');
      expect(b.samples).toEqual(continuation);
      expect(JSON.stringify(saved)).toBe(encoded);
    });
  }

  for (const batch of [false, true]) {
    it(`replans a hidden raw transition under an operator pin (${batch ? 'batch' : 'single'})`, async () => {
      const w = world('Delayed');
      w.manager.processAnimated(0.1);
      w.store.forceSignal('S', false);
      if (batch) w.writer.setMany({ S: true }); else w.writer.set('S', true);
      w.manager.processAnimated(0);
      expect(w.pending('Core.Due').map(e => e.time)).toEqual([0.6]);
      w.manager.processAnimated(0.51);
      expect(w.overlay.nextTransition(w.manager.currentTime)).toBe(Infinity);
      expect(w.store.get('S')).toBe(false);
      w.store.unforce('S');
      expect(w.store.get('S')).toBe(true);
      expect(w.store.getRaw('S')).toBe(true);
    });
  }

  it('timestamps a raw write with the producer event time before scheduling a hidden delayed edge', async () => {
    const w = world('Delayed');
    const action = registerAction('Test.SignalOverlay.Raw', () => w.writer.set('S', true));
    w.manager.scheduleEventByIndex(0.3, action, -1, -1);
    await drain(w, 'fastforward');
    expect(w.samples).toEqual([[0.8, true]]);
  });

  it('snapshots an operator-pinned pending transition and restores raw without treating the pin as input', async () => {
    const w = world('Delayed');
    w.store.forceSignal('S', false);
    w.writer.set('S', true); w.manager.processAnimated(0.25);
    const saved = JSON.parse(JSON.stringify(w.runner.fullSnapshot()));
    w.store.unforce('S'); w.writer.set('S', false);
    w.runner.restoreFull(saved);
    expect(w.store.get('S')).toBe(false);
    expect(w.store.getRaw('S')).toBe(true);
    expect(w.store.getForced().get('S')).toBe(false);
    await drain(w, 'step');
    expect(w.store.get('S')).toBe(false);
    w.store.unforceAll();
    expect(w.store.get('S')).toBe(true);
  });

  it('cancels obsolete deadlines after a replacement and after removing the overlay', async () => {
    const w = world('Delayed');
    w.writer.set('S', true);
    w.manager.processAnimated(0.1);
    w.writer.set('S', false); w.manager.processAnimated(0);
    expect(w.pending('Core.Due').map(e => e.time)).toEqual([0.6]);
    w.store.clearScenarioFault('S');
    expect(w.pending('Core.Due')).toEqual([]);
    expect(w.pending('Core.Settle')).toEqual([]);
    expect(w.store.get('S')).toBe(false);
  });

  it('rejects malformed overlay state before any live state changes', () => {
    const w = world('Delayed'); w.writer.set('S', true); w.manager.processAnimated(0.25);
    const before = w.runner.snapshotJson();
    const saved = JSON.parse(before);
    saved.parts.find((p: { key: string }) => p.key === 'des.signals').state.overlays[0].state[0][1] = 'wrong type';
    expect(() => w.runner.restoreFull(saved)).toThrow();
    expect(w.runner.snapshotJson()).toBe(before);
  });

  it('round-trips an idle Infinity deadline and signed zero without JSON loss', () => {
    const w = world('Delayed', -0);
    const saved = JSON.parse(JSON.stringify(w.runner.fullSnapshot()));
    w.writer.set('S', 1);
    w.runner.restoreFull(saved);
    expect(Object.is(w.store.getRaw('S'), -0)).toBe(true);
    expect(Object.is(w.store.get('S'), -0)).toBe(true);
    expect(w.overlay.nextTransition(0)).toBe(Infinity);
    expect(w.runner.fullSnapshot()).toEqual(saved);
  });

  it('refuses a running transformation that hides its mutable state in a closure', () => {
    const w = world('Delayed');
    w.store.setScenarioFault('S', { transform: raw => raw, nextTransition: () => 1 });
    expect(() => w.runner.fullSnapshot()).toThrow('stateful signal overlay must declare state');
  });

  it('adds no Core events without overlays and releases its subscriptions on reset/dispose', () => {
    const f = cycleRunnerFixture({ core: false });
    f.signalStore.register('S', 'Signals/S', false);
    f.start();
    expect(f.manager.pendingEventCount).toBe(0);
    f.signalStore.setScenarioFault('S', timer('Delayed'));
    f.signalStore.createWriter('interface:test', 'interface').set('S', true);
    f.manager.processAnimated(0);
    expect(f.pending('Core.Due')).toHaveLength(1);
    f.runner.clearMUs();
    expect(f.manager.pendingEventCount).toBe(0);
    f.signalStore.createWriter('interface:test', 'interface').set('S', false);
    expect(f.manager.pendingEventCount).toBe(0);
    f.start();
    expect(f.pending('Core.Settle')).toHaveLength(1);
    f.runner.dispose();
    f.signalStore.setScenarioFault('S', timer('Delayed'));
    expect(f.manager.pendingEventCount).toBe(0);
  });
});
