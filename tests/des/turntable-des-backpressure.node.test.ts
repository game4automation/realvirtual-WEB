// SPDX-License-Identifier: AGPL-3.0-only
// Turntable DES back-pressure (plan-2464 F2): behind a Station / full Conveyor the turntable
// must HOLD (state 'holding') and discharge when the output frees - never stall, lose or
// duplicate an MU. Real DES runs on synthetic scenes (no customer data).
import '../../src/behaviors/Turntable';
import '../../src/behaviors/Conveyor';
import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene } from 'three';
import { resetDESMUCounter } from '../../src/plugins/des/rv-des-mu';
import { runnerFixture } from './runner-fixture';

type Snap = [string, number, number];
interface NodeSpec { name: string; kind: string; x?: number; z: number; props?: Record<string, unknown>; snaps: Snap[] }

/** Build a scene from specs; links = [from, to] by node name; returns runner + a stepper. */
function world(specs: NodeSpec[], links: Array<[string, string]>, count: number) {
  resetDESMUCounter();
  const scene = new Scene();
  for (const s of specs) {
    const node = new Object3D(); node.name = s.name; node.position.set(s.x ?? 0, 0, s.z);
    const props = s.kind === 'Source' ? { Interval: 0.5, LimitNumber: true, MaxNumberMUs: count, ...s.props } : { ...s.props };
    node.userData.realvirtual = { [s.kind]: props };
    if (s.kind === 'Turntable' || s.kind === 'Conveyor') {
      const m = new Mesh(new BoxGeometry(1, 0.1, 1)); m.name = s.kind === 'Turntable' ? 'Transport-X' : 'Transport-Z'; node.add(m);
      const o = new Object3D(); o.name = 'Sensor'; node.add(o);
    }
    if (s.kind === 'Turntable') { const d = new Object3D(); d.name = 'Drive-Rot-Y'; node.add(d); }
    for (const [n, x, z] of s.snaps) { const sn = new Object3D(); sn.name = n; sn.position.set(x, 0, z); node.add(sn); }
    scene.add(node);
  }
  const f = runnerFixture(scene);
  const byName = (n: string) => f.components.find(c => c.node.name === n)!;
  for (const [a, b] of links) {
    const ca = byName(a), cb = byName(b);
    ca.nextComponents = [...(ca.nextComponents ?? []), cb];
    cb.previousComponents = [...(cb.previousComponents ?? []), ca];
  }
  f.runner.start([], { root: scene, host: f.host });
  const retired: Array<{ id: number; gen: number }> = [];
  f.manager.onMURetired = (mu) => { retired.push({ id: mu.id, gen: mu.generation }); };
  const states: string[] = [];
  let last = '';
  const tt = byName('TT');
  return {
    f, tt, retired, states, byName,
    run(until: number) {
      while (f.manager.currentTime < until) {
        f.manager.processAnimated(0.25);
        const st = String((tt.self as { state?: string }).state);
        if (st !== last) { states.push(`${f.manager.currentTime.toFixed(2)}:${st}`); last = st; }
      }
    },
  };
}

const SRC: NodeSpec = { name: 'Source', kind: 'Source', z: -1, snaps: [['Snap-ZP-convroll', 0, 0.5]] };
const TT_IN: Snap[] = [['Snap-ZN-convroll', 0, -0.5]];
const ttZ: NodeSpec = { name: 'TT', kind: 'Turntable', z: 0, props: { StartPhase: 1250, TargetSpeed: 900 }, snaps: [...TT_IN, ['Snap-ZP-convroll', 0, 0.5]] };
const ttTwo: NodeSpec = { ...ttZ, snaps: [...TT_IN, ['Snap-ZP-convroll', 0, 0.5], ['Snap-XP-convroll', 0.5, 0]] };
const station = (name: string, z: number, pt: number): NodeSpec => ({ name, kind: 'Station', z, props: { ProcessingTime: pt }, snaps: [['Snap-ZN-convroll', 0, -0.5]] });
const sink = (name: string, z: number): NodeSpec => ({ name, kind: 'Sink', z, snaps: [['Snap-ZN-convroll', 0, -0.5]] });
const sideSink: NodeSpec = { name: 'SinkB', kind: 'Sink', x: 1, z: 0, snaps: [['Snap-XN-convroll', -0.5, 0]] };

function expectAllDelivered(w: ReturnType<typeof world>, n: number) {
  const keys = w.retired.map(r => `${r.id}:${r.gen}`);
  expect(new Set(keys).size, 'no MU retired twice').toBe(keys.length);
  expect(keys.length, 'all MUs reached the sink').toBe(n);
  expect(w.tt.currentLoad, 'turntable empty at the end').toBe(0);
}

describe('Turntable DES back-pressure (plan-2464 F2)', () => {
  it('(a) Source -> Turntable -> busy Station -> Sink: holds, discharges when the station frees, nothing lost', () => {
    const w = world([SRC, ttZ, station('Station', 1, 20), sink('Sink', 2)],
      [['Source', 'TT'], ['TT', 'Station'], ['Station', 'Sink']], 4);
    w.run(400);
    expect(w.states.some(s => s.endsWith(':holding')), 'states ' + w.states.join(' ')).toBe(true);
    expectAllDelivered(w, 4);
  });

  it('(b1) two free outputs: never holds, everything delivered (unchanged behaviour)', () => {
    const w = world([SRC, ttTwo, sink('SinkA', 1), sideSink],
      [['Source', 'TT'], ['TT', 'SinkA'], ['TT', 'SinkB']], 4);
    w.run(60);
    expectAllDelivered(w, 4);
    expect(w.states.some(s => s.endsWith(':holding')), 'free outputs never hold: ' + w.states.join(' ')).toBe(false);
  });

  it('(b2) two outputs, one busy Station: nothing lost, nothing duplicated', () => {
    const w = world([SRC, ttTwo, station('Station', 1, 30), sideSink],
      [['Source', 'TT'], ['TT', 'Station'], ['TT', 'SinkB']], 4);
    w.run(600);
    const keys = w.retired.map(r => `${r.id}:${r.gen}`);
    expect(new Set(keys).size).toBe(keys.length);
    // The Station has no sink behind it, so the MU it took stays there: retired + in station = all.
    expect(keys.length + w.byName('Station').currentLoad).toBe(4);
    expect(w.tt.currentLoad).toBe(0);
  });

  it('(c) behind a backed-up Conveyor (Conveyor -> slow Station): holds, then all MUs reach the Sink', () => {
    const buf: NodeSpec = { name: 'Buffer', kind: 'Conveyor', z: 1, props: { TargetSpeed: 900 }, snaps: [['Snap-ZN-convroll', 0, -0.5], ['Snap-ZP-convroll', 0, 0.5]] };
    const w = world([SRC, ttZ, buf, station('Station', 2, 20), sink('Sink', 3)],
      [['Source', 'TT'], ['TT', 'Buffer'], ['Buffer', 'Station'], ['Station', 'Sink']], 4);
    w.run(500);
    expect(w.states.some(s => s.endsWith(':holding')), 'states ' + w.states.join(' ')).toBe(true);
    expectAllDelivered(w, 4);
  });
});
