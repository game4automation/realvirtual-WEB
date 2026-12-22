// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Scene } from 'three';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import { PluginContextImpl } from '../../src/core/rv-plugin-context';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { SimRunPreparation } from '../../src/core/sim-run-preparation';
import type { SimEventFacade } from '../../src/core/sim-event-facade';
import { RngStreamHandle } from '../../src/core/rv-rng-streams';
import { clearAllProblems } from '../../src/core/hmi/problems-store';
import type { RngStreamsDoc } from '../../src/plugins/des/rv-des-rng-state';
import { partState } from './snapshot-test-utils';
import { runnerFixture } from './runner-fixture';

type Registration = ReturnType<NonNullable<SimEventFacade['registerRandomStream']>>;
const owner = '#part/MUDataWriter_2', purpose = 'no-read';
const kernels: SimulationKernel[] = [];
afterEach(() => {
  kernels.splice(0).forEach(kernel => kernel.dispose());
  vi.restoreAllMocks(); clearAllProblems();
});

function world(seed = 42, version: 1 | 2 = 2,
  prepare?: (scope: SimRunPreparation) => void, prepared = true) {
  const scene = new Scene(); scene.name = 'Streams';
  const f = runnerFixture(scene, seed);
  f.runner.setMasterSeed(seed); f.runner.setRngVersion(version);
  const viewer = Object.assign(new EventEmitter<ViewerEvents>(), {
    scene, signalStore: f.signalStore, documentOpenId: 1, features: null as unknown as FeatureLoader,
  });
  const features = viewer.features = new FeatureLoader(viewer as never);
  const ctx = new PluginContextImpl(viewer as never).forPlugin('streams');
  const topology = { root: scene, host: f.host, runHooks: features.runHooks };
  const kernel = new SimulationKernel({
    continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
    topology, desRunnerFactory: () => f.runner,
  });
  Object.defineProperty(viewer, 'simulationKernel', { value: kernel }); kernels.push(kernel);
  let run!: SimRunPreparation;
  const unregister = prepared ? ctx.registerRunPreparation('owner', { prepare(scope) {
    run = scope; prepare?.(scope);
  } }) : () => {};
  kernel.setMode('des');
  const register = (id = owner, use = purpose) => run.events.registerRandomStream!(id, use);
  const snapshot = () => f.runner.fullSnapshot();
  const rng = () => partState<RngStreamsDoc>(snapshot(), 'des.rng');
  return { ...f, scene, viewer, ctx, kernel, unregister, register, snapshot, rng, get run() { return run; } };
}

const draw = (handle: Registration, count = 6) => Array.from({ length: count }, () => handle.stream.next());
function expectReleased(handle: Registration) {
  expect(() => handle.stream.next()).toThrow('des-plugin-stream-released');
  expect(() => handle.stream.getState()).toThrow('des-plugin-stream-released');
  expect(() => handle.stream.setState({ a: 1, b: 2, c: 3, counter: 4 })).toThrow('des-plugin-stream-released');
}

describe('DES plugin streams through the kernel and PluginContext', () => {
  it('separates both purposes of one owner and the same purpose of two owners', () => {
    const w = world();
    const a = w.register(), b = w.register(owner, 'retry'), c = w.register('#other/MUDataWriter_2');
    const bState = b.stream.getState(), cState = c.stream.getState();
    const aValues = draw(a, 20);
    expect(b.stream.getState()).toEqual(bState); expect(c.stream.getState()).toEqual(cState);
    const bValues = draw(b, 20), cValues = draw(c, 20);
    expect(aValues).not.toEqual(bValues); expect(aValues).not.toEqual(cValues); expect(bValues).not.toEqual(cValues);
    const reference = new RngStreamHandle(42, owner, purpose);
    expect(aValues).toEqual(Array.from({ length: 20 }, () => reference.next()));
  });

  it('uses the master seed deterministically', () => {
    const a = world(7), b = world(7), c = world(8);
    const values = draw(a.register());
    expect(draw(b.register())).toEqual(values); expect(draw(c.register())).not.toEqual(values);
  });

  it('refuses an active duplicate without changing any live snapshot bytes', () => {
    const w = world(), handle = w.register(); draw(handle);
    const before = JSON.stringify(w.snapshot());
    expect(() => w.register()).toThrow('des-plugin-stream-duplicate');
    expect(JSON.stringify(w.snapshot())).toBe(before);
  });

  it.each([false, true])('releases exactly one pair, invalidates every operation and restarts it (restore=%s)', restore => {
    const w = world(), old = w.register(), otherPurpose = w.register(owner, 'retry');
    const otherOwner = w.register('#other/MUDataWriter_2');
    const first = old.stream.next(); draw(old); draw(otherPurpose); draw(otherOwner);
    const otherState = otherPurpose.stream.getState(), otherOwnerState = otherOwner.stream.getState();
    old.release(); old.release(); expectReleased(old);
    expect(w.rng().streams.some(s => s.id === owner && s.purpose === purpose)).toBe(false);
    expect(w.rng().pluginPairs).not.toContainEqual({ id: owner, purpose });
    if (restore) {
      const saved = w.snapshot(); draw(otherPurpose); draw(otherOwner);
      w.runner.restoreFull(JSON.parse(JSON.stringify(saved)));
      expect(JSON.stringify(w.snapshot())).toBe(JSON.stringify(saved));
    }
    const next = w.register(); expect(next.stream).not.toBe(old.stream);
    expect(next.stream.next()).toBe(first);
    old.release(); expectReleased(old);
    expect(next.stream.next()).toBeTypeOf('number');
    expect(otherPurpose.stream.getState()).toEqual(otherState);
    expect(otherOwner.stream.getState()).toEqual(otherOwnerState);
  });

  it('restores the cursor into the same active handle', () => {
    const w = world(), handle = w.register(); draw(handle, 3);
    const saved = w.snapshot(), state = handle.stream.getState(), expected = draw(handle);
    w.runner.restoreFull(saved);
    expect(handle.stream.getState()).toEqual(state);
    expect(JSON.stringify(w.snapshot())).toBe(JSON.stringify(saved));
    expect(draw(handle)).toEqual(expected);
  });

  for (const mode of ['A', 'B', 'B-immediate'] as const) {
    it.each([0, 1, 2])(`${mode}: raw continuation at cut %s (before release / released / redrawn)`, cut => {
      const build = () => {
        const w = world(); let handle = w.register(); draw(handle, 3);
        if (cut >= 1) handle.release();
        if (cut >= 2) { handle = w.register(); draw(handle, 5); }
        const finish = () => {
          const values: number[] = [];
          if (cut === 0) { values.push(...draw(handle, 2)); handle.release(); }
          if (cut < 2) { handle = w.register(); values.push(...draw(handle, 5)); }
          values.push(...draw(handle, 4));
          return { values, snapshot: JSON.stringify(w.snapshot()) };
        };
        const perturb = () => {
          if (cut === 1) { const transient = w.register(); draw(transient, 9); transient.release(); }
          else draw(handle, 9);
        };
        return { ...w, finish, perturb };
      };
      const reference = build(), cutBytes = JSON.stringify(reference.snapshot());
      const expected = mode === 'B-immediate' ? undefined : reference.finish();
      const resumed = build();
      if (mode === 'A') resumed.perturb();
      resumed.runner.restoreFull(JSON.parse(cutBytes));
      expect(JSON.stringify(resumed.snapshot())).toBe(cutBytes);
      if (expected) expect(resumed.finish()).toEqual(expected);
    });
  }

  it.each(['unregistered', 'missing'] as const)('rejects a %s pair before commit with unchanged live bytes', mismatch => {
    const w = world(), first = w.register(), second = w.register(owner, 'retry'); draw(first); draw(second);
    let saved = w.snapshot();
    if (mismatch === 'unregistered') first.release();
    else {
      second.release(); saved = w.snapshot();
      // The active first purpose cannot make this additional purpose implicitly known.
      w.register(owner, 'retry').stream.next();
    }
    const before = JSON.stringify(w.snapshot());
    expect(() => w.runner.restoreFull(saved)).toThrow(/des-(?:plugin|rng)-stream-(?:unregistered|missing)/);
    expect(JSON.stringify(w.snapshot())).toBe(before);
  });

  it('keeps the pair scope exact even under the manager native owner', () => {
    const w = world(), plugin = w.register('__manager__', 'plugin-purpose');
    w.manager.rng.next(); const saved = w.snapshot(); plugin.release();
    const before = JSON.stringify(w.snapshot());
    expect(() => w.runner.restoreFull(saved)).toThrow('des-plugin-stream-unregistered');
    expect(JSON.stringify(w.snapshot())).toBe(before);
    const native = w.manager.rng.getState();
    expect(native).toEqual(w.rng().streams.find(s => s.id === '__manager__')!.state);
  });

  it.each(['disabled', 'user-disabled', 'unregistered'] as const)('releases all streams when the preparation is %s', kind => {
    let first!: Registration, second!: Registration;
    const w = world(42, 2, ({ events }) => {
      first = events.registerRandomStream!(owner, purpose);
      second = events.registerRandomStream!(owner, 'retry');
    });
    first.stream.next(); second.stream.next();
    if (kind === 'unregistered') { w.unregister(); w.unregister(); }
    else w.viewer.emit('plugins-changed', { id: 'streams', kind });
    expectReleased(first); expectReleased(second);
    expect(w.manager.streamEntries().some(s => s.id === owner)).toBe(false);
    // D11 intentionally blocks capture until a fresh run after owner removal.
    expect(() => w.snapshot()).toThrow('des-run-incomplete');
    w.kernel.reset(); expect(w.rng().streams).toEqual([]);
    expect(() => w.run.events.registerRandomStream!(owner, purpose)).toThrow(/closed/);
  });

  it.each(['reset', 'mode', 'dispose'] as const)('releases the old run on %s', action => {
    let current!: Registration;
    const w = world(42, 2, ({ events }) => { current = events.registerRandomStream!(owner, purpose); });
    const old = current, first = old.stream.next(); draw(old);
    if (action === 'reset') w.kernel.reset();
    else if (action === 'mode') { w.kernel.setMode('continuous'); w.kernel.setMode('des'); }
    else w.kernel.dispose();
    expectReleased(old);
    if (action !== 'dispose') { expect(current.stream).not.toBe(old.stream); expect(current.stream.next()).toBe(first); }
  });

  it('rejects RNG v1 registration by name without mutating the run', () => {
    const w = world(42, 1), before = JSON.stringify(w.snapshot());
    expect(() => w.register()).toThrow('des-plugin-stream-rng-v1');
    expect(JSON.stringify(w.snapshot())).toBe(before);
  });

  it('rejects a preparation that requests a plugin stream in RNG v1', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = world(42, 1, ({ events }) => { events.registerRandomStream!(owner, purpose); });
    expect(w.kernel.mode).toBe('continuous');
    expect(error.mock.calls.flat().map(String).join(' ')).toContain('des-plugin-stream-rng-v1');
    expect(w.manager.streamEntries()).toEqual([]);
  });

  it('releases a partially prepared stream before a failed start rolls back', () => {
    let handle!: Registration;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const w = world(42, 2, ({ events }) => {
      handle = events.registerRandomStream!(owner, purpose);
      handle.stream.next(); throw new Error('preparation failed after registration');
    });
    expect(w.kernel.mode).toBe('continuous'); expectReleased(handle);
    expect(w.manager.streamEntries().some(s => s.id === owner)).toBe(false);
  });

  it.each([1, 2] as const)('pins the original raw des.rng format without plugin streams (v%s)', version => {
    const w = world(42, version, undefined, false);
    const expected = version === 1 ? '{"rngStates":{}}' : '{"masterSeed":42,"streams":[]}';
    expect(JSON.stringify(partState(w.snapshot(), 'des.rng'))).toBe(expected);
    if (version === 2) {
      const h = w.runner.simEvents.registerRandomStream!(owner, purpose); draw(h); h.release();
      expect(JSON.stringify(partState(w.snapshot(), 'des.rng'))).toBe(expected);
    }
  });

  it('pins the original nonempty v2 document, including stream and field order', () => {
    const w = world(42, 2, undefined, false);
    w.manager.stream('__manager__', 'z').setState({ a: 5, b: 6, c: 7, counter: 8 });
    w.manager.stream('__manager__', 'A').setState({ a: 1, b: 2, c: 3, counter: 4 });
    const expected = '{"masterSeed":42,"streams":['
      + '{"id":"__manager__","purpose":"A","seedKey64":"bc23fc602d027bbd","state":{"a":1,"b":2,"c":3,"counter":4}},'
      + '{"id":"__manager__","purpose":"z","seedKey64":"7915cb1e47c5f3c0","state":{"a":5,"b":6,"c":7,"counter":8}}]}';
    expect(JSON.stringify(partState(w.snapshot(), 'des.rng'))).toBe(expected);
    const h = w.runner.simEvents.registerRandomStream!(owner, purpose); draw(h); h.release();
    expect(JSON.stringify(partState(w.snapshot(), 'des.rng'))).toBe(expected);
  });

  it('retains the existing all-purpose manager release alongside the new pair release', () => {
    const w = world();
    w.manager.stream('#native/Owner', 'one'); w.manager.stream('#native/Owner', 'two');
    w.manager.stream('#native/Other', 'one');
    w.manager.releaseStream('#native/Owner', 'one');
    expect(w.manager.streamEntries().map(s => [s.id, s.purpose])).toEqual([
      ['#native/Owner', 'two'], ['#native/Other', 'one'],
    ]);
    w.manager.releaseStreams('#native/Owner');
    expect(w.manager.streamEntries().map(s => [s.id, s.purpose])).toEqual([['#native/Other', 'one']]);
  });
});
