// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2316 Phase A2, S8: circular swing ("rope skipping"). Two mocap-driven grippers hold a soft
// rope (1D flexcomp) by welds and turn it in a circle. Real MuJoCo 4.0.1 WASM, measurement spike.
// Run only with the dedicated config through scripts/with-test-lock.mjs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { distance, RodWorld, type MuJoCo } from './rod-world';
import { fingerTargets, ropeSkipOptions, ropeSkipTargets, skipSteadyStart, ROPE_SKIP_DEFAULT, type RopeSkip } from './rope-scenes';

let mj: MuJoCo;
let packageVersion = 'not loaded';
const reportUrl = new URL('./phase-a2-s8-report.json', import.meta.url);
// A filtered run (-t) keeps the blocks it did not re-measure.
const results: Record<string, unknown> = existsSync(reportUrl) ? JSON.parse(readFileSync(reportUrl, 'utf8')).results : {};
const REVOLUTIONS = 12;
/** Bounds of the concept report (Phase 0): no tear-off, little stretch. */
const MAX_GAP_MM = 25;
const MAX_STRETCH_PCT = 5;

function pct(sorted: number[], q: number) { return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]; }
const pair = (ref: number[] | undefined, imp: number[] | undefined) =>
  `${(ref ?? [0.004, 1]).join(' ')} / ${(imp ?? [0.95, 0.99, 0.001]).join(' ')}`;

function runSkip(label: string, overrides: Partial<RopeSkip>) {
  const s: RopeSkip = { ...ROPE_SKIP_DEFAULT, ...overrides };
  const base = { label, lengthMm: s.lengthMm, chordMm: s.chordMm, radiusMm: s.radiusMm, hz: s.hz, phaseDeg: s.phaseDeg,
    bendStiffness: s.bendStiffness, timestepMs: s.timestep * 1000, segmentMm: s.segmentMm ?? 25,
    edge: pair(s.edgeSolref, s.edgeSolimp), weld: pair(s.weldSolref, s.weldSolimp), fingers: !!s.fingers, floor: !!s.floor,
    gripperSpeedMS: 2 * Math.PI * s.hz * s.radiusMm / 1000 };
  let w: RodWorld | undefined;
  let t = 0;
  try {
    w = RodWorld.fromXml(mj, ropeSkipOptions(s));
    const mid = Math.floor(w.bodies.length / 2);
    const steady = skipSteadyStart();
    const total = steady + REVOLUTIONS / s.hz;
    const costs: number[] = [];
    let maxGapMm = 0, maxStretchPct = 0, stretchSum = 0, minZMm = Infinity, maxSpeedMS = 0, turned = 0, last: number | undefined;
    let radiusSum = 0, samples = 0, contactSamples = 0, tMaxStretchS = 0;
    const stretches: number[] = [];
    const steps = Math.round(total / s.timestep);
    for (let i = 1; i <= steps; i++) {
      t = i * s.timestep;
      // Optional feed-forward: aim the gripper where it will be `leadS` later (weld tracking lag).
      const targets = ropeSkipTargets(s, t + (s.leadS ?? 0));
      const truth = s.leadS ? ropeSkipTargets(s, t) : targets;
      targets.forEach((p, k) => {
        w!.moveAnchor(k, p);
        if (s.fingers) fingerTargets(p, w!.layout.radius).forEach((f, side) => w!.moveMocap(w!.anchors[k].fingers[side], f));
      });
      const cost = w.step();
      const p = w.snapshot();
      if (t <= steady) continue; // measured over the steady circle only
      costs.push(cost);
      // Gap to where the gripper really is (without the lead), per end.
      maxGapMm = Math.max(maxGapMm, ...w.anchors.map((a, k) => 1000 * distance(p.slice(3 * a.vertex, 3 * a.vertex + 3), truth[k])));
      const stretch = (w.polylineMm(p) / s.lengthMm - 1) * 100;
      if (stretch > maxStretchPct) { maxStretchPct = stretch; tMaxStretchS = t - steady; }
      stretches.push(stretch);
      stretchSum += stretch;
      for (let v = 2; v < p.length; v += 3) minZMm = Math.min(minZMm, p[v] * 1000);
      maxSpeedMS = Math.max(maxSpeedMS, w.maxSpeedMmS() / 1000);
      // How far the middle of the rope has turned around the line between the two circle centres.
      const y = p[3 * mid + 1], z = p[3 * mid + 2] - s.heightMm / 1000;
      const angle = Math.atan2(y, z);
      if (last !== undefined) turned += Math.atan2(Math.sin(angle - last), Math.cos(angle - last));
      last = angle;
      radiusSum += Math.hypot(y, z); samples++;
      if ((s.fingers || s.floor) && i % 50 === 0) contactSamples += w.data.ncon;
    }
    costs.sort((a, b) => a - b);
    stretches.sort((a, b) => a - b);
    return { ...base, exploded: false, maxGapMm, maxStretchPct, meanStretchPct: stretchSum / samples, stretchP99Pct: pct(stretches, 0.99), tMaxStretchS, minZMm, maxSpeedMS,
      ropeRevolutions: Math.abs(turned) / (2 * Math.PI), gripperRevolutions: REVOLUTIONS,
      midRadiusMm: 1000 * radiusSum / samples, stepP50Ms: pct(costs, 0.5), stepP95Ms: pct(costs, 0.95),
      stepMaxMs: costs.at(-1)!, steps: costs.length, stepMsPerSimSecond: costs.reduce((a, b) => a + b, 0) / (REVOLUTIONS / s.hz),
      ...(s.fingers || s.floor ? { contactSamples } : {}),
      held: maxGapMm < MAX_GAP_MM, stretchOk: maxStretchPct < MAX_STRETCH_PCT };
  } catch (error) {
    return { ...base, exploded: true, atSimTimeS: t, error: String(error), held: false, stretchOk: false };
  } finally { w?.dispose(); }
}

const show = (rows: ReturnType<typeof runSkip>[]) => console.table(rows.map(r => {
  const m = r as unknown as Record<string, number | undefined>;
  return { label: r.label, exploded: r.exploded, gap: m.maxGapMm?.toFixed(1), stretchMax: m.maxStretchPct?.toFixed(2),
    stretchMean: m.meanStretchPct?.toFixed(2), stretchP99: m.stretchP99Pct?.toFixed(2), tMax: m.tMaxStretchS?.toFixed(2), revs: m.ropeRevolutions?.toFixed(1), p50: m.stepP50Ms?.toFixed(3),
    p95: m.stepP95Ms?.toFixed(3), max: m.stepMaxMs?.toFixed(2) };
}));

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  packageVersion = JSON.parse(readFileSync(resolve(dirname(require.resolve('@mujoco/mujoco')), 'package.json'), 'utf8')).version;
  expect(packageVersion).toBe('4.0.1');
  mj = await (await import('@mujoco/mujoco')).default();
});

afterAll(() => {
  writeFileSync(reportUrl, JSON.stringify({ mujocoPackageVersion: packageVersion,
    nodeVersion: process.version, timestamp: new Date().toISOString(),
    units: { length: 'mm', speed: 'm/s', stepCost: 'ms/step' }, bounds: { MAX_GAP_MM, MAX_STRETCH_PCT, REVOLUTIONS }, results }, null, 2) + '\n');
});

/** The edge/weld setting chosen from the stretch table below (see the plan, Phase A2 result). */
const TUNED: Partial<RopeSkip> = { edgeSolimp: [0.999, 0.9999, 0.001], weldSolimp: [0.999, 0.9999, 0.001] };

describe('plan-2316 Phase A2 S8: circular swing of a soft rope between two mocap grippers', () => {
  it('S8 choreography matrix at dt 2 ms, Phase A rules', () => {
    const rows = [
      runSkip('R150 1Hz', { radiusMm: 150 }),
      runSkip('R300 1Hz (base)', {}),
      runSkip('R150 2Hz', { radiusMm: 150, hz: 2 }),
      runSkip('R300 2Hz', { hz: 2 }),
      runSkip('R300 1Hz phase 90', { phaseDeg: 90 }),
      runSkip('R300 1Hz phase 180', { phaseDeg: 180 }),
      runSkip('R300 1Hz bend 0.2', { bendStiffness: 0.2 }),
      runSkip('R300 1Hz bend 0.5', { bendStiffness: 0.5 }),
      runSkip('L2000 chord 1333 R300 1.5Hz', { lengthMm: 2000, chordMm: 1333, hz: 1.5 }),
      runSkip('R300 1Hz fingers on', { fingers: true }),
      runSkip('R300 1Hz floor skim', { floor: true, heightMm: 800 }),
    ];
    results.matrix = rows;
    show(rows);
    // Stop rule of the plan: the base case must hold and not explode.
    expect(rows[1].exploded).toBe(false);
    expect(rows[1].held).toBe(true);
  });

  it('S8 timestep sweep on the base and on the fastest case, Phase A rules', () => {
    const rows = [0.001, 0.002, 0.004, 0.008].flatMap(timestep => [
      runSkip(`R300 1Hz dt ${timestep * 1000} ms`, { timestep }),
      runSkip(`R300 2Hz dt ${timestep * 1000} ms`, { timestep, hz: 2 }),
    ]);
    results.timestepSweep = rows;
    show(rows);
    // Stop rule: explodes or slips out at EVERY sane timestep -> stop. At least one must hold.
    expect(rows.filter(r => r.timestepMs <= 4 && r.hz === 1).some(r => !r.exploded && r.held)).toBe(true);
  });

  it('S8 stretch: edge equality and weld variants on the base (1 Hz) and the fast case (2 Hz)', () => {
    const variants: [string, Partial<RopeSkip>][] = [
      ['rule 1 (0.004 1 / .95 .99)', {}],
      ['edge solimp .99 .999', { edgeSolimp: [0.99, 0.999, 0.001] }],
      ['edge solimp .999 .9999', { edgeSolimp: [0.999, 0.9999, 0.001] }],
      ['edge + weld solimp .999 .9999', TUNED],
      ['edge direct -2.5e5 -1000', { edgeSolref: [-250000, -1000] }],
      ['edge direct -1e6 -2000', { edgeSolref: [-1000000, -2000] }],
      ['edge direct -1e6 -2000, solimp .99 .999', { edgeSolref: [-1000000, -2000], edgeSolimp: [0.99, 0.999, 0.001] }],
      ['dt 1 ms, edge + weld 0.002 1', { timestep: 0.001, edgeSolref: [0.002, 1], weldSolref: [0.002, 1] }],
      ['dt 1 ms, 0.002 1, solimp .99 .999', { timestep: 0.001, edgeSolref: [0.002, 1], weldSolref: [0.002, 1],
        edgeSolimp: [0.99, 0.999, 0.001], weldSolimp: [0.99, 0.999, 0.001] }],
      ['weld dampratio 0.7', { weldSolref: [0.004, 0.7] }],
      ['weld dampratio 0.5', { weldSolref: [0.004, 0.5] }],
      ['gripper lead 8 ms', { leadS: 0.008 }],
      ['gripper lead 8 ms, edge direct -1e6 -2000, solimp .99 .999', { leadS: 0.008, edgeSolref: [-1000000, -2000], edgeSolimp: [0.99, 0.999, 0.001] }],
      ['50 mm segments', { segmentMm: 50 }],
      ['50 mm segments, edge solimp .99 .999', { segmentMm: 50, edgeSolimp: [0.99, 0.999, 0.001] }],
    ];
    const rows = variants.flatMap(([name, o]) => [runSkip(`1Hz ${name}`, o), runSkip(`2Hz ${name}`, { ...o, hz: 2 })]);
    results.stretchVariants = rows;
    show(rows);
    expect(rows.some(r => !r.exploded && r.held && r.stretchOk)).toBe(true);
  });
});
