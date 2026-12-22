// SPDX-License-Identifier: AGPL-3.0-only
// Router output port honoured by the DES transfer (plan-2464 F4): the output port a router
// chose (Turntable round-robin, ChainTransfer) decides the target of the hand-off. Real DES runs
// on synthetic scenes (no customer data).
import '../../src/behaviors/Turntable';
import '../../src/behaviors/ChainTransfer';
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
    if (s.kind === 'ChainTransferUnit') {
      for (const n of ['Transport-Z', 'Transport-X']) { const m = new Mesh(new BoxGeometry(1, 0.1, 1)); m.name = n; node.add(m); }
      for (const n of ['Drive-Lin-Y', 'Sensor']) { const o = new Object3D(); o.name = n; node.add(o); }
    }
    if (s.kind === 'Turntable' || s.kind === 'Conveyor') {
      const m = new Mesh(new BoxGeometry(1, 0.1, 1)); m.name = s.kind === 'Turntable' ? 'Transport-X' : 'Transport-Z'; node.add(m);
      const o = new Object3D(); o.name = 'Sensor'; node.add(o);
    }
    if (s.kind === 'Turntable') { const d = new Object3D(); d.name = 'Drive-Rot-Y'; node.add(d); }
    for (const [n, x, z] of s.snaps) { const sn = new Object3D(); sn.name = n; sn.position.set(x, 0, z); node.add(sn); }
    scene.add(node);
  }
  const f = runnerFixture(scene);
  const perSink = new Map<string, number>();
  const byName = (n: string) => f.components.find(c => c.node.name === n)!;
  // Count the MUs every component really took over (acceptMU -> true): the per-target distribution.
  for (const c of f.components) {
    const orig = c.acceptMU.bind(c);
    c.acceptMU = (mu) => { const ok = orig(mu); if (ok) perSink.set(c.node.name, (perSink.get(c.node.name) ?? 0) + 1); return ok; };
  }
  for (const [a, b] of links) {
    const ca = byName(a), cb = byName(b);
    ca.nextComponents = [...(ca.nextComponents ?? []), cb];
    cb.previousComponents = [...(cb.previousComponents ?? []), ca];
  }
  f.runner.start([], { root: scene, host: f.host });
  const retired: Array<{ id: number; gen: number }> = [];
  f.manager.onMURetired = (mu) => {
    retired.push({ id: mu.id, gen: mu.generation });
  };
  const states: string[] = [];
  let last = '';
  const tt = f.components.find(c => c.node.name === 'TT');
  return {
    f, tt, retired, perSink, states, byName,
    run(until: number) {
      while (f.manager.currentTime < until) {
        f.manager.processAnimated(0.25);
        const st = tt ? String((tt.self as { state?: string }).state) : '';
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

const ct = (z: number, snaps: Snap[]): NodeSpec => ({ name: 'TT', kind: 'ChainTransferUnit', z, snaps });

describe('Router port honoured by the DES transfer (plan-2464 F4)', () => {
  it('(a) Turntable, two FREE outputs (two sinks): round-robin really alternates the targets', () => {
    const w = world([SRC, ttTwo, sink('SinkA', 1), sideSink],
      [['Source', 'TT'], ['TT', 'SinkA'], ['TT', 'SinkB']], 6);
    w.run(120);
    expect(w.retired.length).toBe(6);
    expect(w.perSink.get('SinkA'), JSON.stringify([...w.perSink])).toBe(3);
    expect(w.perSink.get('SinkB'), JSON.stringify([...w.perSink])).toBe(3);
  });

  it('(b1) ChainTransfer, branch wired FIRST: the straight-chosen MU reaches the straight Station', () => {
    const w = world([SRC, ct(0, [...TT_IN, ['Snap-ZP-convroll', 0, 0.5], ['Snap-XP-convchain', 0.5, 0]]),
      station('Station', 1, 100), { ...sideSink, snaps: [['Snap-XN-convchain', -0.5, 0]] }],
      // F5: (b1) uses ONE MU - the 2nd MU now diverts to the free branch by design (parity with continuous).
      [['Source', 'TT'], ['TT', 'SinkB'], ['TT', 'Station']], 1);
    w.run(50);
    expect(w.perSink.get('Station') ?? 0, 'straight chosen -> Station: ' + JSON.stringify([...w.perSink])).toBe(1);
    expect(w.perSink.get('SinkB') ?? 0).toBe(0);
  });

  it('(b2) ChainTransfer, only the branch output is wired as a port, the Station is wired first: the MU arrives at the branch', () => {
    const w = world([SRC, ct(0, [...TT_IN, ['Snap-XP-convchain', 0.5, 0]]),
      station('Station', 1, 100), { ...sideSink, snaps: [['Snap-XN-convchain', -0.5, 0]] }],
      [['Source', 'TT'], ['TT', 'Station'], ['TT', 'SinkB']], 2);
    w.run(50);
    expect(w.perSink.get('SinkB') ?? 0, 'branch chosen -> SinkB: ' + JSON.stringify([...w.perSink])).toBe(2);
    expect(w.perSink.get('Station') ?? 0).toBe(0);
  });

  it('(c) chosen output busy, other free: the MU WAITS for the chosen one (no evading)', () => {
    // Round-robin: MU1 -> SinkA (free), MU2 -> StationX (busy 1000 s), MU3 -> SinkW.
    const three: NodeSpec = { ...ttZ, snaps: [...TT_IN, ['Snap-ZP-convroll', 0, 0.5], ['Snap-XP-convroll', 0.5, 0], ['Snap-XN-convroll', -0.5, 0]] };
    const sideStation: NodeSpec = { name: 'StationX', kind: 'Station', x: 1, z: 0, props: { ProcessingTime: 1000 }, snaps: [['Snap-XN-convroll', -0.5, 0]] };
    const sinkW: NodeSpec = { name: 'SinkW', kind: 'Sink', x: -1, z: 0, snaps: [['Snap-XP-convroll', 0.5, 0]] };
    const w = world([SRC, three, sink('SinkA', 1), sideStation, sinkW],
      [['Source', 'TT'], ['TT', 'SinkA'], ['TT', 'StationX'], ['TT', 'SinkW']], 3);
    w.run(150);
    expect(w.byName('StationX').currentLoad, JSON.stringify([...w.perSink])).toBe(1);
    expect((w.perSink.get('SinkA') ?? 0) + (w.perSink.get('SinkW') ?? 0), JSON.stringify([...w.perSink])).toBe(2);
  });

  it('(d) non-router transfer without a port (Station -> Sink) is unchanged', () => {
    const w = world([SRC, station('Station', 0, 1), sink('Sink', 1)], [['Source', 'Station'], ['Station', 'Sink']], 4);
    w.run(60);
    expect(w.retired.length).toBe(4);
    expect(w.perSink.get('Sink')).toBe(4);
  });
});
