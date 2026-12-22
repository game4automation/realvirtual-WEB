// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2316 Phase A2, S9: mjSpec. The rope built through the mjSpec JS binding instead of MJCF
// text; stiffness/damping changed during a run and recompiled; 50 recompiles with the WASM heap
// and the step cost measured. Both backends (spec and text) go through the SAME state hand-over,
// because `mj_recompile` is not bound in @mujoco/mujoco 4.0.1.
// Run only with the dedicated config through scripts/with-test-lock.mjs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { MjModel } from '@mujoco/mujoco';
import { buildRodModel, stiffnessMapping, type RodOptions } from './rod-model';
import { RodWorld, type MuJoCo } from './rod-world';
import { ropeSkipOptions, ropeSkipTargets, skipSteadyStart, ROPE_SKIP_DEFAULT, type RopeSkip } from './rope-scenes';
import { buildRopeSpec, type SpecRope } from './spec-rope';

let mj: MuJoCo;
let packageVersion = 'not loaded';
const results: Record<string, unknown> = {};
const SCENE: RopeSkip = { ...ROPE_SKIP_DEFAULT };
const copy = (values: ArrayLike<number>): number[] => Array.from(values);
const maxAbsDiff = (a: number[], b: number[]) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);
const pct = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];

function compileText(options: RodOptions): MjModel {
  const vfs = new mj.MjVFS();
  try { return mj.MjModel.from_xml_string(buildRodModel(options).xml, vfs); }
  finally { vfs.delete(); }
}

/** Drives the rope-skip choreography from the world's own time; returns step costs. */
function drive(w: RodWorld, seconds: number, onStep?: (p: number[]) => void) {
  const costs: number[] = [];
  const steps = Math.round(seconds / w.layout.timestep);
  for (let i = 0; i < steps; i++) {
    const t = w.data.time + w.layout.timestep;
    ropeSkipTargets(SCENE, t).forEach((p, k) => w.moveAnchor(k, p));
    costs.push(w.step());
    const p = w.snapshot();
    onStep?.(p);
  }
  return costs;
}

interface Backend {
  name: 'mjSpec' | 'text';
  world: RodWorld;
  /** Sets bend stiffness (0..1) and damping (0..1) and returns a freshly compiled model. */
  recompile(bend: number, damping: number): MjModel;
  dispose(): void;
}

function specBackend(): Backend & { rope: SpecRope } {
  const rope = buildRopeSpec(mj, ropeSkipOptions(SCENE));
  const world = new RodWorld(mj, rope.compile(), rope.layout);
  return { name: 'mjSpec', rope, world,
    recompile(bend, damping) {
      const m = stiffnessMapping(bend, bend, damping);
      rope.flex.young = m.young; rope.flex.shear = m.shear; rope.flex.damping = m.damping;
      return rope.compile();
    },
    dispose() { world.dispose(); rope.dispose(); } };
}

function textBackend(): Backend {
  const world = RodWorld.fromXml(mj, ropeSkipOptions(SCENE));
  return { name: 'text', world,
    recompile(bend, damping) {
      return compileText({ ...ropeSkipOptions(SCENE), bendStiffness: bend, twistStiffness: bend, damping });
    },
    dispose() { world.dispose(); } };
}

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  packageVersion = JSON.parse(readFileSync(resolve(dirname(require.resolve('@mujoco/mujoco')), 'package.json'), 'utf8')).version;
  expect(packageVersion).toBe('4.0.1');
  mj = await (await import('@mujoco/mujoco')).default();
});

afterAll(() => {
  writeFileSync(new URL('./phase-a2-s9-report.json', import.meta.url), JSON.stringify({ mujocoPackageVersion: packageVersion,
    nodeVersion: process.version, timestamp: new Date().toISOString(),
    units: { length: 'mm', speed: 'mm/s', cost: 'ms', heap: 'bytes' }, results }, null, 2) + '\n');
});

describe('plan-2316 Phase A2 S9: the rope through the mjSpec JS binding', () => {
  it('S9a binding surface: what is bound and what is not', () => {
    const api = mj as unknown as Record<string, unknown>;
    const bound = (name: string) => typeof api[name] === 'function';
    let emptyCtor = true;
    try { (new (api.MjSpec as new () => { delete(): void })()).delete(); } catch { emptyCtor = false; }
    const surface = { mj_compile: bound('mj_compile'), mj_recompile: bound('mj_recompile'), parseXMLString: bound('parseXMLString'),
      mj_saveXMLString: bound('mj_saveXMLString'), mj_saveLastXML: bound('mj_saveLastXML'), mj_copyBack: bound('mj_copyBack'),
      mjs_makeFlex: bound('mjs_makeFlex'), mjs_attach: bound('mjs_attach'), mjs_delete: bound('mjs_delete'),
      mj_getState: bound('mj_getState'), mj_setState: bound('mj_setState'), emptyMjSpecConstructor: emptyCtor };
    results.bindingSurface = surface;
    console.log('[S9a]', JSON.stringify(surface));
    expect(surface.mj_compile).toBe(true);
    expect(surface.mjs_makeFlex).toBe(true);
  });

  it('S9b builds the same rope via mjSpec and runs like the text model', () => {
    const spec = specBackend();
    const text = textBackend();
    try {
      const shape = (w: RodWorld) => ({ nq: w.model.nq, nv: w.model.nv, nbody: w.model.nbody, neq: w.model.neq, nmocap: w.model.nmocap,
        nflex: w.model.nflex, nflexvert: w.model.nflexvert, timestep: w.model.opt.timestep, integrator: w.model.opt.integrator,
        ropeMassKg: w.bodies.reduce((sum, id) => sum + copy(w.model.body_mass)[id], 0),
        flexSolref: copy(w.model.flex_solref), flexRadius: copy(w.model.flex_radius), flexDamping: copy(w.model.flex_damping),
        eqSolref: copy(w.model.eq_solref), stiffnessSum: copy(w.model.flex_stiffness).reduce((a, b) => a + Math.abs(b), 0),
        bendingSum: copy(w.model.flex_bending).reduce((a, b) => a + Math.abs(b), 0) });
      const a = shape(spec.world), b = shape(text.world);
      const startDiffMm = 1000 * maxAbsDiff(spec.world.positions(), text.world.positions());
      // Same choreography on both: into the steady circle and three revolutions.
      const seconds = skipSteadyStart() + 3 / SCENE.hz;
      const trace: number[] = [];
      const ps: number[][] = [];
      drive(spec.world, seconds, p => ps.push(p));
      let i = 0;
      drive(text.world, seconds, p => { trace.push(1000 * maxAbsDiff(p, ps[i++])); });
      const row = { spec: a, text: b, sameShape: JSON.stringify(a) === JSON.stringify(b), startDiffMm,
        maxTrajectoryDiffMm: Math.max(...trace), diffAfter1sMm: trace[Math.round(1 / SCENE.timestep) - 1],
        simulatedSeconds: seconds, notes: spec.rope.notes };
      results.specVsText = row;
      console.log('[S9b]', JSON.stringify(row));
      // nq differs on purpose: see twistBodies in the report (API gap), not asserted.
      expect(a.nflexvert).toBe(b.nflexvert);
      expect(startDiffMm).toBeLessThan(1e-6);
    } finally { spec.dispose(); text.dispose(); }
  });

  it('S9c changes stiffness and damping mid-run, recompiles, and the run continues', () => {
    const rows = [specBackend(), textBackend()].map(backend => {
      const control = backend.name === 'mjSpec' ? specBackend() : textBackend();
      try {
        const w = backend.world;
        const warm = skipSteadyStart() + 2 / SCENE.hz;
        drive(w, warm);
        drive(control.world, warm);
        const before = { time: w.data.time, p: w.positions(), v: w.velocities(), eqActive: copy(w.data.eq_active), mocap: copy(w.data.mocap_pos) };
        const identicalBefore = 1000 * maxAbsDiff(before.p, control.world.positions());
        const stiffnessBefore = copy(w.model.flex_stiffness).reduce((a, b) => a + Math.abs(b), 0)
          + copy(w.model.flex_bending).reduce((a, b) => a + Math.abs(b), 0);
        const t0 = performance.now();
        const next = backend.recompile(0.6, 0.5); // soft rope -> much stiffer, 5x the damping
        const compileMs = performance.now() - t0;
        const t1 = performance.now();
        const swap = w.swapModel(next);
        const swapMs = performance.now() - t1;
        const stiffnessAfter = copy(w.model.flex_stiffness).reduce((a, b) => a + Math.abs(b), 0)
          + copy(w.model.flex_bending).reduce((a, b) => a + Math.abs(b), 0);
        const after = { time: w.data.time, p: w.positions(), v: w.velocities(), eqActive: copy(w.data.eq_active), mocap: copy(w.data.mocap_pos) };
        // Continue four revolutions on the new model; the control run keeps the old parameters.
        let exploded = false, maxGapMm = 0, maxStretchPct = 0, divergenceMm = 0;
        try {
          const cp: number[][] = [];
          drive(control.world, 4 / SCENE.hz, p => cp.push(p));
          let i = 0;
          drive(w, 4 / SCENE.hz, p => {
            maxGapMm = Math.max(maxGapMm, w.maxGapMm(p));
            maxStretchPct = Math.max(maxStretchPct, (w.polylineMm(p) / SCENE.lengthMm - 1) * 100);
            divergenceMm = Math.max(divergenceMm, 1000 * maxAbsDiff(p, cp[i++]));
          });
        } catch (error) { exploded = true; console.log(String(error)); }
        return { backend: backend.name, stateKept: swap.kept, reason: swap.reason, compileMs, swapMs,
          identicalToControlBeforeMm: identicalBefore, timeJumpS: after.time - before.time,
          positionJumpMm: 1000 * maxAbsDiff(after.p, before.p), velocityJumpMmS: 1000 * maxAbsDiff(after.v, before.v),
          eqActiveKept: JSON.stringify(after.eqActive) === JSON.stringify(before.eqActive),
          mocapKept: maxAbsDiff(after.mocap, before.mocap) === 0,
          stiffnessBefore, stiffnessAfter, parametersTookEffect: stiffnessAfter !== stiffnessBefore,
          continued: { exploded, revolutions: 4, maxGapMm, maxStretchPct, divergenceFromOldParametersMm: divergenceMm } };
      } finally { backend.dispose(); control.dispose(); }
    });
    results.recompileMidRun = rows;
    console.log('[S9c]', JSON.stringify(rows, null, 1));
    for (const r of rows) {
      expect(r.stateKept).toBe(true);
      expect(r.positionJumpMm).toBeLessThan(0.001);
      expect(r.continued.exploded).toBe(false);
      expect(r.parametersTookEffect).toBe(true);
    }
  });

  it('S9d 50 recompiles during the circular swing: heap growth and step cost', () => {
    const rows = [specBackend(), textBackend()].map(backend => {
      try {
        const w = backend.world;
        drive(w, skipSteadyStart());
        const baseline = drive(w, 1).sort((a, b) => a - b);
        // One warm-up recompile first: the first compile grows the heap once for scratch memory.
        w.swapModel(backend.recompile(0.1, 0.1));
        const heapStart = w.heapBytes();
        const compile: number[] = [], swap: number[] = [], heap: number[] = [], stepP50: number[] = [], stepMax: number[] = [];
        let exploded = false, kept = 0, maxGapMm = 0, maxStretchPct = 0;
        try {
          for (let i = 0; i < 50; i++) {
            const bend = i % 2 ? 0.1 : 0.4, damping = i % 2 ? 0.1 : 0.3;
            let t = performance.now();
            const next = backend.recompile(bend, damping);
            compile.push(performance.now() - t);
            t = performance.now();
            if (w.swapModel(next).kept) kept++;
            swap.push(performance.now() - t);
            heap.push(w.heapBytes());
            const costs = drive(w, 0.5, p => {
              maxGapMm = Math.max(maxGapMm, w.maxGapMm(p));
              maxStretchPct = Math.max(maxStretchPct, (w.polylineMm(p) / SCENE.lengthMm - 1) * 100);
            }).sort((a, b) => a - b);
            stepP50.push(pct(costs, 0.5)); stepMax.push(costs.at(-1)!);
          }
        } catch (error) { exploded = true; console.log(String(error)); }
        // Leak check with a finer lens: 1000 more compiles, each model deleted at once.
        const heapBeforeLoop = w.heapBytes();
        const tLoop = performance.now();
        for (let i = 0; i < 1000; i++) backend.recompile(i % 2 ? 0.1 : 0.4, 0.1).delete();
        const loopMs = performance.now() - tLoop;
        const heapAfterLoop = w.heapBytes();
        const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
        return { backend: backend.name, recompiles: compile.length, stateKept: kept, exploded,
          simulatedSecondsBetween: 0.5, maxGapMm, maxStretchPct,
          compileP50Ms: pct(sorted(compile), 0.5), compileMaxMs: Math.max(...compile),
          swapP50Ms: pct(sorted(swap), 0.5), swapMaxMs: Math.max(...swap),
          heapStartBytes: heapStart, heapEndBytes: heap.at(-1), heapGrowthBytes: heap.at(-1)! - heapStart,
          heapAfter10Bytes: heap[9], heapAfter25Bytes: heap[24],
          thousandCompilesHeapGrowthBytes: heapAfterLoop - heapBeforeLoop, thousandCompilesMsEach: loopMs / 1000,
          stepP50BaselineMs: pct(baseline, 0.5), stepP50FirstMs: stepP50[0], stepP50LastMs: stepP50.at(-1),
          stepP50WorstMs: Math.max(...stepP50), stepMaxMs: Math.max(...stepMax) };
      } finally { backend.dispose(); }
    });
    results.fiftyRecompiles = rows;
    console.table(rows);
    for (const r of rows) {
      expect(r.exploded).toBe(false);
      expect(r.stateKept).toBe(50);
    }
  });
});
