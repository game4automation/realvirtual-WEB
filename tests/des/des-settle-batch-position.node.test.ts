// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Scene } from 'three';
import type { EventParticipant, SignalValue, SimEventFacade } from '../../src/core/sim-event-facade';
import { SIGNAL_TEXT_HARD_LIMIT } from '../../src/core/engine/rv-signal-text';
import { RunPreparationRegistry } from '../../src/core/rv-run-preparation-registry';
import { DesRunPreparation } from '../../src/plugins/des/rv-des-run-preparation';
import { SettleController, settleSnapshotParticipant } from '../../src/plugins/des/rv-des-settle';
import { fromSnapshotData, toSnapshotData } from '../../src/plugins/des/rv-snapshot-contract';
import { runnerFixture } from './runner-fixture';

function world() {
  const scene = new Scene();
  const w = runnerFixture(scene);
  w.signalStore.setMany({ trig: false, val: 0 }, 0);
  w.runner.start([], { root: scene, host: w.host });
  const controller = (w.runner as unknown as { settle: SettleController }).settle;
  return { ...w, controller, events: w.runner.simEvents };
}

function participant(overrides: Partial<EventParticipant> = {}): EventParticipant {
  return { readSet: () => [], dueTime: () => null, settle: () => false, ...overrides };
}

function reader(controller: SettleController, useApplied: boolean) {
  const pending: Array<{ afterBatch: number; target: string }> = [];
  const reads: Array<{ value: SignalValue | undefined; target: string }> = [];
  let consumed = 0, previous = false, target = 'A';
  return {
    reads, pending,
    arrive() {
      pending.push({ afterBatch: consumed + controller.queuedBatches('R'), target: 'B' });
      controller.wake('R');
    },
    p: participant({ readSet: () => ['trig', 'val'], settle: (_, image) => {
      const boundary = useApplied && controller.appliedBatch('R') ? ++consumed : Infinity;
      while (pending.length && pending[0].afterBatch < boundary) target = pending.shift()!.target;
      const trigger = image.get('trig') === true;
      if (trigger && !previous) reads.push({ value: image.get('val'), target });
      previous = trigger;
      return false;
    } }),
  };
}

describe('settle batch position', () => {
  it.each([true, false])('A1: appliedBatch=%s orders material between queued batches', useApplied => {
    const { controller, signalStore: store, manager } = world();
    const r = reader(controller, useApplied);
    controller.registerEventParticipant('R', 0, r.p);
    store.setMany({ trig: true, val: 1 }, 0);
    r.arrive();
    store.set('trig', false, 0);
    store.setMany({ trig: true, val: 2 }, 0);
    expect(controller.queuedBatches('R')).toBe(3);
    expect(r.pending[0].afterBatch).toBe(1);
    expect(controller.appliedBatch('R')).toBe(false);
    manager.processStep();
    expect(r.reads).toEqual([{ value: 1, target: useApplied ? 'A' : 'B' }, { value: 2, target: 'B' }]);
    expect(controller.appliedBatch('R')).toBe(false);
    expect(controller.queuedBatches('missing')).toBe(0);
  });

  it('A1-2 distinguishes a batch from a wake when both queues are empty', () => {
    const { controller, signalStore, manager } = world();
    const seen: Array<[number, boolean]> = [];
    controller.registerEventParticipant('R', 0, participant({ readSet: () => ['trig'], settle: () => {
      seen.push([controller.queuedBatches('R'), controller.appliedBatch('R')]);
      expect(controller.appliedBatch('other')).toBe(false);
      return false;
    } }));
    signalStore.set('trig', true, 0); manager.processStep();
    controller.wake('R'); manager.processStep();
    expect(seen).toEqual([[0, true], [0, false]]);
    expect(controller.appliedBatch('R')).toBe(false);
  });

  it('clears the transient flag even when settle throws', () => {
    const { controller, signalStore } = world();
    const error = new Error('participant failed');
    controller.registerEventParticipant('R', 0, participant({ readSet: () => ['trig'], settle: () => {
      expect(controller.appliedBatch('R')).toBe(true);
      throw error;
    } }));
    signalStore.set('trig', true, 0);
    expect(() => controller.settle(0)).toThrow(error);
    expect(controller.appliedBatch('R')).toBe(false);
    expect(controller.currentParticipant).toBeNull();
  });
});

it('scopes queries to registered IDs and revokes them on every release path', () => {
  const { events, manager, signalStore } = world();
  events.registerEventParticipant('core', 0, participant());
  const registry = new RunPreparationRegistry(), prep = new DesRunPreparation(registry);
  let scoped!: SimEventFacade, other!: SimEventFacade, off!: () => void;
  const seen: Array<[number, boolean]> = [];
  registry.register('A', { prepare: run => {
    scoped = run.events;
    off = scoped.registerEventParticipant('R', 0, participant({ readSet: () => ['trig'], settle: () => {
      seen.push([scoped.queuedBatches!('R'), scoped.appliedBatch!('R')]); return false;
    } }));
  } });
  registry.register('B', { prepare: run => { other = run.events; } });
  prep.start(registry, events, () => {});
  for (const id of ['core', 'missing']) {
    expect(() => scoped.queuedBatches!(id)).toThrow(`unknown event participant '${id}'`);
    expect(() => scoped.appliedBatch!(id)).toThrow(`unknown event participant '${id}'`);
  }
  expect(() => other.queuedBatches!('R')).toThrow("unknown event participant 'R'");
  expect(() => other.appliedBatch!('R')).toThrow("unknown event participant 'R'");
  expect(events.queuedBatches!('core')).toBe(0);
  expect(events.appliedBatch!('core')).toBe(false);
  expect(() => events.queuedBatches!('missing')).toThrow("unknown event participant 'missing'");
  expect(() => events.appliedBatch!('missing')).toThrow("unknown event participant 'missing'");
  signalStore.set('trig', true, 0);
  expect(scoped.queuedBatches!('R')).toBe(1);
  expect(scoped.appliedBatch!('R')).toBe(false);
  manager.processStep();
  scoped.wake('R'); manager.processStep();
  expect(seen).toEqual([[0, true], [0, false]]);
  off(); off();
  expect(() => scoped.queuedBatches!('R')).toThrow("unknown event participant 'R'");
  scoped.registerEventParticipant('R', 0, participant());
  prep.fail();
  expect(() => events.queuedBatches!('R')).toThrow("unknown event participant 'R'");
  expect(() => scoped.appliedBatch!('R')).toThrow('closed');
});

it('roundtrips text in images and pending batches byte for byte with declared controller state', () => {
  const make = () => {
    const w = world();
    w.signalStore.set('text', 'initial', 0);
    w.events.registerEventParticipant('R', 0, participant({ readSet: () => ['text'] }));
    return w;
  };
  const a = make();
  a.signalStore.set('text', 'next \ud83d\ude80', 0);
  const saved = a.runner.fullSnapshot();
  const part = saved.parts.find(p => p.key === 'core.settle')!;
  const p = settleSnapshotParticipant(a.controller);
  expect(p.validate(part.state)).toEqual([]);
  const run = fromSnapshotData(part.state, { participant: p.key, ...p.schema }) as SettleController['run'];
  expect(run.image.get('R')!.get('text')).toBe('initial');
  expect(run.batches.get('R')![0].get('text')).toBe('next \ud83d\ude80');
  const b = make();
  b.runner.restoreFull(JSON.parse(JSON.stringify(saved)));
  expect(JSON.stringify(b.runner.fullSnapshot())).toBe(JSON.stringify(saved));
  // Production capture checks all controller own properties, including transient services.
  Object.defineProperty(a.controller, 'undeclaredCounter', { value: 1, configurable: true });
  expect(() => a.runner.fullSnapshot()).toThrow('des-state-not-declared: core.settle.undeclaredCounter');
  Reflect.deleteProperty(a.controller, 'undeclaredCounter');
});

it.each(['image', 'batch'])('validates the shared text boundary in %s', location => {
  const { controller } = world();
  controller.registerEventParticipant('R', 0, participant({ readSet: () => ['text'] }));
  const p = settleSnapshotParticipant(controller);
  const image = location === 'image' ? controller.run.image.get('R')! : new Map<string, SignalValue>();
  if (location === 'batch') { controller.run.batches.get('R')!.push(image); controller.requestSettle(); }
  const encode = () => toSnapshotData(p.capture(), { participant: p.key, ...p.schema });
  image.set('text', 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT));
  expect(p.validate(encode())).toEqual([]);
  image.set('text', 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT + 1));
  expect(p.validate(encode())).toContain("invalid signal 'text' for 'R'");
});

it.each(['remove', 'restart', 'failure'])('revokes scoped IDs after scope %s', mode => {
  const { events } = world();
  const registry = new RunPreparationRegistry(), prep = new DesRunPreparation(registry);
  let scoped!: SimEventFacade;
  const remove = registry.register('owner', { prepare: run => {
    scoped = run.events;
    scoped.registerEventParticipant('R', 0, participant());
    if (mode === 'failure') throw new Error('prepare failed');
  } });
  if (mode === 'failure') {
    expect(() => prep.start(registry, events, () => {})).toThrow('prepare failed');
  } else {
    prep.start(registry, events, () => {});
    const oldScope = scoped;
    remove();
    if (mode === 'restart') prep.start(registry, events, () => {});
    scoped = oldScope;
  }
  expect(() => scoped.queuedBatches!('R')).toThrow('closed');
  expect(() => scoped.appliedBatch!('R')).toThrow('closed');
  expect(() => events.queuedBatches!('R')).toThrow("unknown event participant 'R'");
});
