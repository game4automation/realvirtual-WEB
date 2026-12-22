// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * node scripts/perf-signal-hotpath.mjs [--signals 2000] [--ticks 5000] [--repeats 5] [--warmup 500] [--out <file.json>] [--smoke]
 *
 * Node-only numeric baseline for plan-2370. Run with --expose-gc for a GC
 * before each measured run. Fixture creation, bundling and warmup are untimed.
 * Each tick processes N signals; ns/op is elapsed nanoseconds / (ticks * N).
 * Transport frames are the signals maps consumed by parseSignalValues, with
 * half JSON numbers and half numeric strings, and no text signal names.
 * Eight prebuilt batches rotate continuously across warmup and repeats so
 * every value changes, including at run boundaries. No listeners are attached.
 * p95 uses nearest rank over runs; heap deltas include any automatic GC during
 * a run, so they may be negative. The reference sums N Float64Array elements
 * per tick and emits its checksum to keep the work observable.
 */
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCENARIOS = ['reference', 'store', 'transport-worker', 'transport-inline'];

export function parseOptions(argv) {
  const options = { signals: 2000, ticks: 5000, repeats: 5, warmup: 500, out: null, smoke: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--smoke') { options.smoke = true; continue; }
    if (!['--signals', '--ticks', '--repeats', '--warmup', '--out'].includes(flag)) {
      throw new Error(`Unknown option: ${flag}`);
    }
    const value = argv[++i];
    if (!value || !value.trim() || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    if (flag === '--out') options.out = path.resolve(value);
    else options[flag.slice(2)] = Number(value);
  }
  if (!Number.isSafeInteger(options.signals) || options.signals < 2 || options.signals % 2 !== 0) {
    throw new Error('--signals expects a positive even integer (half float, half int)');
  }
  for (const key of ['ticks', 'repeats', 'warmup']) {
    if (!Number.isSafeInteger(options[key]) || options[key] < (key === 'warmup' ? 0 : 1)) {
      throw new Error(`--${key} expects ${key === 'warmup' ? 'a nonnegative' : 'a positive'} integer`);
    }
  }
  if (options.smoke) Object.assign(options, { signals: 50, ticks: 50, repeats: 2, warmup: 10 });
  if (!Number.isSafeInteger(options.signals * options.ticks)) throw new Error('signals * ticks exceeds the safe integer range');
  return options;
}

function sortedNumbers(values) {
  if (!values.length || values.some(value => !Number.isFinite(value))) {
    throw new Error('Expected nonempty finite numbers');
  }
  return [...values].sort((a, b) => a - b);
}

function percentileSorted(sorted, fraction) {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    throw new Error('Percentile fraction must be between 0 and 1');
  }
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
}

/** Nearest-rank percentile, with a fraction in [0, 1]; does not mutate values. */
export function percentile(values, fraction) {
  return percentileSorted(sortedNumbers(values), fraction);
}

export function summarise(values) {
  const sorted = sortedNumbers(values);
  const mid = Math.floor(sorted.length / 2);
  return {
    median: sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2,
    p95: percentileSorted(sorted, 0.95), min: sorted[0], max: sorted.at(-1),
  };
}

export function buildReport(machine, params, runs, { createdAt = new Date().toISOString() } = {}) {
  const scenarios = {};
  for (const name of SCENARIOS) {
    const samples = runs[name];
    if (!Array.isArray(samples) || !samples.length || samples.length !== params.repeats) {
      throw new Error(`Expected ${params.repeats} runs for ${name}`);
    }
    if (samples.some(run => !Number.isFinite(run.nsPerOp) || run.nsPerOp <= 0 || !Number.isFinite(run.heapDeltaBytes))) {
      throw new Error(`Invalid measurements for ${name}`);
    }
    const timing = summarise(samples.map(run => run.nsPerOp));
    scenarios[name] = {
      medianNsPerOp: timing.median, p95NsPerOp: timing.p95,
      minNsPerOp: timing.min, maxNsPerOp: timing.max,
      medianHeapDeltaBytes: summarise(samples.map(run => run.heapDeltaBytes)).median,
      runs: samples.map(run => ({ ...run })),
    };
  }
  const relative = Object.fromEntries(SCENARIOS.slice(1).map(name => [
    name, scenarios[name].medianNsPerOp / scenarios.reference.medianNsPerOp,
  ]));
  return { schema: 'rv-perf-signal-hotpath/1', createdAt, machine: { ...machine }, params: { ...params }, scenarios, relative };
}

function machineMetadata() {
  const cpus = os.cpus();
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return {
    hostname: os.hostname(), os: `${os.type()} ${os.release()} ${os.arch()}`,
    cpuModel: cpus[0]?.model ?? 'unknown', cpuCount: cpus.length,
    nodeVersion: process.version, webViewerCommit: !git.error && git.status === 0 ? git.stdout.trim() || null : null,
  };
}

async function loadSourceModules() {
  // Keep esbuild lazy: importing the pure helpers never loads it or the TS modules.
  const { build } = await import('esbuild');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rv-perf-signal-hotpath-'));
  const outfile = path.join(dir, 'signal-hotpath.mjs');
  try {
    await build({
      absWorkingDir: ROOT,
      stdin: {
        contents: `export { SignalStore } from './src/core/engine/rv-signal-store.ts';
export { parseSignalValues, Coalescer } from './src/interfaces/signal-transport-core.ts';`,
        resolveDir: ROOT, sourcefile: 'signal-hotpath-entry.mjs', loader: 'js',
      },
      outfile, bundle: true, platform: 'node', format: 'esm', target: 'node18', write: true,
      // rv-debug guards window/storage already; the store also reads Vite's
      // DEV flag when recording writers. Use the production path in Node.
      define: { 'import.meta.env.DEV': 'false' }, logLevel: 'silent',
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(outfile, { force: true });
    rmdirSync(dir);
  }
}

function createFixtures(signals) {
  const names = Array.from({ length: signals }, (_, i) => `Signal${i}`);
  const batches = [], frames = [];
  for (let frame = 0; frame < 8; frame++) {
    const batch = {}, wire = {};
    for (let i = 0; i < signals; i++) {
      const value = (frame + 1) * signals + i + (i < signals / 2 ? 0.25 : 0);
      batch[names[i]] = value;
      wire[names[i]] = i < signals / 2 ? value : String(value);
    }
    batches.push(batch);
    frames.push(wire);
  }
  return { names, batches, frames };
}

function createStore(SignalStore, names) {
  const store = new SignalStore();
  for (let i = 0; i < names.length; i++) {
    store.register(names[i], `Benchmark/Signals/${names[i]}`, 0, i < names.length / 2 ? 'PLCOutputFloat' : 'PLCOutputInt');
  }
  return store;
}

function createReference(signals) {
  const values = Float64Array.from({ length: signals }, (_, i) => i + 0.5);
  return ticks => {
    let sum = 0;
    for (let tick = 0; tick < ticks; tick++) {
      for (let i = 0; i < values.length; i++) sum += values[i];
    }
    return sum;
  };
}

function createStoreRunner(SignalStore, { names, batches }) {
  const store = createStore(SignalStore, names);
  let cursor = 0;
  return ticks => {
    for (let tick = 0; tick < ticks; tick++) {
      store.setMany(batches[cursor]);
      cursor = (cursor + 1) % batches.length;
    }
    return store.get(names[0]);
  };
}

function createTransportRunner({ SignalStore, parseSignalValues, Coalescer }, { names, frames }, worker) {
  const store = worker ? null : createStore(SignalStore, names);
  const coalescer = worker ? new Coalescer() : null;
  const textNames = new Set();
  let cursor = 0;
  return ticks => {
    let checksum = 0;
    for (let tick = 0; tick < ticks; tick++) {
      // The second argument is ignored before Phase 2 and is textNames after it.
      const values = parseSignalValues(frames[cursor], textNames);
      if (worker) {
        coalescer.merge(values);
        checksum = coalescer.drain()[names[0]];
      } else {
        store.setMany(values);
      }
      cursor = (cursor + 1) % frames.length;
    }
    return worker ? checksum : store.get(names[0]);
  };
}

function measureScenario(runTicks, params) {
  runTicks(params.warmup);
  const runs = [];
  for (let repeat = 0; repeat < params.repeats; repeat++) {
    if (typeof global.gc === 'function') global.gc();
    const before = process.memoryUsage().heapUsed;
    const start = process.hrtime.bigint();
    const checksum = runTicks(params.ticks);
    const elapsedNs = Number(process.hrtime.bigint() - start);
    const heapDeltaBytes = process.memoryUsage().heapUsed - before;
    runs.push({ nsPerOp: elapsedNs / (params.ticks * params.signals), heapDeltaBytes, checksum });
  }
  return runs;
}

export async function main(argv = process.argv.slice(2)) {
  const params = parseOptions(argv);
  if (typeof global.gc !== 'function') {
    console.error('Hint: use node --expose-gc scripts/perf-signal-hotpath.mjs to collect garbage before each run.');
  }
  const machine = machineMetadata();
  const modules = await loadSourceModules();
  const fixtures = createFixtures(params.signals);
  const factories = {
    reference: () => createReference(params.signals),
    store: () => createStoreRunner(modules.SignalStore, fixtures),
    'transport-worker': () => createTransportRunner(modules, fixtures, true),
    'transport-inline': () => createTransportRunner(modules, fixtures, false),
  };
  const runs = {};
  for (const name of SCENARIOS) runs[name] = measureScenario(factories[name](), params);
  const report = buildReport(machine, params, runs);
  const json = JSON.stringify(report, null, 2) + '\n';
  if (params.out) {
    mkdirSync(path.dirname(params.out), { recursive: true });
    writeFileSync(params.out, json);
  }
  process.stdout.write(json);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(String(error)); process.exitCode = 1; });
}
