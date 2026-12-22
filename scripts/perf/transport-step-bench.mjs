// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Usage: node scripts/with-test-lock.mjs scripts/perf/transport-step-bench.mjs
 * Options: --ticks=1200 --warmup=300 --runs=3; --smoke runs only 2 warm-up + 2 ticks.
 * Run on an idle machine. Reports median-of-runs mean and p95 step times.
 * Like measure-des-series.mjs, bundle TS with esbuild (already used by Vite).
 * DEV is compiled to false, eliminating Vitest's import.meta.env getter cost.
 *
 * Profiling flags (plan-2297; without them the timed loop is the plain one):
 *   --phases  per-tick phase split (settle, surface move, grid, sensors, ...)
 *             via the manager's regionHooks seam; adds performance.now()
 *             overhead per MU, so compare shares, not absolutes, with a plain run
 *   --gc      PerformanceObserver 'gc' entries mapped onto the ticks they overlap
 *   --alloc   v8 total_allocated_bytes per tick (read outside the timed region)
 *   --raw=<file>  write the per-tick raw data as JSON
 *   --mark-runs   print "[bench] run <i>" to stderr before each run (for --trace-deopt logs)
 *   --gc-between  force a full GC before each run (needs node --expose-gc)
 * With any of them the report adds, per run, an attribution of the ticks at or
 * above p95 against the median band (p25-p75), per phase and per GC kind.
 * Node flags (--trace-deopt, --expose-gc, ...) go before the script path.
 */
import { build } from 'esbuild';
import { writeFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { cpus, hostname, platform, release } from 'node:os';
import { PerformanceObserver, constants } from 'node:perf_hooks';

const smoke = process.argv.includes('--smoke');
const flag = name => process.argv.includes(`--${name}`);
function count(name, fallback) {
  const arg = process.argv.find(value => value.startsWith(`--${name}=`));
  const value = arg ? Number(arg.slice(name.length + 3)) : fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`);
  return value;
}
const rawArg = process.argv.find(value => value.startsWith('--raw='));
const options = { ticks: smoke ? 2 : count('ticks', 1200), warmup: smoke ? 2 : count('warmup', 300), runs: smoke ? 1 : count('runs', 3) };
const watchGc = flag('gc');
const markRuns = flag('mark-runs'), gcBetween = flag('gc-between');
if (gcBetween && typeof globalThis.gc !== 'function') throw new Error('--gc-between needs node --expose-gc');
const probe = {
  phases: flag('phases'), alloc: flag('alloc'), ticks: watchGc,
  onRun: markRuns || gcBetween ? index => { if (gcBetween) globalThis.gc(); if (markRuns) console.error(`[bench] run ${index}`); } : undefined,
};
const profiling = probe.phases || probe.alloc || watchGc;

const GC_KIND = {
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor', [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental', [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};
const gcKind = entry => GC_KIND[entry.detail?.kind] ?? `kind${entry.detail?.kind}`;
const round = value => Math.round(value * 1000) / 1000;
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))];

/** Attribution of one run: outlier ticks (>= p95) against the median band (p25..p75). */
function analyse(result, gcEntries, phaseNames) {
  const { startMs, durMs, allocBytes, phases } = result.ticks;
  const n = durMs.length;
  const sorted = Float64Array.from(durMs).sort();
  const p25 = quantile(sorted, 0.25), p75 = quantile(sorted, 0.75), p95 = quantile(sorted, 0.95);
  const outlier = [], band = [];
  for (let i = 0; i < n; i++) {
    if (durMs[i] >= p95) outlier.push(i);
    else if (durMs[i] >= p25 && durMs[i] <= p75) band.push(i);
  }
  const report = {
    p25Ms: round(p25), p50Ms: round(quantile(sorted, 0.5)), p75Ms: round(p75), p95Ms: round(p95),
    p99Ms: round(quantile(sorted, 0.99)), maxMs: round(sorted[n - 1]), outlierTicks: outlier.length,
    outlierMeanMs: round(mean(outlier.map(i => durMs[i]))), bandMeanMs: round(mean(band.map(i => durMs[i]))),
  };
  if (phases) {
    report.phases = {};
    for (let p = 0; p < phaseNames.length; p++) {
      const all = mean(Array.from(phases[p])), o = mean(outlier.map(i => phases[p][i])), b = mean(band.map(i => phases[p][i]));
      if (all < 0.0005 && o < 0.0005) continue;
      report.phases[phaseNames[p]] = { meanMs: round(all), bandMs: round(b), outlierMs: round(o), excessMs: round(o - b) };
    }
  }
  if (allocBytes) {
    const kb = Array.from(allocBytes, value => value / 1024);
    report.allocKBPerTick = { mean: round(mean(kb)), band: round(mean(band.map(i => kb[i]))), outlier: round(mean(outlier.map(i => kb[i]))) };
  }
  if (gcEntries) {
    // GC overlap per tick: every entry intersecting [start, start + duration].
    const gcMs = new Float64Array(n), kinds = Array.from({ length: n }, () => new Set());
    const runStart = startMs[0], runEnd = startMs[n - 1] + durMs[n - 1];
    const inRun = gcEntries.filter(e => e.startTime + e.duration >= runStart && e.startTime <= runEnd);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const t0 = startMs[i], t1 = t0 + durMs[i];
      while (j < inRun.length && inRun[j].startTime + inRun[j].duration < t0) j++;
      for (let k = j; k < inRun.length && inRun[k].startTime <= t1; k++) {
        const e = inRun[k];
        gcMs[i] += Math.max(0, Math.min(t1, e.startTime + e.duration) - Math.max(t0, e.startTime));
        kinds[i].add(gcKind(e));
      }
    }
    const byKind = {};
    for (const e of inRun) {
      const k = gcKind(e);
      byKind[k] ??= { count: 0, totalMs: 0, maxMs: 0 };
      byKind[k].count++; byKind[k].totalMs += e.duration; byKind[k].maxMs = Math.max(byKind[k].maxMs, e.duration);
    }
    for (const k of Object.keys(byKind)) { byKind[k].totalMs = round(byKind[k].totalMs); byKind[k].maxMs = round(byKind[k].maxMs); }
    const outlierWithGc = outlier.filter(i => gcMs[i] > 0);
    const outlierKinds = {};
    for (const i of outlierWithGc) for (const k of kinds[i]) outlierKinds[k] = (outlierKinds[k] ?? 0) + 1;
    report.gc = {
      inRun: byKind,
      ticksWithGc: Array.from(gcMs).filter(v => v > 0).length,
      outlierTicksWithGc: outlierWithGc.length, outlierKinds,
      outlierGcMsMean: round(mean(outlier.map(i => gcMs[i]))),
      bandTicksWithGc: band.filter(i => gcMs[i] > 0).length, bandTicks: band.length,
    };
  }
  return report;
}

const output = new URL(`.transport-step-bench-${process.pid}.mjs`, import.meta.url);
const gcEntries = [];
const observer = watchGc ? new PerformanceObserver(list => { for (const e of list.getEntries()) gcEntries.push(e); }) : null;
try {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('transport-step-scene.ts', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'node', packages: 'external', target: 'es2022',
    define: {
      'import.meta.env.DEV': 'false', 'import.meta.env.PROD': 'true', 'import.meta.env.BASE_URL': JSON.stringify('/'),
      __RV_HAS_PRIVATE__: 'false', __RV_EMBED__: 'true', __RV_TERMS_GATE__: JSON.stringify('off'),
    },
    logLevel: 'silent',
  });
  await writeFile(output, result.outputFiles[0].contents, { flag: 'wx' });
  const { run, PHASES } = await import(output.href);
  observer?.observe({ entryTypes: ['gc'] });
  const results = profiling || probe.onRun ? run(options, probe) : run(options);
  // Observer entries arrive asynchronously; let the queue drain.
  if (observer) { await new Promise(resolve => setTimeout(resolve, 100)); observer.disconnect(); }
  if (smoke) console.log('transport-step-bench smoke OK: 2600 MUs, 130 sensors, 4 steps (no measurement).');
  else {
    const median = values => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
    const report = {
      host: hostname(), node: process.version, cpu: cpus()[0]?.model, os: `${platform()} ${release()}`,
      execArgv: process.execArgv, seed: 2297, mus: 2600, surfaces: 26, sensors: 130, dt: 1 / 60, ...options,
      dev: false, aggregation: 'median of independent runs; p95 uses nearest rank',
      probe: { phases: probe.phases, alloc: probe.alloc, gc: watchGc, gcBetween },
      results: results.map(value => ({ meanMs: round(value.meanMs), p95Ms: round(value.p95Ms) })),
      meanMs: median(results.map(value => value.meanMs)), p95Ms: median(results.map(value => value.p95Ms)),
    };
    if (profiling) report.attribution = results.map(value => analyse(value, observer ? gcEntries : null, PHASES));
    console.log(JSON.stringify(report, null, 2));
    if (rawArg) {
      const raw = results.map(value => ({
        startMs: Array.from(value.ticks?.startMs ?? []), durMs: Array.from(value.ticks?.durMs ?? []),
        allocBytes: value.ticks?.allocBytes ? Array.from(value.ticks.allocBytes) : undefined,
        phases: value.ticks?.phases ? Object.fromEntries(PHASES.map((p, i) => [p, Array.from(value.ticks.phases[i])])) : undefined,
      }));
      await writeFile(rawArg.slice(6), JSON.stringify({ report, raw, gc: gcEntries.map(e => ({ t: e.startTime, d: e.duration, kind: e.detail?.kind })) }));
    }
  }
} finally {
  await unlink(output).catch(error => { if (error.code !== 'ENOENT') throw error; });
}
