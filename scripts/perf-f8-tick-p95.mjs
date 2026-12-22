// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2676 F8 cost gate: fixed-tick time p95 at x1 with and without the per-step
 * matrix snapshot (`SimulationLoop.onStepBoundary` = `scene.updateMatrixWorld()` before
 * steps 1..N of a block). Abort threshold of the plan: p95 grows by more than 3 %.
 *
 * NOT part of any suite. Heavy (real scenes in a real browser): run on a quiet machine
 * only, inside the orchestrator's load window, through the test lock.
 *
 * Two ways to get "before":
 *
 *  A. toggle (default, one server, this branch): "after" = the hook as boot wires it,
 *     "before" = the hook set to null for that window. Without the hook every step
 *     takes the plan-2330 3b path unchanged (chain refresh on steps 1..N) - the
 *     origin/main code path; the only extra work left is one boolean read per helper call.
 *       npm run dev -- --port 5199 --strictPort                      (this worktree, own terminal)
 *       node scripts/with-test-lock.mjs scripts/perf-f8-tick-p95.mjs --after-url http://127.0.0.1:5199
 *
 *  B. urls (two builds): a second dev server on an origin/main checkout of BOTH repos
 *     (W + P side by side, e.g. `git worktree add --detach <dir> origin/main` in each repo),
 *       node scripts/with-test-lock.mjs scripts/perf-f8-tick-p95.mjs \
 *         --before-url http://127.0.0.1:5198 --after-url http://127.0.0.1:5199
 *
 * Options: --scenes delta,palletyard  --seconds 30 (per window)  --settle 10 (s after load)
 *   --repeats 3 (ABAB, interleaved)  --hz <n> (informational: force a step rate, e.g. 240
 *   = 4 steps per frame, shows the walk cost the speed factor will pay; not the gate)
 *   --delta-query / --palletyard-query (override the deep links)  --headless  --out <file.json>
 *
 * Measured per fixed step in the page: duration of `loop.onFixedUpdate` plus a preceding
 * `onStepBoundary` walk (the F8 cost lands on the step it serves). Reports p50/p95/p99/mean,
 * the number of multi-step blocks and walks, and `crossOriginIsolated` (without it Chromium
 * quantises performance.now() to 0.1 ms - the p95 then moves in 0.1 ms steps; compare
 * medians over the repeats, never a single window).
 */

import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpDir } from './lib/rv-machine-paths.mjs';

const SCENES = {
  // Private projects/DeltaPackaging: project id + start document from its project.json.
  delta: '?project=prj_mwe0gx86_pdud13&doc=doc_untitled-glb-2_g8i0ks',
  // public/demo-realvirtual/project.json (prj_sample): Pallet Yard.
  palletyard: '?project=prj_sample&doc=doc_palletyard_hzmdb6',
};
const THRESHOLD_PCT = 3;

function parseArgs(argv) {
  const o = { scenes: ['delta', 'palletyard'], seconds: 30, settle: 10, repeats: 3, hz: null,
    beforeUrl: null, afterUrl: 'http://127.0.0.1:5199', headless: false, out: null, query: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === '--scenes') o.scenes = v().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--seconds') o.seconds = Number(v());
    else if (a === '--settle') o.settle = Number(v());
    else if (a === '--repeats') o.repeats = Number(v());
    else if (a === '--hz') o.hz = Number(v());
    else if (a === '--before-url') o.beforeUrl = v();
    else if (a === '--after-url') o.afterUrl = v();
    else if (a === '--headless') o.headless = true;
    else if (a === '--out') o.out = v();
    else if (a.endsWith('-query')) o.query[a.slice(2, -6)] = v();
    else throw new Error(`unknown option ${a}`);
  }
  for (const s of o.scenes) if (!SCENES[s] && !o.query[s]) throw new Error(`unknown scene ${s}`);
  return o;
}

/** Runs in the page: one measurement window. `variant` = 'after' | 'before-toggle' | 'plain'. */
async function measureWindow(page, variant, seconds, hz) {
  return page.evaluate(async ([variant, seconds, hz]) => {
    const loop = window.viewer.loop;
    const origFixed = loop.onFixedUpdate;
    const hasHook = 'onStepBoundary' in loop;
    const origHook = hasHook ? loop.onStepBoundary : null;
    const origHz = 1 / loop.fixedTimeStep;
    if (hz) loop.setFixedTimeStepHz(hz);
    const durations = [];
    let pendingWalk = 0, walks = 0, multiBlocks = 0, inBlock = 0;
    if (hasHook) {
      const hook = variant === 'before-toggle' ? null : origHook;
      loop.onStepBoundary = hook === null ? null : () => {
        const t0 = performance.now(); hook(); pendingWalk += performance.now() - t0; walks++;
      };
    }
    loop.onFixedUpdate = (dt) => {
      const t0 = performance.now();
      origFixed(dt);
      durations.push(performance.now() - t0 + pendingWalk);
      pendingWalk = 0;
      if (inBlock++ === 1) multiBlocks++;
    };
    const origBlockEnd = loop.onBlockEnd;
    loop.onBlockEnd = () => { inBlock = 0; origBlockEnd(); };
    await new Promise((r) => setTimeout(r, seconds * 1000));
    loop.onFixedUpdate = origFixed;
    loop.onBlockEnd = origBlockEnd;
    if (hasHook) loop.onStepBoundary = origHook;
    if (hz) loop.setFixedTimeStepHz(origHz);
    const s = durations.slice().sort((a, b) => a - b);
    const q = (p) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN);
    return { variant, hook: hasHook, ticks: s.length, multiBlocks, walks,
      p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s.at(-1) ?? NaN,
      mean: s.reduce((a, b) => a + b, 0) / (s.length || 1),
      paused: !!loop.isPaused, stepHz: Math.round(1 / loop.fixedTimeStep),
      crossOriginIsolated: !!window.crossOriginIsolated };
  }, [variant, seconds, hz]);
}

async function openScene(browser, base, query, settle) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base.replace(/\/$/, '')}/${query}`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await page.waitForFunction(() => window.viewer?.loop && window.viewer.currentModelRoot, null,
    { timeout: 180_000, polling: 500 });
  await page.waitForTimeout(settle * 1000);
  return { page, errors };
}

const median = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); const m = s.length >> 1;
  return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : NaN; };

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const mode = o.beforeUrl ? 'urls' : 'toggle';
  const browser = await chromium.launch({ headless: o.headless, args: [
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'] });
  const results = [];
  try {
    for (const scene of o.scenes) {
      const query = o.query[scene] ?? SCENES[scene];
      const windows = [];
      if (mode === 'toggle') {
        const { page, errors } = await openScene(browser, o.afterUrl, query, o.settle);
        for (let r = 0; r < o.repeats; r++) {
          // Interleaved and order-alternating, so drift hits both variants alike.
          const order = r % 2 === 0 ? ['before-toggle', 'after'] : ['after', 'before-toggle'];
          for (const v of order) windows.push({ repeat: r, ...(await measureWindow(page, v, o.seconds, o.hz)) });
        }
        if (errors.length) console.warn(`[${scene}] page errors: ${errors.slice(0, 3).join(' | ')}`);
        await page.close();
      } else {
        for (let r = 0; r < o.repeats; r++) {
          const order = r % 2 === 0 ? [['before', o.beforeUrl], ['after', o.afterUrl]] : [['after', o.afterUrl], ['before', o.beforeUrl]];
          for (const [label, url] of order) {
            const { page } = await openScene(browser, url, query, o.settle);
            const w = await measureWindow(page, 'plain', o.seconds, o.hz);
            windows.push({ repeat: r, ...w, variant: label });
            await page.close();
          }
        }
      }
      const pick = (prefix, key) => median(windows.filter((w) => w.variant.startsWith(prefix)).map((w) => w[key]));
      const before = { p50: pick('before', 'p50'), p95: pick('before', 'p95'), p99: pick('before', 'p99'), mean: pick('before', 'mean') };
      const after = { p50: pick('after', 'p50'), p95: pick('after', 'p95'), p99: pick('after', 'p99'), mean: pick('after', 'mean') };
      const deltaP95Pct = ((after.p95 - before.p95) / before.p95) * 100;
      const zeroTicks = windows.some((w) => w.ticks === 0);
      results.push({ scene, query, mode, hz: o.hz, before, after, deltaP95Pct,
        verdict: zeroTicks ? 'INVALID (a window ran no fixed step - simulation paused?)'
          : o.hz ? 'INFO (forced step rate, not the x1 gate)'
          : deltaP95Pct > THRESHOLD_PCT ? `STOP (> ${THRESHOLD_PCT} %: ask the orchestrator)` : 'OK',
        windows });
      const f = (x) => (Number.isFinite(x) ? x.toFixed(3) : 'n/a');
      console.log(`\n[${scene}] mode=${mode}${o.hz ? ` hz=${o.hz}` : ''} p95 before ${f(before.p95)} ms -> after ${f(after.p95)} ms `
        + `(${f(deltaP95Pct)} %), mean ${f(before.mean)} -> ${f(after.mean)} ms: ${results.at(-1).verdict}`);
      for (const w of windows) {
        console.log(`  r${w.repeat} ${w.variant.padEnd(13)} ticks ${w.ticks} multi ${w.multiBlocks} walks ${w.walks} `
          + `p50 ${f(w.p50)} p95 ${f(w.p95)} p99 ${f(w.p99)} max ${f(w.max)} hook=${w.hook} coi=${w.crossOriginIsolated}`);
      }
    }
  } finally {
    await browser.close();
  }
  const report = { plan: 'plan-2676 F8', createdAt: new Date().toISOString(), host: os.hostname(),
    cpu: os.cpus()[0]?.model ?? '?', thresholdPct: THRESHOLD_PCT, options: o, results };
  const out = o.out ?? path.join(tmpDir(), 'perf-f8', `f8-tick-p95-${report.createdAt.replace(/[:.]/g, '-')}.json`);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log(`\nreport: ${out}`);
  if (results.some((r) => r.verdict.startsWith('STOP') || r.verdict.startsWith('INVALID'))) process.exitCode = 2;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
