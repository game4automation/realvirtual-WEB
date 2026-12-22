// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-wiring-explain.node.test.ts - des.wiring (DES gap #7 / LOP #454): why is a link missing, why does one
 * exist. One test per reason, against small synthetic documents. Public only.
 */

import { describe, it, expect } from 'vitest';
import { Object3D, Vector3 } from 'three';
import {
  resolveConnectionsDetailed,
  type Connectable,
  type ConnectionLink,
  type SurfacesOf,
  type TransportSurfaceLike,
} from '../../src/core/connect/rv-connection-resolver';
import { buildConnectionRegistry } from '../../src/core/connect/rv-connection-registry';
import { explainWiring, type WiringSnapshot } from '../../src/core/connect/rv-wiring-explain';

let seq = 0;
function node(name: string): Object3D {
  const n = new Object3D();
  n.name = name;
  n.uuid = `w-${String(seq++).padStart(4, '0')}`;
  return n;
}
function addSnap(parent: Object3D, name: string, x: number): void {
  const s = node(name);
  s.position.set(x, 0, 0);
  parent.add(s);
}
/** Conveyor root at x with a snap at each end (local +-0.5 m). */
function conveyor(name: string, x: number, snaps = true): Object3D {
  const r = node(name);
  r.position.set(x, 0, 0);
  if (snaps) { addSnap(r, 'Snap-XN-convroll', -0.5); addSnap(r, 'Snap-XP-convroll', 0.5); }
  return r;
}
const conn = (root: Object3D, kind = 'conveyor'): Connectable => ({ root, kind, connectionType: 'material-flow' });
function surfaces(map: Map<Object3D, Vector3>): SurfacesOf {
  return (r) => (map.has(r) ? [{ getWorldDirection: (out = new Vector3()) => out.copy(map.get(r)!) } as TransportSurfaceLike] : []);
}
function snapshot(roots: Object3D[], opts: { kinds?: string[]; dirs?: Map<Object3D, Vector3>; distance?: boolean; sinkLinks?: ConnectionLink[] } = {}): WiringSnapshot {
  for (const r of roots) r.updateWorldMatrix(true, true);
  const registry = buildConnectionRegistry(roots);
  const connectables = roots.map((r, i) => conn(r, opts.kinds?.[i]));
  const surfacesOf = opts.dirs ? surfaces(opts.dirs) : undefined;
  const result = resolveConnectionsDetailed(connectables, { registry, surfacesOf, distanceFallback: opts.distance ?? false });
  return { connectables, registry, surfacesOf, links: result.links, sinkLinks: opts.sinkLinks ?? [] };
}

describe('explainWiring', () => {
  it('no-snap-pair: names the nearest candidate snap and its distance against the 30 mm window', () => {
    const a = conveyor('A', 0);
    const b = conveyor('B', 1.1); // A.XP at 0.5 m, B.XN at 0.6 m: 100 mm apart
    const ex = explainWiring(snapshot([a, b]), a);
    const r = ex.reasons.find((x) => x.code === 'no-snap-pair' && x.snap === 'Snap-XP-convroll');
    expect(r).toBeDefined();
    expect(r!.snap).toBe('Snap-XP-convroll');
    expect(r!.nearestComponent).toBe('B');
    expect(r!.nearestMm).toBeCloseTo(100, 3);
    expect(r!.toleranceMm).toBeCloseTo(30, 6);
  });

  it('belt-direction: both belts feed the joint, so neither side is an output', () => {
    const a = conveyor('A', 0);
    const b = conveyor('B', 1); // snaps coincide at 0.5 m
    const dirs = new Map([[a, new Vector3(1, 0, 0)], [b, new Vector3(-1, 0, 0)]]);
    const snap = snapshot([a, b], { dirs });
    expect(snap.links).toEqual([]);
    const ex = explainWiring(snap, a);
    const r = ex.reasons.find((x) => x.code === 'belt-direction');
    expect(r).toBeDefined();
    expect(r!.sides).toEqual([
      { component: 'A', belt: [1, 0, 0], role: 'input' },
      { component: 'B', belt: [-1, 0, 0], role: 'input' },
    ]);
  });

  it('beyond-radius: the nearest candidate is further than the distance stage reaches (1 m)', () => {
    const a = conveyor('A', 0, false);
    const b = conveyor('B', 2.5, false);
    const ex = explainWiring(snapshot([a, b]), a);
    const r = ex.reasons.find((x) => x.code === 'beyond-radius');
    expect(r).toBeDefined();
    expect(r!.nearestComponent).toBe('B');
    expect(r!.nearestMm).toBeCloseTo(2500, 3);
    expect(r!.radiusMm).toBeCloseTo(1000, 6);
  });

  it('names the stage of every existing link: snap, distance, sink-output-end', () => {
    const a = conveyor('A', 0);
    const b = conveyor('B', 1);          // snaps to A
    const c = conveyor('C', 1.8, false); // B's end is 0.3 m from C: distance stage
    const sink = conveyor('S', 4, false);
    const base = snapshot([a, b, c, sink], { kinds: ['conveyor', 'conveyor', 'conveyor', 'sink'], distance: true });
    const sinkLink: ConnectionLink = { from: c, to: sink, via: 'distance', distance: 0.4, contained: false };
    const snap: WiringSnapshot = { ...base, sinkLinks: [sinkLink] };
    const exB = explainWiring(snap, b);
    const bLinks = exB.links.map((l) => `${l.direction}:${l.other}:${l.stage}`);
    expect(bLinks).toContain('in:A:snap');
    expect(bLinks).toContain('out:C:distance');
    const exC = explainWiring(snap, c);
    expect(exC.links.map((l) => `${l.direction}:${l.other}:${l.stage}`)).toContain('out:S:sink-output-end');
    expect(exC.links.find((l) => l.stage === 'sink-output-end')!.distanceMm).toBeCloseTo(400, 6);
  });
});
