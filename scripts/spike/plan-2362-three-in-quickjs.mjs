// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2362 Phase 0 measurement only; the blueprint remains the product path.
 * Run from any directory: node scripts/spike/plan-2362-three-in-quickjs.mjs [output.json]
 * Three fresh runtimes per approach and memory budget; unlimited counted ticks.
 * No host functions are exposed. This script deliberately has no wall deadline.
 */
import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import { Shape, Path, ExtrudeGeometry, BoxGeometry } from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { tmpDir } from '../lib/rv-machine-paths.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const outputPath = resolve(process.argv[2] ?? join(tmpDir(), 'plan-2362-three-in-quickjs.json'));
const hostThree = { Shape, Path, ExtrudeGeometry, BoxGeometry, mergeGeometries };
const repeatCount = 3;
const unitsPerMm = 0.001;

/** Exactly 3 skids + 9 blocks + 8 boards; asymmetry exposes frame mistakes. */
function paletteBlueprint() {
  const parts = [];
  const ops = [{ op: 'shape', id: 'board', outline: 'board' }];
  const data = { board: [-600, -40, 600, -40, 600, 40, -600, 40] };
  function box(name, positionMm, x, y, z) {
    parts.push({ name, positionMm });
    ops.push({ op: 'box', into: name, dimsMm: { x, y, z } });
  }
  for (let z = 0; z < 3; z++) box('Skid' + z, [0, 11, (z - 1) * 350], 1200, 22, 100);
  for (let x = 0; x < 3; x++) {
    for (let z = 0; z < 3; z++) box('Block' + x + '_' + z, [(x - 1) * 527.5, 61, (z - 1) * 350], 145, 78, 100);
  }
  for (let x = 0; x < 3; x++) box('CrossBoard' + x, [(x - 1) * 550, 111, 0], 100, 22, 800);
  for (let z = 0; z < 5; z++) {
    const name = 'TopBoard' + z;
    parts.push({ name, positionMm: [0, 122, (z - 2) * 175] });
    ops.push({ op: 'extrude', into: name, shape: 'board', depthMm: 22, bevelMm: 2 });
  }
  return { version: 1, parts, ops, data };
}

/**
 * Inline Phase 0 executor arithmetic, shared by guest and host measurements.
 * The palette has no parent/rotation/material ops. Only geometry and transfer
 * are measured here, without product validation, scene nodes or document work.
 */
function palettePositions(bp, api, scale) {
  const shapes = new Map();
  const parts = new Map(bp.parts.map((p) => [p.name, p]));
  const owned = [];
  let merged;
  function contour(key, path) {
    const data = bp.data[key];
    path.moveTo(data[0], -data[1]);
    for (let i = 2; i < data.length; i += 2) path.lineTo(data[i], -data[i + 1]);
    path.closePath();
  }
  try {
    for (const op of bp.ops) {
      if (op.op === 'shape') {
        const shape = new api.Shape();
        contour(op.outline, shape);
        for (const key of op.holes ?? []) {
          const hole = new api.Path();
          contour(key, hole);
          shape.holes.push(hole);
        }
        shapes.set(op.id, shape);
        continue;
      }
      let geometry;
      if (op.op === 'box') {
        const box = new api.BoxGeometry(op.dimsMm.x, op.dimsMm.y, op.dimsMm.z);
        try { geometry = box.toNonIndexed(); } finally { box.dispose(); }
      } else {
        const bevel = op.bevelMm ?? 0;
        geometry = new api.ExtrudeGeometry(shapes.get(op.shape), {
          depth: op.depthMm, steps: 1, bevelEnabled: bevel > 0,
          bevelSize: bevel, bevelThickness: bevel, bevelSegments: 1, curveSegments: 4,
        });
      }
      owned.push(geometry);
      if (op.op === 'extrude') geometry.rotateX(-Math.PI / 2);
      geometry.scale(scale, scale, scale);
      const p = parts.get(op.into).positionMm;
      geometry.translate(p[0] * scale, p[1] * scale, p[2] * scale);
    }
    merged = api.mergeGeometries(owned, false);
    if (!merged) throw new Error('palette merge failed');
    const position = merged.getAttribute('position');
    return { positions: Array.from(position.array), triangles: (merged.index?.count ?? position.count) / 3 };
  } finally {
    merged?.dispose();
    for (const geometry of owned) geometry.dispose();
  }
}

const entry = `export { Shape, Path, ExtrudeGeometry, BoxGeometry } from 'three';
export { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';`;
const bundleStart = performance.now();
const bundleResult = await build({
  stdin: { contents: entry, resolveDir: repoRoot, sourcefile: 'three-subset-entry.mjs', loader: 'js' },
  bundle: true, write: false, format: 'iife', globalName: 'RVThreeSubset',
  platform: 'neutral', target: 'es2020', minify: true, legalComments: 'none',
});
const bundleBuildMs = performance.now() - bundleStart;
const bundle = bundleResult.outputFiles[0].text;
const bundleBytes = Buffer.byteLength(bundle);
const bundleGzipBytes = gzipSync(bundle).byteLength;
// Same module + variant as rv-script-sandbox.ts, without importing TS or
// changing the production sandbox. Module creation is outside timed runs.
const quickJS = await newQuickJSWASMModuleFromVariant(variant);
const rules = `${paletteBlueprint.toString()}\nfunction generate() { return paletteBlueprint(); }`;
const blueprintPrelude = 'delete globalThis.Date; delete Math.random;\n';
const directRules = `${rules}\n${palettePositions.toString()}
function executePalette() { return palettePositions(generate(), RVThreeSubset, ${unitsPerMm}); }`;

function memorySnapshot(runtime, context) {
  const memory = runtime.computeMemoryUsage();
  try { return { usage: context.dump(memory), dump: runtime.dumpMemoryUsage() }; }
  finally { memory.dispose(); }
}

/** Return an owned handle without dumping/transferring the result. */
function checkedHandle(context, result) {
  if (result.error) {
    try {
      const error = context.dump(result.error);
      throw new Error(typeof error === 'object' ? JSON.stringify(error) : String(error));
    } finally { result.error.dispose(); }
  }
  return result.value;
}

function evalDefinitions(context, source, filename) {
  checkedHandle(context, context.evalCode(source, filename, { type: 'global' })).dispose();
}

function measure(memoryLimitBytes, approach) {
  // Same boundary for both: fresh runtime/context -> usable host positions.
  // Offline esbuild/WASM-module startup, diagnostics and teardown are separate.
  const coldStart = performance.now();
  let runtime;
  let context;
  let execute;
  let jsonObject;
  let stringify;
  let guestResult;
  let ticks = 0;
  let diagnosticsMs = 0;
  const run = { ok: false, memoryLimitBytes, interruptTicks: 0 };
  try {
    runtime = quickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setMaxStackSize(512 * 1024); // same stack limit as the generator
    runtime.setInterruptHandler(() => { ticks++; return false; });
    context = runtime.newContext();
    run.runtimeSetupMs = performance.now() - coldStart;
    let compileStart = performance.now();
    if (approach === 'threeInQuickJS') {
      evalDefinitions(context, bundle, 'spike://three-subset.js');
      run.bundleEvalMs = performance.now() - compileStart;
      run.bundleInterruptTicks = ticks;
      const diagnosticStart = performance.now();
      run.memoryAfterBundle = memorySnapshot(runtime, context);
      diagnosticsMs += performance.now() - diagnosticStart;
      compileStart = performance.now();
    }
    evalDefinitions(context,
      approach === 'threeInQuickJS' ? directRules : blueprintPrelude + rules,
      approach === 'threeInQuickJS' ? 'spike://three-palette.js' : 'spike://blueprint-rules.js');
    execute = context.getProp(context.global, approach === 'threeInQuickJS' ? 'executePalette' : 'generate');
    jsonObject = context.getProp(context.global, 'JSON');
    stringify = context.getProp(jsonObject, 'stringify');
    run.ruleEvalMs = performance.now() - compileStart;
    run.compileEvalMs = (run.bundleEvalMs ?? 0) + run.ruleEvalMs;

    // Definitions are already compiled. Execute to a guest object handle;
    // JSON serialization and all result transfer belong to the next phase.
    const executionTicks = ticks;
    const executionStart = performance.now();
    guestResult = checkedHandle(context, context.callFunction(execute, context.undefined));
    run.executionMs = performance.now() - executionStart;
    run.executionInterruptTicks = ticks - executionTicks;

    const transferStart = performance.now();
    const jsonHandle = checkedHandle(context, context.callFunction(stringify, jsonObject, guestResult));
    let resultText;
    let transferred;
    try {
      resultText = context.getString(jsonHandle);
      transferred = JSON.parse(resultText);
    } finally { jsonHandle.dispose(); }
    run.resultTransferAndParseMs = performance.now() - transferStart;

    let result = transferred;
    if (approach === 'blueprint') {
      const hostStart = performance.now();
      result = palettePositions(transferred, hostThree, unitsPerMm);
      run.hostExecutionMs = performance.now() - hostStart;
    }
    run.coldStartTotalMs = performance.now() - coldStart - diagnosticsMs;
    // Report diagnostics separately; only guest heap, no host/process peak RSS.
    const diagnosticStart = performance.now();
    run.memoryAfterResult = memorySnapshot(runtime, context);
    run.memoryDiagnosticsMs = diagnosticsMs + performance.now() - diagnosticStart;
    run.resultTransferBytes = Buffer.byteLength(resultText);
    if (approach === 'blueprint') run.blueprintBytes = run.resultTransferBytes;
    run.triangles = result.triangles;
    run.vertices = result.positions.length / 3;
    if (!result.positions.every(Number.isFinite)) throw new Error('non-finite palette output');
    // Keep output numeric/compact: a deterministic numeric checksum, not the
    // potentially huge position array. Both approaches must produce the same.
    run.positionSum = result.positions.reduce((sum, value) => sum + value, 0);
    run.positionWeightedSum = result.positions.reduce((sum, value, i) => sum + value * (i + 1), 0);
    run.ok = true;
  } catch (error) {
    run.error = error instanceof Error ? error.message : String(error);
  } finally {
    run.interruptTicks = ticks;
    for (const handle of [guestResult, stringify, jsonObject, execute]) {
      try { handle?.dispose(); } catch { /* failed runs remain in the report */ }
    }
    try { context?.dispose(); } catch { /* runtime frees a poisoned heap */ }
    try { runtime?.dispose(); } catch { /* failed runs remain in the report */ }
  }
  return run;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function summarize(runs) {
  const good = runs.filter((run) => run.ok);
  const fields = [...new Set(good.flatMap((run) => Object.keys(run)))];
  const medians = {};
  // Failed/OOM repetitions are retained and never silently converted to zero.
  for (const key of fields) {
    const values = good.map((run) => run[key]);
    if (values.every((value) => typeof value === 'number' && Number.isFinite(value))) medians[key] = median(values);
  }
  for (const phase of ['memoryAfterBundle', 'memoryAfterResult']) {
    const usage = good.map((run) => run[phase]?.usage).filter(Boolean);
    if (usage.length) {
      medians[phase] = {};
      for (const key of Object.keys(usage[0])) {
        const values = usage.map((snapshot) => snapshot[key]);
        if (values.every((v) => typeof v === 'number' && Number.isFinite(v))) medians[phase][key] = median(values);
      }
    }
  }
  return { successfulRuns: good.length, runs, median: good.length === repeatCount ? medians : null };
}

const budgets = [];
for (const memoryMb of [16, 64]) {
  const memoryLimitBytes = memoryMb * 1024 * 1024;
  const direct = [];
  const blueprint = [];
  for (let repeat = 0; repeat < repeatCount; repeat++) {
    direct.push(measure(memoryLimitBytes, 'threeInQuickJS'));
    blueprint.push(measure(memoryLimitBytes, 'blueprint'));
  }
  const successful = [...direct, ...blueprint].filter((run) => run.ok);
  const reference = successful[0];
  budgets.push({
    memoryMb,
    comparableOutputs: successful.length === repeatCount * 2 && successful.every((run) =>
      run.triangles === reference.triangles && run.vertices === reference.vertices
      && Math.abs(run.positionSum - reference.positionSum) < 1e-8
      && Math.abs(run.positionWeightedSum - reference.positionWeightedSum) < 1e-6),
    threeInQuickJS: summarize(direct), blueprint: summarize(blueprint),
  });
}

const report = {
  plan: 2362, phase: 0, node: process.version, platform: process.platform, arch: process.arch,
  repeatCount, interruptBudget: 'unlimited-counted', stackLimitBytes: 512 * 1024,
  unitsPerMm, paletteParts: { skids: 3, blocks: 9, boards: 8 },
  bundle: { rawBytes: bundleBytes, gzipBytes: bundleGzipBytes, buildMs: bundleBuildMs },
  blueprintRules: { rawBytes: Buffer.byteLength(blueprintPrelude + rules), gzipBytes: gzipSync(blueprintPrelude + rules).byteLength },
  notes: [
    'Measurement only; the blueprint remains the standard implementation.',
    'Three repetitions per variant/budget; every repetition starts with a fresh runtime and context.',
    'compileEvalMs includes bundle (direct only), rules/helper definitions and callable lookup; executionMs calls the already compiled function.',
    'resultTransferAndParseMs includes guest JSON.stringify, guest-to-host string copy and host JSON.parse for BOTH variants.',
    'Direct transfers positions; blueprint transfers only the plan, then hostExecutionMs builds the same usable host positions without an extra JSON round trip.',
    'coldStartTotalMs measures fresh runtime/context creation through usable host positions: setup + all compile/eval + execution + transfer/parse + host execution (blueprint only), including intervening overhead.',
    'Both cold totals exclude offline esbuild bundling, shared WASM-module initialization, memory diagnostics, output checks/checksums and runtime teardown; this is runtime-cold, not process-cold.',
    'Direct three retains guest Date/Math.random for three UUID metadata; no host API is exposed.',
    'Blueprint rules remove Date/Math.random exactly as the production generator does.',
    'Memory snapshots describe guest QuickJS heap usage, not host three allocations or process peak RSS.',
    'Inline host comparison excludes product validation, materials, scene nodes and document operations.',
    'resultTransferBytes is the actual transferred JSON (positions for direct, plan for blueprint); the report contains only counts, timings, memory and checksums.',
  ],
  budgets,
};
const json = JSON.stringify(report, null, 2) + '\n';
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, json, 'utf8');
process.stdout.write(json);
