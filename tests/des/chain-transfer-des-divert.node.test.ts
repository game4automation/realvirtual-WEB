// SPDX-License-Identifier: AGPL-3.0-only
// Unbound ChainTransfer in DES diverts like continuous mode (plan-2464 F5): straight (Z) if it can
// accept NOW, else the X branch if it can accept now, else HOLD and retry on onDownstreamReady -
// no MU lost or duplicated. Real DES runs on synthetic scenes (no customer data).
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
const CT: NodeSpec = { name: 'TT', kind: 'ChainTransferUnit', z: 0, snaps: [['Snap-ZN-convroll', 0, -0.5], ['Snap-ZP-convroll', 0, 0.5], ['Snap-XP-convchain', 0.5, 0]] };
const station = (name: string, pt: number, x: number, z: number, snap: Snap): NodeSpec => ({ name, kind: 'Station', x, z, props: { ProcessingTime: pt }, snaps: [snap] });
const sink = (name: string, x: number, z: number, snap: Snap): NodeSpec => ({ name, kind: 'Sink', x, z, snaps: [snap] });
const ZN: Snap = ['Snap-ZN-convroll', 0, -0.5];
const XN: Snap = ['Snap-XN-convchain', -0.5, 0];

describe('ChainTransfer DES diverts like continuous mode (plan-2464 F5)', () => {
  it('(a) straight Station busy, X branch free: the following MUs divert to the branch', () => {
    const w = world([SRC, CT, station('Station', 1000, 0, 1, ZN), sink('SinkB', 1, 0, XN)],
      [['Source', 'TT'], ['TT', 'Station'], ['TT', 'SinkB']], 4);
    w.run(100);
    expect(w.perSink.get('Station') ?? 0, JSON.stringify([...w.perSink])).toBe(1);
    expect(w.perSink.get('SinkB') ?? 0, JSON.stringify([...w.perSink])).toBe(3);
    expect(w.retired.length).toBe(3);
  });

  it('(b) both outputs busy: the MU is HELD, the first output to free gets it, nothing lost or duplicated', () => {
    const w = world([SRC, CT, station('Station', 30, 0, 1, ZN), station('StationB', 30, 1, 0, XN),
      sink('SinkS', 0, 2, ZN), sink('SinkX', 2, 0, XN)],
      [['Source', 'TT'], ['TT', 'Station'], ['TT', 'StationB'], ['Station', 'SinkS'], ['StationB', 'SinkX']], 3);
    w.run(15);
    const local = (w.tt!.self as unknown as { local: { blockedMUs: unknown[] } }).local;
    expect(local.blockedMUs.length, 'MU3 held while both stations are busy').toBe(1);
    w.run(200);
    expect(local.blockedMUs.length).toBe(0);
    expect(w.retired.length).toBe(3);
    expect(new Set(w.retired.map(r => `${r.id}:${r.gen}`)).size).toBe(3);
    const s = w.perSink.get('Station') ?? 0, sb = w.perSink.get('StationB') ?? 0;
    expect(s + sb, JSON.stringify([...w.perSink])).toBe(3);
    expect(sb, 'MU2 diverted to the branch while the straight station was busy').toBeGreaterThanOrEqual(1);
  });

  it('(c) straight output free: everything goes straight', () => {
    const w = world([SRC, CT, sink('SinkS', 0, 1, ZN), sink('SinkB', 1, 0, XN)],
      [['Source', 'TT'], ['TT', 'SinkS'], ['TT', 'SinkB']], 4);
    w.run(60);
    expect(w.perSink.get('SinkS') ?? 0, JSON.stringify([...w.perSink])).toBe(4);
    expect(w.perSink.get('SinkB') ?? 0).toBe(0);
  });
});
