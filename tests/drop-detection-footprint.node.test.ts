// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * DropDetection — footprint support (2026-11-20, high-bay rack). The centre ray
 * alone called a pallet across two rack beams (no shelf plate) "dropped": the
 * ray falls between the beams. When the centre ray finds nothing, rays now follow
 * the two centre lines of the part every `SupportSampleSpacing`; support on BOTH
 * sides of the centre on one line counts. A part more than half over an edge
 * (support on one side only) stays unsupported, and a part the centre ray finds
 * supported (on a belt narrower than itself) costs exactly one ray as before.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import {
  RVDropManager, MAX_PROBES_PER_TICK, MAX_RAYS_PER_PROBE, MAX_RAYS_PER_TICK,
  type DropMU, type DropProbeHost,
} from '../src/core/engine/rv-drop-manager';
import type { DropDetectionConfig } from '../src/core/engine/rv-drop-detection';
import { RVDropDetection } from '../src/core/engine/rv-drop-detection';
import rvOdt from '../schema/v1/rv-odt.json';
import { __resetDropAlertStore } from '../src/core/hmi/drop-alert-store';
import type { SurfaceHit } from '../src/core/engine/rv-raycast-manager';

const DT = 1 / 60;
const CONFIG: DropDetectionConfig = {
  Enabled: true, GraceTime: 0.1, SupportProbeDistance: 50, SupportMode: 'GeometryBelow',
  SupportRecheckInterval: 0.5, DeleteUnsupported: false, DeleteDelay: 1,
};

/** A 1200 mm deep x 800 mm wide x 144 mm high pallet, centre at (0.3, -1.2). */
const HALF = new Vector3(0.4, 0.072, 0.6);
const CX = 0.3, CZ = -1.2, BOTTOM = 0.9;

function pallet(name = 'Pallet', cx = CX, bottom = BOTTOM): RVMovingUnit {
  const node = new Object3D();
  node.name = name;
  node.position.set(cx, bottom + HALF.y, CZ);
  node.updateMatrixWorld(true);
  const mu = new RVMovingUnit(node, 'Source_A', HALF.clone());
  mu.wasCarried = true; // set down by the crane
  mu.updateAABB();
  return mu;
}

/** A probe host over a height field: `topAt(x, z)` is the surface top below (x, z), or null. */
function field(topAt: (x: number, z: number) => number | null) {
  let rays = 0;
  const host: DropProbeHost = {
    raycastSurfaceAlong: (origin, _dir, out: SurfaceHit) => {
      rays++;
      const top = topAt(origin.x, origin.z);
      if (top === null || top > origin.y) return false;
      out.distance = origin.y - top;
      out.blocked = true;
      out.path = null;
      return true;
    },
  };
  return { host, get rays() { return rays; } };
}

/** Two 50 mm rack beams along X, 920 mm apart (front z -0.74, back z -1.66), top at 0.9. */
const twoBeams = (x: number, z: number): number | null =>
  (Math.abs(z + 0.74) <= 0.025 || Math.abs(z + 1.66) <= 0.025) && x > -1 && x < 2 ? 0.9 : null;

function world(probe: DropProbeHost, config: Partial<DropDetectionConfig> = {}) {
  const mgr = new RVDropManager();
  mgr.setTransportHost({ surfaceVerticalReach: 0.1, gripTargets: [] });
  mgr.setProbeHost(probe);
  mgr.register(new Object3D(), { ...CONFIG, ...config }, { dropActive: null, dropCount: null, resetDrops: null });
  const run = (seconds: number, mus: DropMU[]) => {
    for (let i = 0; i < Math.round(seconds / DT); i++) {
      mgr.beginTick();
      for (const mu of mus) mgr.evaluate(mu, DT);
      mgr.endTick(DT);
    }
  };
  return { mgr, run, reported: () => mgr.activeDrops.map((d) => d.muKey) };
}

describe('DropDetection — footprint support', () => {
  beforeEach(() => { __resetDropAlertStore(); });

  it('a pallet across two rack beams WITHOUT a shelf plate is supported', () => {
    const f = field(twoBeams);
    const w = world(f.host);
    const mu = pallet();
    w.run(1.0, [mu]);
    expect(w.reported()).toEqual([]);
    expect(mu.supported).toBe(true);
    // the centre ray alone found nothing; the footprint lines did
    expect(w.mgr.rayCount).toBeGreaterThan(w.mgr.probeCount);
  });

  it('a pallet with its centre more than half over an edge is NOT supported', () => {
    // a ledge that ends 100 mm before the pallet centre: support on one side only
    const f = field((x) => (x < CX - 0.1 ? 0.9 : null));
    const w = world(f.host);
    const mu = pallet();
    w.run(1.0, [mu]);
    expect(w.reported()).toEqual([`mu:${mu.id}`]);
    expect(mu.supported).toBe(false);
  });

  it('a pallet on a belt narrower than itself: centre hit, exactly one ray per probe (unchanged)', () => {
    const f = field((x, z) => (Math.abs(x - CX) < 0.1 && Math.abs(z - CZ) < 0.3 ? 0.9 : null));
    const w = world(f.host, { GraceTime: 0 });
    const mu = pallet();
    w.run(2.0, [mu]);
    expect(w.reported()).toEqual([]);
    expect(w.mgr.probeCount).toBeGreaterThan(0);
    expect(w.mgr.rayCount).toBe(w.mgr.probeCount);
    expect(f.rays).toBe(w.mgr.probeCount);
  });

  it('a pallet in free fall (nothing below) is reported', () => {
    const w = world(field(() => null).host);
    const mu = pallet();
    w.run(1.0, [mu]);
    expect(w.reported()).toEqual([`mu:${mu.id}`]);
  });

  it('beams too far apart for the spacing are still found: the last sample sits at the footprint edge', () => {
    // beams right under the pallet edges (z = CZ ± 0.59), spacing 250 mm
    const f = field((_x, z) => (Math.abs(Math.abs(z - CZ) - 0.59) <= 0.012 ? 0.9 : null));
    const w = world(f.host, { SupportSampleSpacing: 250 });
    const mu = pallet();
    w.run(1.0, [mu]);
    expect(w.reported()).toEqual([]);
  });

  it('ray volume stays capped: <= MAX_PROBES_PER_TICK probes, <= MAX_RAYS_PER_TICK (and 8 x MAX_RAYS_PER_PROBE) rays per tick', () => {
    const f = field(() => null);
    const w = world(f.host, { GraceTime: 0, SupportSampleSpacing: 5 });
    const mus = Array.from({ length: 40 }, (_, i) => pallet(`P_${i}`, CX + i * 2));
    for (let tick = 0; tick < 30; tick++) {
      const before = f.rays;
      const probesBefore = w.mgr.probeCount;
      w.mgr.beginTick();
      for (const mu of mus) w.mgr.evaluate(mu, DT);
      w.mgr.endTick(DT);
      expect(w.mgr.probeCount - probesBefore).toBeLessThanOrEqual(MAX_PROBES_PER_TICK);
      expect(f.rays - before).toBeLessThanOrEqual(MAX_RAYS_PER_TICK);
      expect(f.rays - before).toBeLessThanOrEqual(MAX_PROBES_PER_TICK * MAX_RAYS_PER_PROBE);
    }
    expect(f.rays).toBe(w.mgr.rayCount);
    // a 5 mm spacing on a 1.2 m pallet would be 240 points per side; the per-side cap holds
    const one = field(() => null);
    const w1 = world(one.host, { GraceTime: 0, SupportSampleSpacing: 5 });
    w1.mgr.beginTick(); w1.mgr.evaluate(pallet(), DT); w1.mgr.endTick(DT);
    expect(one.rays).toBe(MAX_RAYS_PER_PROBE);
  });

  it('a probe cut off by the ray budget resumes at the same sample: same answer, no ray twice', () => {
    // beams under the pallet edges: each probe needs the full Z line (49 rays) - 8 of them exceed one tick's budget
    const edgeBeams = (_x: number, z: number) => (Math.abs(Math.abs(z - CZ) - 0.59) <= 0.012 ? 0.9 : null);
    const alone = field(edgeBeams);
    const w1 = world(alone.host, { GraceTime: 0 });
    const single = pallet();
    w1.mgr.beginTick(); w1.mgr.evaluate(single, DT); w1.mgr.endTick(DT);
    expect(single.supported).toBe(true);
    const perProbe = alone.rays;
    expect(perProbe * 8).toBeGreaterThan(MAX_RAYS_PER_TICK);

    const f = field(edgeBeams);
    const w = world(f.host, { GraceTime: 0 });
    const mus = Array.from({ length: 8 }, (_, i) => pallet(`P_${i}`));
    let ticks = 0;
    while (mus.some(m => m.supported === undefined) && ticks < 20) {
      const before = f.rays;
      w.mgr.beginTick();
      for (const mu of mus) w.mgr.evaluate(mu, DT);
      w.mgr.endTick(DT);
      expect(f.rays - before).toBeLessThanOrEqual(MAX_RAYS_PER_TICK);
      ticks++;
    }
    expect(ticks).toBeGreaterThan(1);                 // the budget really split the work
    expect(mus.every(m => m.supported === true)).toBe(true);
    expect(w.reported()).toEqual([]);
    expect(f.rays).toBe(8 * perProbe);                // resumed exactly where it stopped
  });

  it('SupportSampleSpacing: schema property in mm with default 25 and bounds 5..500, clamped by the component', () => {
    const p = (rvOdt as { $defs: { DropDetection: { properties: Record<string, Record<string, unknown>> } } })
      .$defs.DropDetection.properties.SupportSampleSpacing;
    expect(p).toMatchObject({ type: 'number', default: 25, unit: 'mm', minimum: 5, maximum: 500 });
    const c = new RVDropDetection(new Object3D());
    expect(c.config.SupportSampleSpacing).toBe(25);
    c.SupportSampleSpacing = 1;
    expect(c.config.SupportSampleSpacing).toBe(5);
    c.SupportSampleSpacing = 9999;
    expect(c.config.SupportSampleSpacing).toBe(500);
  });
});
