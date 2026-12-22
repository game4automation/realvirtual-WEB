// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { testAddressRegistry } from '../helpers/test-address-registry';

/**
 * conveyor-des-capacity.test.ts — the DES capacity of a Conveyor follows its belt.
 *
 * capacity = floor(belt length / (PartLength + PartGap)), at least 1. A 3 m belt
 * with 1.2 m parts holds two: they queue one behind the other, are handed on in
 * order (FIFO), and the ones behind move up when the head leaves. A belt that
 * holds one part behaves exactly as before.
 *
 * Line under test: Source → Conveyor_1 → Conveyor_2 → Sink, bound through the
 * real scene binding (schema defaults seeded from rv_extras). The line end is
 * blocked by stopping Conveyor_2 (`Flow.Run` = false). Bounded by sim time and
 * events, never wall clock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene, Vector3 } from 'three';
import { DESRunner } from '@rv/plugins/des/des-runner';
import { _resetDesHookCache } from '@rv/plugins/des/des-hook-adapter';
import { resetDESMUCounter } from '@rv/plugins/des/rv-des-mu';
import Source from '../../src/behaviors/Source';
import Sink from '../../src/behaviors/Sink';
import { ConveyorFlow } from '../../src/behaviors/Conveyor';
import { presetMuBugSize } from '../../src/behaviors/_shared/mu-reference';
import {
  _resetMaterialFlowRegistry,
  getMaterialFlow,
  registerMaterialFlow,
} from '../../src/core/material-flow/registry';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import type { MU } from '../../src/core/material-flow/material-flow-self';
import type { BindContextHost } from '../../src/core/behavior-runtime';
import { EventEmitter } from '../../src/core/rv-events';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';
import { SignalStore } from '../../src/core/engine/rv-signal-store';

void Source; void Sink;

const MAX_EVENTS = 20_000;
const RUN_2 = 'Conveyor_2.Flow.Run';
/** Belt speed of every conveyor in the line (mm/s). */
const SPEED = 500;

const DEFS: MaterialFlowDefinition[] = [
  getMaterialFlow('Source')!,
  getMaterialFlow('Sink')!,
  ConveyorFlow as unknown as MaterialFlowDefinition,
];

function resetWorld(): void {
  _resetMaterialFlowRegistry();
  for (const d of DEFS) registerMaterialFlow(d);
  _resetDesHookCache();
  resetDESMUCounter();
}

interface LineOptions {
  /** Belt length of both conveyors in metres. */
  length: number;
  /** rv_extras of the Conveyor component (PartLength / PartGap overrides). */
  conveyor?: Record<string, unknown>;
}

/** Source → Conveyor_1 → Conveyor_2 → Sink along +X; Conveyor_1 starts at x = 0. */
function line(o: LineOptions): { scene: Scene; host: BindContextHost; store: SignalStore } {
  const L = o.length;
  const scene = new Scene();
  const drives: BindContextHost['drives'] = [];
  const add = (name: string, payload: Record<string, unknown>, x: number): Object3D => {
    const root = new Object3D();
    root.name = name;
    root.userData.realvirtual = { ...payload, LayoutObject: { Name: name } };
    root.position.set(x, 0, 0);
    scene.add(root);
    return root;
  };
  const snapAt = (parent: Object3D, name: string, x: number): void => {
    const s = new Object3D(); s.name = name; s.position.set(x, 0, 0); parent.add(s);
  };
  const conveyor = (name: string, centre: number): void => {
    // The product default is PartLength 0 (one pallet per belt, zone control); these tests exercise the
    // queue, so the rig switches it on with the pallet length unless a test sets its own value.
    const root = add(name, { Conveyor: { PartLength: 1200, ...(o.conveyor ?? {}) } }, centre);
    const belt = new Mesh(new BoxGeometry(L, 0.1, 0.4));
    belt.name = 'Transport-X';
    root.add(belt);
    const sensor = new Object3D(); sensor.name = 'Sensor'; root.add(sensor);
    snapAt(root, 'Snap-XN-convroll', -L / 2);
    snapAt(root, 'Snap-XP-convroll', L / 2);
    drives.push({ name: 'Transport-X', node: belt, TargetSpeed: SPEED });
  };
  const src = add('Source_1', { Source: { Interval: 2, AutomaticGeneration: true } }, -0.25);
  const body = new Mesh(new BoxGeometry(0.3, 0.05, 0.3)); body.name = 'SourceBody'; src.add(body);
  snapAt(src, 'Snap-XP-convroll', 0.25);
  conveyor('Conveyor_1', L / 2);
  conveyor('Conveyor_2', L + L / 2);
  const snk = add('Sink_1', { Sink: {} }, 2 * L + 0.25);
  const sbody = new Mesh(new BoxGeometry(0.4, 0.4, 0.4)); sbody.name = 'SinkBody'; snk.add(sbody);
  snapAt(snk, 'Snap-XN-convroll', -0.25);
  let i = 0;
  scene.traverse((n) => { n.uuid = `00000000-0000-4000-8000-${String(i++).padStart(12, '0')}`; });
  scene.updateMatrixWorld(true);
  const events = new EventEmitter<Record<string, unknown>>();
  const store = new SignalStore();
  const host = {
    signalStore: store,
    on: (e: string, cb: (...args: unknown[]) => void) => events.on(e, cb as never),
    contextMenu: new ContextMenuStore(),
    drives,
    registry: null, desAddresses: testAddressRegistry(scene),
    getPlugin: () => undefined,
  } as unknown as BindContextHost;
  return { scene, host, store };
}

interface ConveyorView {
  blockedMUs: MU[];
  transitMUs: Map<number, number>;
  lane?: Array<{ mu: MU; from: number; t0: number; to: number }>;
}

interface Rig {
  runner: DESRunner;
  store: SignalStore;
  /** Parts on a component (the adapter's load). */
  load(name: string): number;
  local(name: string): ConveyorView;
  capacity(name: string): number;
  sunk(): number;
  /**
   * The parts the sink took, in order: MU id, creation number and sim time. MU
   * ids are reused once a part is consumed, so the order of creation is `seq`.
   */
  delivered: Array<{ id: number; seq: number; t: number }>;
  now(): number;
  run(t: number): void;
}

/** `partSize` presets every spawned part's size in metres ([x, y, z], z = along the flow). */
function rig(o: LineOptions & { partSize?: [number, number, number]; logDeliveries?: boolean }): Rig {
  const l = line(o);
  const runner = new DESRunner({ subMode: 'fastforward', durationSeconds: 10_000, masterSeed: 7 });
  const seqOf = new Map<object, number>();
  let created = 0;
  const create = runner.createMU.bind(runner);
  (runner as unknown as { createMU: typeof runner.createMU }).createMU = ((...a: Parameters<typeof runner.createMU>) => {
    const mu = create(...a);
    seqOf.set(mu, created++);
    if (o.partSize) presetMuBugSize(mu as unknown as MU, o.partSize);
    return mu;
  }) as typeof runner.createMU;
  runner.start([...DEFS], { root: l.scene, host: l.host });
  const inst = (name: string) => runner.liveInstances.find((x) => x.self.root.name === name)!;
  const mgr = runner.getManager();
  const delivered: Array<{ id: number; seq: number; t: number }> = [];
  if (o.logDeliveries !== false) {
    const sink = inst('Sink_1').adapter as unknown as { acceptMU: (m: { id: number }) => boolean };
    const accept = sink.acceptMU.bind(sink);
    sink.acceptMU = (m) => {
      delivered.push({ id: m.id, seq: seqOf.get(m) ?? -1, t: mgr.currentTime });
      return accept(m);
    };
  }
  return {
    runner,
    store: l.store,
    load: (name) => inst(name).adapter.currentLoad,
    local: (name) => inst(name).self.local as unknown as ConveyorView,
    capacity: (name) => runner.componentStates().find((c) => c.name === name)!.maxCapacity,
    sunk: () => (inst('Sink_1').adapter as unknown as { totalProcessed: number }).totalProcessed,
    delivered,
    now: () => mgr.currentTime,
    run: (t) => { mgr.processUpTo(t, MAX_EVENTS); },
  };
}

const ids = (mus: MU[]): number[] => mus.map((m) => m.id);

let infoSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetWorld();
  infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => { infoSpy.mockRestore(); });

describe('Conveyor DES capacity follows belt length and part length', () => {
  it('two 3 m conveyors in front of a blocked end hold 4 parts of 1.2 m, not 2', () => {
    const r = rig({ length: 3 });
    r.store.set(RUN_2, false);                 // the line end is blocked
    r.run(120);
    expect(r.sunk(), 'nothing passes the stopped belt').toBe(0);
    expect(r.load('Conveyor_1') + r.load('Conveyor_2'), 'parts held in front of the blocked end').toBe(4);
    expect(r.load('Conveyor_2')).toBe(2);
    expect(r.load('Conveyor_1')).toBe(2);
    r.runner.dispose();
  });

  it('des.components reports the derived capacity (3 m belt, 1.2 m part → 2)', () => {
    const r = rig({ length: 3 });
    expect(r.capacity('Conveyor_1')).toBe(2);
    expect(r.capacity('Conveyor_2')).toBe(2);
    r.runner.dispose();

    resetWorld();
    // PartLength / PartGap are properties in mm: floor(3000 / (600 + 50)) = 4.
    const small = rig({ length: 3, conveyor: { PartLength: 600 } });
    expect(small.capacity('Conveyor_1')).toBe(4);
    small.runner.dispose();

    resetWorld();
    // floor(3000 / (1200 + 400)) = 1.
    const wide = rig({ length: 3, conveyor: { PartGap: 400 } });
    expect(wide.capacity('Conveyor_1')).toBe(1);
    wide.runner.dispose();
  });

  it('a conveyor shorter than one part has capacity 1', () => {
    const r = rig({ length: 1 });
    expect(r.capacity('Conveyor_1')).toBe(1);
    r.store.set(RUN_2, false);
    r.run(60);
    expect(r.load('Conveyor_1')).toBe(1);
    expect(r.load('Conveyor_2')).toBe(1);
    r.runner.dispose();
  });

  it('capacity 1 keeps the timing of the single-zone model', () => {
    // 1 m belts at 500 mm/s: 2 s per belt, one part per belt, the source refills
    // the moment the first belt is free → one delivery every 2 s from t = 4 s.
    const r = rig({ length: 1 });
    r.run(13);
    expect(r.delivered.map((d) => d.t)).toEqual([4, 6, 8, 10, 12]);
    expect(r.delivered.map((d) => d.seq)).toEqual([0, 1, 2, 3, 4]);
    r.runner.dispose();

    resetWorld();
    // PartLength 0 switches the accumulation off: a 3 m belt is one zone again
    // (6 s per belt → deliveries every 6 s from t = 12 s).
    const off = rig({ length: 3, conveyor: { PartLength: 0 } });
    expect(off.capacity('Conveyor_1')).toBe(1);
    off.run(31);
    expect(off.delivered.map((d) => d.t)).toEqual([12, 18, 24, 30]);
    off.runner.dispose();
  });

  it('queued parts stand one behind the other: the second stops one part length plus the gap behind the first', () => {
    const r = rig({ length: 3 });
    r.store.set(RUN_2, false);
    r.run(120);
    const c2 = r.local('Conveyor_2');
    expect(c2.blockedMUs.length, 'both parts are parked').toBe(2);
    expect(c2.transitMUs.size).toBe(0);
    // Leading-edge positions along the belt (m): the head at the exit (3.0),
    // the follower 1200 mm + 50 mm behind it.
    expect(c2.lane!.map((e) => e.mu.id)).toEqual(ids(c2.blockedMUs));
    expect(c2.lane![0].to).toBeCloseTo(3.0, 6);
    expect(c2.lane![1].to).toBeCloseTo(1.75, 6);
    const c1 = r.local('Conveyor_1');
    expect(c1.lane![0].to).toBeCloseTo(3.0, 6);
    expect(c1.lane![1].to).toBeCloseTo(1.75, 6);
    r.runner.dispose();
  });

  it('the stop position follows the real part length when the part knows it', () => {
    // 0.6 m parts on a 3 m belt set up for 0.6 m parts: 4 slots, 650 mm apart.
    const r = rig({ length: 3, conveyor: { PartLength: 600 }, partSize: [0.4, 0.1, 0.6] });
    r.store.set(RUN_2, false);
    r.run(200);
    expect(r.load('Conveyor_2')).toBe(4);
    const slots = r.local('Conveyor_2').lane!.map((e) => e.to);
    expect(slots[0]).toBeCloseTo(3.0, 6);
    expect(slots[1]).toBeCloseTo(2.35, 6);
    expect(slots[2]).toBeCloseTo(1.7, 6);
    expect(slots[3]).toBeCloseTo(1.05, 6);
    r.runner.dispose();

    resetWorld();
    // Parts longer than PartLength: the count says 2, but two 2 m parts do not
    // fit on 3 m — the belt takes one.
    const long = rig({ length: 3, partSize: [0.8, 0.1, 2.0] });
    long.store.set(RUN_2, false);
    long.run(120);
    expect(long.capacity('Conveyor_2')).toBe(2);
    expect(long.load('Conveyor_2')).toBe(1);
    expect(long.load('Conveyor_1')).toBe(1);
    long.runner.dispose();
  });

  it('release is FIFO and the parts behind move up at belt speed', () => {
    const r = rig({ length: 3 });
    r.store.set(RUN_2, false);
    r.run(120);
    const parked = [...ids(r.local('Conveyor_2').blockedMUs), ...ids(r.local('Conveyor_1').blockedMUs)];
    expect(parked.length).toBe(4);
    const follower = r.local('Conveyor_2').blockedMUs[1];

    r.store.set(RUN_2, true);                  // t = 120 s: the end opens
    expect(r.delivered.map((d) => d.id), 'only the head leaves at once').toEqual([parked[0]]);
    expect(r.local('Conveyor_2').blockedMUs.length, 'the follower is moving up, not parked').toBe(0);

    // The follower's position tween runs from its slot (1.75 m) to the exit (3.0 m)
    // in 2.5 s. Conveyor_2 starts at world x = 3 m; a part without a size rides
    // with its origin at the leading edge.
    const p = new Vector3();
    const tweens = r.runner.getTweenRegistry();
    expect(tweens.positionForMu(follower.id, 120, p)).toBe(true);
    expect(p.x).toBeCloseTo(3 + 1.75, 6);
    expect(tweens.positionForMu(follower.id, 121.25, p)).toBe(true);
    expect(p.x).toBeCloseTo(3 + 2.375, 6);

    r.run(200);
    // The four parked parts arrive first, in the order they stood in the line;
    // every later part follows in the order it was made.
    expect(r.delivered.slice(0, 4).map((d) => d.id)).toEqual(parked);
    const order = r.delivered.map((d) => d.seq);
    expect(order).toEqual(order.map((_, i) => i));
    // Head at once; its follower after one slot pitch (1.25 m → 2.5 s); the two
    // parts of Conveyor_1 after a full 3 m belt each (6 s), 2.5 s apart.
    const t = r.delivered.slice(0, 4).map((d) => d.t);
    expect(t[0]).toBeCloseTo(120, 6);
    expect(t[1]).toBeCloseTo(122.5, 6);
    expect(t[2]).toBeCloseTo(126, 6);
    expect(t[3]).toBeCloseTo(128.5, 6);
    r.runner.dispose();
  });

  it('a Run edge with two parked parts releases them once each; reset starts clean', () => {
    const r = rig({ length: 3 });
    r.store.set(RUN_2, false);
    r.run(120);
    expect(r.local('Conveyor_2').blockedMUs.length).toBe(2);

    r.runner.reset();
    // The restarted source puts its first part on Conveyor_1 at once.
    expect(r.load('Conveyor_2'), 'reset empties the belts').toBe(0);
    expect(r.load('Conveyor_1')).toBeLessThanOrEqual(1);
    expect(r.local('Conveyor_1').blockedMUs.length).toBe(0);
    expect(r.local('Conveyor_2').blockedMUs.length).toBe(0);
    expect(r.local('Conveyor_2').lane!.length).toBe(0);
    expect(r.capacity('Conveyor_2'), 'the capacity survives a reset').toBe(2);

    r.delivered.length = 0;
    r.store.set(RUN_2, false);
    r.run(120);
    expect(r.load('Conveyor_1') + r.load('Conveyor_2')).toBe(4);
    const parked = ids(r.local('Conveyor_2').blockedMUs);
    expect(parked.length).toBe(2);

    r.store.set(RUN_2, true);
    r.store.set(RUN_2, true);                  // same value: no second wake
    expect(r.delivered.map((d) => d.id)).toEqual([parked[0]]);
    r.store.set(RUN_2, false);                 // stop again before the follower arrives
    r.run(130);
    expect(ids(r.local('Conveyor_2').blockedMUs)[0], 'the follower now stands at the exit').toBe(parked[1]);
    expect(r.delivered.length).toBe(1);
    r.store.set(RUN_2, true);
    expect(r.delivered.map((d) => d.id)).toEqual(parked);
    r.run(200);
    // Creation numbers continue across the reset: delivered without a gap and in
    // order means no part was lost, duplicated or overtaken.
    const order = r.delivered.map((d) => d.seq);
    expect(order.length).toBeGreaterThan(4);
    expect(order).toEqual(order.map((_, i) => order[0] + i));
    r.runner.dispose();
  });

  it('re-reading the component properties with two parts on the belt keeps the capacity', () => {
    // The planning parameters re-seed every component from its rv_extras while the
    // run still holds its parts; the derived capacity must survive that.
    const r = rig({ length: 3 });
    r.store.set(RUN_2, false);
    r.run(120);
    expect(r.load('Conveyor_2')).toBe(2);
    expect(() => r.runner.reconfigureFromExtras()).not.toThrow();
    expect(r.capacity('Conveyor_2')).toBe(2);
    r.runner.reset();
    expect(r.capacity('Conveyor_2')).toBe(2);
    r.runner.dispose();
  });

  it('a snapshot taken while parts queue and move up continues like the uninterrupted run', () => {
    const sample = (r: Rig, from: number, to: number): number[] => {
      const out: number[] = [];
      for (let t = from; t <= to; t += 0.5) { r.run(t); out.push(r.sunk()); }
      return out;
    };
    const reference = rig({ length: 3, logDeliveries: false });
    reference.store.set(RUN_2, false);
    reference.run(120);
    reference.store.set(RUN_2, true);
    reference.run(121);
    const expected = sample(reference, 121, 160);
    reference.runner.dispose();

    resetWorld();
    const r = rig({ length: 3, logDeliveries: false });
    r.store.set(RUN_2, false);
    r.run(120);
    r.store.set(RUN_2, true);
    r.run(121);                                // parts are moving up between slots
    const snap = r.runner.fullSnapshot();
    r.run(140);
    r.runner.restoreFull(snap);
    expect(sample(r, 121, 160)).toEqual(expected);
    r.runner.dispose();
  });
});
