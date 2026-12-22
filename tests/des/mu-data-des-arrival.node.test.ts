// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2464 D5b: `onMuArrived` / `onMuDeparted` on the sim-event facade and the arrival / departure
 * points of the material-flow adapter (spike S2, "Hakenlage fuer D5b"). Per component type exactly
 * one arrival and one departure per visit, in the order D(sender) -> A(next) ... A(sink) -> D(sink)
 * -> retired; rollbacks report nothing; nothing is delivered during restore, reset or dispose.
 */

import '../../src/behaviors/Turntable';
import '../../src/behaviors/Conveyor';
import '../../src/behaviors/ChainTransfer';
import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene } from 'three';
import type { MuArrival } from '../../src/core/sim-mu-lifecycle';
import type { MU } from '../../src/core/material-flow/material-flow-self';
import { resetDESMUCounter } from '../../src/plugins/des/rv-des-mu';
import { runnerFixture, lineFixture } from './runner-fixture';
import { stationWorld } from './mu-data-des-station-fixture';
import { slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import type { MUDataDESStations } from '../../src/features/mu-data-des-stations';
import { registerMaterialFlow } from '../../src/core/material-flow/registry';
import { flow, transferFixture } from './phase2-transfer-fixture';

type Fixture = ReturnType<typeof runnerFixture>;
type Entry = { kind: 'A' | 'D' | 'R'; comp: string; mu: number; gen: number; t: number };

/** Registers the two listeners (and a retirement witness) on the runner's own facade. */
function watch(fx: Fixture, owner = '#arrival/Test') {
  const names = (key: string | null): string =>
    fx.components.find(c => c.desId === key)?.node.name ?? `?${key}`;
  const log: Entry[] = [];
  const raw: MuArrival[] = [];
  const offs = [
    fx.runner.simEvents.onMuArrived!(owner, (e: MuArrival) => { raw.push(e); log.push({ kind: 'A', comp: names(e.componentKey), mu: e.id, gen: e.generation, t: e.t }); }),
    fx.runner.simEvents.onMuDeparted!(owner, (e: MuArrival) => { log.push({ kind: 'D', comp: names(e.componentKey), mu: e.id, gen: e.generation, t: e.t }); }),
    fx.runner.simEvents.onMuRetired!(owner, e => { log.push({ kind: 'R', comp: '-', mu: e.id, gen: e.generation, t: fx.manager.currentTime }); }),
  ];
  const traces = (): string[] => {
    const per = new Map<string, string[]>();
    for (const e of log) {
      const k = `${e.mu}:${e.gen}`; const l = per.get(k) ?? [];
      l.push(e.kind === 'R' ? 'R' : `${e.kind}:${e.comp}`); per.set(k, l);
    }
    return [...per.values()].map(l => l.join(' '));
  };
  const count = (kind: 'A' | 'D', comp?: string) => log.filter(e => e.kind === kind && (!comp || e.comp === comp)).length;
  /** Every (component, MU) visit: exactly one arrival, at most one departure, arrival first. */
  const visits = () => {
    const m = new Map<string, string>();
    for (const e of log) if (e.kind !== 'R') m.set(`${e.comp}|${e.mu}:${e.gen}`, (m.get(`${e.comp}|${e.mu}:${e.gen}`) ?? '') + e.kind);
    return m;
  };
  return { log, raw, offs, traces, count, visits };
}

function expectOncePerVisit(w: ReturnType<typeof watch>, label: string): void {
  for (const [k, v] of w.visits()) expect(['A', 'AD'], `${label} ${k}`).toContain(v);
}

let nextRun = 0;
void nextRun;

/** Source -> Station -> Sink; the listeners are registered BEFORE start (the first MU spawns inside it). */
function stationLine(pt: number, interval: number, count: number) {
  resetDESMUCounter();
  const scene = new Scene();
  for (const [name, type, props] of [
    ['Source', 'Source', { Interval: interval, LimitNumber: true, MaxNumberMUs: count }],
    ['Station', 'Station', { ProcessingTime: pt }],
    ['Sink', 'Sink', {}],
  ] as const) {
    const node = new Object3D(); node.name = name; node.userData.realvirtual = { [type]: props }; scene.add(node);
  }
  const fx = runnerFixture(scene);
  const [src, st, snk] = ['Source', 'Station', 'Sink'].map(n => fx.components.find(c => c.node.name === n)!);
  src.nextComponents = [st]; st.previousComponents = [src]; st.nextComponents = [snk]; snk.previousComponents = [st];
  fx.manager.statResetTime = 0;
  const w = watch(fx);
  fx.runner.start([], { root: scene, host: fx.host });
  const run = (until: number) => { let g = 0; while (fx.manager.currentTime < until && g++ < 100000) fx.manager.processAnimated(0.5); };
  return { ...fx, w, run, src, st, snk };
}

describe('D5b Station and Sink', () => {
  it('normal: one arrival and one departure per visit, sink reports both, retirement last', () => {
    const l = stationLine(5, 10, 3); l.run(60);
    expect(l.w.traces()).toEqual(Array(3).fill('A:Station D:Station A:Sink D:Sink R'));
    expect(l.w.count('A', 'Source')).toBe(0); expect(l.w.count('D', 'Source')).toBe(0);
    expectOncePerVisit(l.w, 'station');
  });

  it('refusal (station busy, source holds back): no arrival without an accept', () => {
    const l = stationLine(25, 1, 3); l.run(160);
    expectOncePerVisit(l.w, 'refusal');
    expect(l.w.traces()).toEqual(Array(3).fill('A:Station D:Station A:Sink D:Sink R'));
  });

  it('duration 0: the immediate hand-off into the sink is re-entrant and still reported once', () => {
    const l = stationLine(0, 10, 3); l.run(60);
    expect(l.w.traces()).toEqual(Array(3).fill('A:Station D:Station A:Sink D:Sink R'));
    expectOncePerVisit(l.w, 'zero');
  });

  it('delivers the component key, identity and time of the event', () => {
    const l = stationLine(5, 10, 1); l.run(30);
    expect(l.st.desId).toBeTruthy();
    expect(l.w.raw[0]).toMatchObject({ id: 0, generation: 0, componentKey: l.st.desId, t: 0 });
    expect(l.w.raw[1]).toMatchObject({ id: 0, generation: 0, componentKey: l.snk.desId, t: 5 });
    expect(l.w.log.find(e => e.kind === 'D' && e.comp === 'Station')!.t).toBe(5);
  });
});

type Subject = 'Conveyor' | 'ChainTransferUnit' | 'Turntable';

/** Source -> Subject -> Station(pt) -> Sink (or Subject -> Sink when `direct`), real scene binding. */
function transportWorld(type: Subject, stationPt: number, opts: { interval?: number; count?: number; direct?: boolean } = {}) {
  resetDESMUCounter();
  const scene = new Scene();
  const add = (name: string, kind: string, props = {}) => {
    const node = new Object3D(); node.name = name; node.userData.realvirtual = { [kind]: props }; scene.add(node); return node;
  };
  const src = add('Source', 'Source', { Interval: opts.interval ?? 1, LimitNumber: true, MaxNumberMUs: opts.count ?? 4 });
  src.position.z = -1;
  const subj = add('Subject', type, { StartPhase: 1250, TargetSpeed: 900 });
  const mesh = (n: string) => { const m = new Mesh(new BoxGeometry(1, 0.1, 1)); m.name = n; subj.add(m); };
  const obj = (n: string) => { const o = new Object3D(); o.name = n; subj.add(o); };
  if (type === 'ChainTransferUnit') { mesh('Transport-Z'); mesh('Transport-X'); obj('Drive-Lin-Y'); obj('Sensor'); }
  else { mesh('Transport-X'); obj('Sensor'); }
  if (type === 'Turntable') obj('Drive-Rot-Y');
  const next = opts.direct ? add('Sink', 'Sink') : add('Station', 'Station', { ProcessingTime: stationPt });
  next.position.z = 1;
  const sink = opts.direct ? next : add('Sink', 'Sink');
  if (!opts.direct) sink.position.z = 2;
  for (const [owner, name, z] of [[src, 'Snap-ZP-convroll', 0.5], [subj, 'Snap-ZN-convroll', -0.5],
    [subj, 'Snap-ZP-convroll', 0.5], [next, 'Snap-ZN-convroll', -0.5]] as const) {
    const s = new Object3D(); s.name = name; s.position.z = z; owner.add(s);
  }
  const fx = runnerFixture(scene);
  const names = opts.direct ? ['Source', 'Subject', 'Sink'] : ['Source', 'Subject', 'Station', 'Sink'];
  const line = names.map(n => fx.components.find(c => c.node.name === n)!);
  for (let i = 1; i < line.length; i++) { line[i - 1].nextComponents = [line[i]]; line[i].previousComponents = [line[i - 1]]; }
  const w = watch(fx);
  fx.runner.start([], { root: scene, host: fx.host });
  if (type !== 'Turntable') line[1].MaxCapacity = 10;
  return { ...fx, w, subject: line[1], runUntil(t: number) { let g = 0; while (fx.manager.currentTime < t && g++ < 100000) fx.manager.processAnimated(0.25); } };
}

for (const type of ['Conveyor', 'ChainTransferUnit', 'Turntable'] as const) {
  describe(`D5b ${type}`, () => {
    it('normal flow: one arrival per visit at the hook point, the departure after it', () => {
      const w = transportWorld(type, 0.5); w.runUntil(60);
      expect(w.w.traces()).toEqual(Array(4).fill('A:Subject D:Subject A:Station D:Station A:Sink D:Sink R'));
      expectOncePerVisit(w.w, type);
    });

    it('immediate hand-off into a sink (re-entrant): still one arrival and one departure each', () => {
      const w = transportWorld(type, 0, { direct: true, interval: 0.5, count: 4 }); w.runUntil(60);
      expect(w.w.traces()).toEqual(Array(4).fill('A:Subject D:Subject A:Sink D:Sink R'));
      expectOncePerVisit(w.w, type);
    });

    it('back-pressure (downstream station full): still one arrival per visit, never a second', () => {
      const w = transportWorld(type, 20, { interval: 0.5, count: 4 }); w.runUntil(120);
      expectOncePerVisit(w.w, type);
      for (const [, v] of w.w.visits()) expect(v.length).toBeLessThanOrEqual(2);
    });
  });
}

describe('D5b reservation batch and pose hand-over', () => {
  it('commit of two: holder departures then target arrivals after the commit; a rollback reports nothing', () => {
    let calls = 0, rejectSecond = true; const seenInAccept: number[] = [];
    const f = transferFixture([{ type: flow(), props: { MaxCapacity: 4 } },
      { type: flow({ des: { onAccept: () => { seenInAccept.push(w.log.length); calls++; return !(rejectSecond && calls === 2); } } }), props: { MaxCapacity: 4 } }]);
    const w = watch(f);
    const [holder, target] = f.parts;
    holder.MaxCapacity = 4; target.MaxCapacity = 4;
    const a = f.runner.createMU(), b = f.runner.createMU();
    expect(holder.acceptMU(a) && holder.acceptMU(b)).toBe(true);
    const base = w.log.length; expect(base).toBe(2);
    const res1 = holder.reserveDownstream(2);
    expect(res1.commitMany([a, b] as unknown as MU[])).toBe(false);
    expect(w.log.length, 'rollback reports nothing').toBe(base);
    rejectSecond = false;
    const res2 = holder.reserveDownstream(2);
    expect(res2.commitMany([a, b] as unknown as MU[])).toBe(true);
    expect(seenInAccept.slice(-2).every(i => i === base), 'reports come after the commit').toBe(true);
    expect(w.log.slice(base).map(e => `${e.kind}:${e.comp}:${e.mu}`)).toEqual(['D:Part0:0', 'A:Part1:0', 'D:Part0:1', 'A:Part1:1']);
  });

  it('a batch MU the target forwards in onAccept is reported when the forward really happens, once', () => {
    const f = transferFixture([{ type: flow(), props: { MaxCapacity: 4 } },
      { type: flow({ des: { onAccept: (self, mu) => { self.transfer(mu); return true; } } }), props: { MaxCapacity: 4 } },
      { type: flow(), props: { MaxCapacity: 4 } }]);
    const w = watch(f);
    const [holder, target, last] = f.parts;
    holder.MaxCapacity = 4; target.MaxCapacity = 4; last.MaxCapacity = 4;
    const a = f.runner.createMU();
    expect(holder.acceptMU(a)).toBe(true);
    expect(holder.reserveDownstream(1).commitMany([a] as unknown as MU[])).toBe(true);
    expect(w.traces()).toEqual(['A:Part0 D:Part0 A:Part1 D:Part1 A:Part2']);
  });

  it('pose hand-over refused after the owner released (rolled-back): no departure, no second arrival', () => {
    let refuse = true;
    const f = transferFixture([{ type: flow() }, { type: flow({ des: { acceptsPose: true, onAccept: () => !refuse } }) }]);
    const w = watch(f);
    const [owner, target] = f.parts;
    const mu = f.runner.createMU();
    expect(owner.acceptMU(mu)).toBe(true);
    const pose = { position: [0, 0, 0], rotation: [0, 0, 0, 1] } as never;
    expect(target.transferInWithPose(owner, mu, pose)).toEqual({ ok: false, reason: 'rolled-back', ownerKept: true });
    expect(w.log.map(e => `${e.kind}:${e.comp}`)).toEqual(['A:Part0']);
    refuse = false;
    expect(target.transferInWithPose(owner, mu, pose)).toEqual({ ok: true });
    expect(w.log.map(e => `${e.kind}:${e.comp}`)).toEqual(['A:Part0', 'D:Part0', 'A:Part1']);
  });
});

describe('D5b arrival point of a definition', () => {
  const hookType = (arrivalAt?: { hook: 'Arrival' | 'ProcessComplete'; state?: string; phase?: string }) => flow({
    des: { ...(arrivalAt ? { arrivalAt } : {}), onAccept: (self, mu) => { self.in(1, 'Arrival', mu); return true; }, onArrival: () => {} },
  });

  it('a declared hook point delivers the arrival at the hook, not at the accept', () => {
    const f = transferFixture([{ type: hookType({ hook: 'Arrival' }) }]);
    const w = watch(f); const mu = f.runner.createMU();
    expect(f.parts[0].acceptMU(mu)).toBe(true);
    expect(w.count('A')).toBe(0);
    f.advance(1);
    expect(w.log.map(e => `${e.kind}:${e.comp}@${e.t}`)).toEqual(['A:Part0@1']);
  });

  it('a declared point whose state or phase never matches delivers no arrival at all', () => {
    const f = transferFixture([{ type: hookType({ hook: 'Arrival', state: 'never-reached' }) }]);
    const w = watch(f); const mu = f.runner.createMU();
    expect(f.parts[0].acceptMU(mu)).toBe(true);
    f.advance(2);
    expect(w.count('A')).toBe(0);
  });

  it('a type without arrivalAt arrives at the accept (S2 accept types)', () => {
    const f = transferFixture([{ type: hookType() }]);
    const w = watch(f); const mu = f.runner.createMU();
    expect(f.parts[0].acceptMU(mu)).toBe(true);
    expect(w.count('A')).toBe(1);
  });
});

describe("D5b arrivalAt 'none'", () => {
  it('delivers neither an arrival nor a departure, at the accept, the hook or the release', () => {
    const none = flow({ des: { arrivalAt: 'none', onAccept: (self, mu) => { self.in(1, 'Arrival', mu); return true; }, onArrival: () => {} } });
    const f = transferFixture([{ type: none }, { type: flow() }]);
    const w = watch(f); const mu = f.runner.createMU();
    expect(f.parts[0].acceptMU(mu)).toBe(true);
    f.advance(2);
    expect(w.log).toEqual([]);
    f.parts[0].transferMU(mu);
    // The next component (no declaration) still reports its own arrival; the 'none' type reports no departure.
    expect(w.log.map(e => `${e.kind}:${e.comp}`)).toEqual(['A:Part1']);
  });
});

describe('D5b silence and release', () => {
  afterEach(() => { resetDESMUCounter(); });

  it('restore is silent and delivery resumes afterwards', () => {
    const l = lineFixture({ stationProcessTime: 5, interArrivalTime: 10 });
    const log: string[] = [];
    l.runner.simEvents.onMuArrived!('#s/R', e => { log.push(`A${e.id}`); });
    l.runner.simEvents.onMuDeparted!('#s/R', e => { log.push(`D${e.id}`); });
    l.runUntil(12); const snap = l.snapshot();
    log.length = 0;
    l.restore(snap);
    expect(log).toEqual([]);
    l.runUntil(40);
    expect(log.length).toBeGreaterThan(0);
  });

  it('reset is silent, then the new run delivers', () => {
    const l = lineFixture({ stationProcessTime: 5, interArrivalTime: 10 });
    const log: string[] = [];
    l.runner.simEvents.onMuArrived!('#s/R', e => { log.push(`A${e.id}`); });
    l.runner.simEvents.onMuDeparted!('#s/R', e => { log.push(`D${e.id}`); });
    l.runUntil(12); log.length = 0;
    l.runner.reset();
    // Nothing of the old run (no departure while the held part is cleared); the new run's first part
    // arrives at the station at t = 0 inside the reset itself.
    expect(log.filter(e => e.startsWith('D'))).toEqual([]);
    expect(log.length).toBeLessThanOrEqual(1);
    l.runUntil(20);
    expect(log.filter(e => e.startsWith('D')).length).toBeGreaterThan(0);
  });

  it('dispose is silent and removes the subscriptions', () => {
    const l = lineFixture({ stationProcessTime: 5, interArrivalTime: 10 });
    const log: string[] = [];
    l.runner.simEvents.onMuArrived!('#s/R', e => { log.push(`A${e.id}`); });
    l.runner.simEvents.onMuDeparted!('#s/R', e => { log.push(`D${e.id}`); });
    l.runUntil(12); log.length = 0;
    l.runner.dispose();
    expect(log).toEqual([]);
    l.runner.start([], { root: l.scene, host: l.host });
    l.runUntil(40);
    expect(log).toEqual([]);
  });

  it('both unsubscribe handles are idempotent', () => {
    const l = lineFixture({ stationProcessTime: 5, interArrivalTime: 10 });
    let n = 0;
    const a = l.runner.simEvents.onMuArrived!('#s/H', () => { n++; });
    const d = l.runner.simEvents.onMuDeparted!('#s/H', () => { n++; });
    a(); a(); d(); d();
    l.runUntil(40);
    expect(n).toBe(0);
  });
});


function stationWrites(w: Awaited<ReturnType<typeof stationWorld>>): number[] {
  const writes: number[] = [];
  w.own(w.store.onDocumentChange(change => {
    if (change.writer.startsWith('component:MUDataWriter:')) writes.push(change.id);
  }));
  return writes;
}

describe('D5b arrivals with real MU-data station results', () => {
  it.each(['Station', 'Station-zero', 'Conveyor', 'ChainTransferUnit', 'Turntable', 'Storage', 'PathTransport'] as const)(
    'reads and writes the arrived MU after immediate departure from %s', async kind => {
      const w = await stationWorld({ kind: kind === 'Station-zero' ? 'Station' : kind,
        processingTime: kind === 'Station-zero' ? 0 : .1, props: { TargetSpeed: 900, StartPhase: 1250, speed: 1000, capacity: 10 } });
      w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
      const writer = w.writer(), reader = w.reader(); w.start(); const writes = stationWrites(w);
      const mu = w.mu(37); w.subject.acceptMU(mu);
      if (kind === 'Storage') expect(w.subject.transferMU(mu)).toBe('moved');
      if (['Conveyor', 'ChainTransferUnit', 'Turntable', 'PathTransport'].includes(kind)) expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
      w.flush(100); expect(writes).toEqual([mu.id]);
      expect(w.store.get(mu.id, 'value', mu.generation)).toBe(9);
      expect(writer.captureStationState().counter).toBe(1);
      expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
      expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true);
      expect(slotFeedbackValue(reader, 'DataInt')).toBe(9);
    });

  it.each([.2, .1])('classifies departure at .1 against reader deadline %s', async ReadTime => {
    const w = await stationWorld({ processingTime: .1 });
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    const reader = w.reader({ ReadTime }), writer = w.writer(); w.start(); const writes = stationWrites(w);
    const mu = w.mu(); w.subject.acceptMU(mu); w.flush(.2); expect(writes).toEqual([mu.id]);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    expect(slotFeedbackValue(reader, 'ReadOK')).toBe(ReadTime === .1);
    expect(slotFeedbackValue(reader, 'NoRead')).toBe(ReadTime > .1);
    expect(w.store.get(mu.id, 'value')).toBe(9); expect(writer.captureStationState().counter).toBe(1);
  });

  it.each([0, .2])('starts a Conveyor read only at its output, with ReadTime=%s', async ReadTime => {
    const w = await stationWorld({ kind: 'Conveyor', props: { TargetSpeed: 900 } });
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    const reader = w.reader({ ReadTime }), writer = w.writer(); w.start(); const writes = stationWrites(w);
    let arrival: number | undefined;
    const off = w.runner.simEvents.onMuArrived!('test.conveyor', e => { if (e.componentKey === w.subject.desId) arrival = e.t; });
    w.own(off); const mu = w.mu(); w.subject.acceptMU(mu); w.flush(0);
    expect(arrival).toBeUndefined(); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
    w.flush(100); expect(writes).toEqual([mu.id]); expect(arrival).toBeGreaterThan(0);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1); expect(slotFeedbackValue(reader, 'ReadOK')).toBe(ReadTime === 0);
    expect(slotFeedbackValue(reader, 'NoRead')).toBe(ReadTime > 0);
    expect(w.store.get(mu.id, 'value')).toBe(9); expect(writer.captureStationState().counter).toBe(1);
  });

  it('leaves reader and writer untouched when onAccept refuses the MU', async () => {
    const rejected = flow({ des: { onAccept: () => false } }); registerMaterialFlow(rejected);
    const w = await stationWorld({ kind: rejected.type }), reader = w.reader(), writer = w.writer(); w.start(); const writes = stationWrites(w);
    const mu = w.mu(17); expect(w.subject.acceptMU(mu)).toBe(false); w.flush(); expect(writes).toEqual([]);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0); expect(slotFeedbackValue(writer, 'Written')).toBe(false);
    expect(writer.captureStationState().counter).toBe(1); expect(w.store.get(mu.id, 'value')).toBe(17);
  });

  it.each(['reservation', 'pose'] as const)('does no station work on a %s rollback, then evaluates the committed arrival', async mode => {
    let refuse = true, accepts = 0;
    const target = flow({ schema: { MaxCapacity: { type: 'number', integer: true, default: 4, min: 1 } },
      des: { acceptsPose: true, onAccept: () => { accepts++; return !refuse; } } }); registerMaterialFlow(target);
    const w = await stationWorld({ secondKind: target.type });
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    const reader = w.reader({}, w.other), writer = w.writer({}, w.other); w.start(); const writes = stationWrites(w);
    const mu = w.mu(17); expect(w.subject.acceptMU(mu)).toBe(true);
    const batch = [mu];
    if (mode === 'reservation') { const second = w.mu(23); expect(w.subject.acceptMU(second)).toBe(true); batch.push(second); }
    w.flush();
    expect(w.second.MaxCapacity).toBeGreaterThanOrEqual(batch.length);
    const initialReader = reader.captureStationState(), initialWriter = writer.captureStationState();
    const pose = { position: [0, 0, 0], rotation: [0, 0, 0, 1] } as never;
    const transfer = () => mode === 'reservation' ? w.subject.reserveDownstream(batch.length).commitMany(batch as unknown as MU[])
      : w.second.transferInWithPose(w.subject, mu, pose).ok;
    expect(transfer()).toBe(false); w.flush(); expect(writes).toEqual([]);
    expect(accepts).toBe(1); expect(w.subject.heldMUs).toHaveLength(batch.length);
    expect(w.subject.heldMUs.map(item => item.id).sort((a, b) => a - b)).toEqual(batch.map(item => item.id).sort((a, b) => a - b));
    expect(w.second.heldMUs).toEqual([]);
    expect(reader.captureStationState()).toEqual(initialReader); expect(writer.captureStationState()).toEqual(initialWriter);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0); expect(writer.captureStationState().counter).toBe(1);
    expect(w.store.get(mu.id, 'value')).toBe(17);
    // commitReservationBatch flushes arrivals in batch order; station evaluation preserves that order.
    refuse = false; expect(transfer()).toBe(true); w.flush(); expect(writes).toEqual(batch.map(item => item.id));
    expect(accepts).toBe(1 + batch.length);
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(batch.length); expect(slotFeedbackValue(reader, 'DataInt')).toBe(9);
    expect(slotFeedbackValue(writer, 'Written')).toBe(true);
    expect(batch.map(item => w.store.get(item.id, 'value'))).toEqual(batch.map(() => 9));
  });

  it('orders the first writer before the second reader through two zero-duration stations', async () => {
    const w = await stationWorld({ processingTime: 0, secondProcessingTime: 0 });
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject];
    const writer = w.writer(), reader = w.reader({}, w.other); w.start(); const writes = stationWrites(w);
    const mu = w.mu(17); w.at(0, () => w.subject.acceptMU(mu)); w.flush(); expect(writes).toEqual([mu.id]);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(9); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    expect(writer.captureStationState().counter).toBe(1);
  });

  it('reports the departure and downstream arrival before the outer zero-duration station arrival', async () => {
    const w = await stationWorld({ processingTime: 0, secondProcessingTime: 0 });
    w.subject.nextComponents = [w.second]; w.second.previousComponents = [w.subject]; w.start();
    const observed = watch(w); observed.offs.forEach(off => w.own(off));
    const mu = w.mu(17); w.at(0, () => expect(w.subject.acceptMU(mu)).toBe(true)); w.flush();
    expect(observed.log).toEqual([
      { kind: 'D', comp: 'Subject', mu: mu.id, gen: mu.generation, t: 0 },
      { kind: 'A', comp: 'Other', mu: mu.id, gen: mu.generation, t: 0 },
      { kind: 'A', comp: 'Subject', mu: mu.id, gen: mu.generation, t: 0 },
    ]);
  });

  it('signal-triggers the oldest Storage presence after simultaneous arrivals', async () => {
    const w = await stationWorld({ kind: 'Storage' }), trigger = w.signal('trigger', false, 'PLCOutputBool');
    const reader = w.reader({ TriggerOnEnter: false, Trigger: trigger });
    const writer = w.writer({ TriggerOnEnter: false, Trigger: trigger }); w.start(); const writes = stationWrites(w);
    const a = w.mu(17), b = w.mu(29); w.subject.acceptMU(a); w.subject.acceptMU(b); w.flush();
    w.signalStore.set('trigger', true, 0); w.flush(); expect(writes).toEqual([a.id]);
    expect(w.store.get(a.id, 'value')).toBe(9); expect(w.store.get(b.id, 'value')).toBe(29);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(9); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    expect(writer.captureStationState().counter).toBe(1);
  });

  it.each(['Station', 'Conveyor'] as const)('signal-triggers the oldest presence among simultaneous MUs on %s', async kind => {
    const w = await stationWorld({ kind, documents: true,
      props: { MaxCapacity: 2, PartLength: 250, PartGap: 0, TargetSpeed: 1000 } });
    const trigger = w.signal('trigger', false, 'PLCOutputBool');
    const reader = w.reader({ TriggerOnEnter: false, Trigger: trigger });
    w.writer({ Source: 'Counter', CounterStart: 50, TriggerOnEnter: false, Trigger: trigger }); w.start();
    // Keep both MUs present, including a conveyor follower parked behind its head.
    w.subject.nextComponents = []; w.second.previousComponents = [];
    expect(w.subject.MaxCapacity).toBe(kind === 'Station' ? 2 : 4);
    const arrivals: number[] = [];
    w.own(w.runner.simEvents.onMuArrived!('test.simultaneous', event => {
      if (event.componentKey === w.subject.desId) arrivals.push(event.id);
    }));
    const a = w.mu(17), b = w.mu(29);
    expect(w.subject.acceptMU(a)).toBe(true); expect(w.subject.acceptMU(b)).toBe(true);
    w.flush(100); expect(arrivals).toHaveLength(2); expect(new Set(arrivals)).toEqual(new Set([a.id, b.id]));
    expect(slotFeedbackValue(reader, 'ReadCount')).toBe(0);
    const host = Reflect.get(reader, 'host') as MUDataDESStations, saved = host.captureSnapshot()!;
    for (const station of saved.stations) {
      expect(station.occupants.map(p => p.id)).toEqual(arrivals);
      expect(station.occupants[0].arrivalSeq).toBeLessThan(station.occupants[1].arrivalSeq);
    }
    const writes = stationWrites(w); w.signalStore.set('trigger', true, 0); w.flush();
    expect(writes).toEqual([arrivals[0]]); expect(w.store.get(arrivals[0], 'value')).toBe(50);
    expect(w.store.get(arrivals[1], 'value')).toBe(arrivals[1] === a.id ? 17 : 29);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(50); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    w.snapshot();
  });

  it('reads the retired Sink document and skips writing in the same event', async () => {
    const w = await stationWorld({ kind: 'Sink' }), reader = w.reader(), writer = w.writer(); w.start(); const writes = stationWrites(w);
    w.at(0, () => w.subject.acceptMU(w.mu(41))); w.flush(); expect(writes).toEqual([]);
    expect(w.manager.getMU(0)).toBeNull(); expect(slotFeedbackValue(reader, 'ReadOK')).toBe(true);
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(41); expect(slotFeedbackValue(reader, 'ReadCount')).toBe(1);
    expect(writer.captureStationState().counter).toBe(1); expect(slotFeedbackValue(writer, 'Written')).toBe(false);
  });
});
