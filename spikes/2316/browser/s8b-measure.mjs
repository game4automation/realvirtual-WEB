// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2316 Phase A2, S8b: drives spikes/2316/browser/s8b.html in headless Chromium (Playwright)
// against a Vite dev server that is ALREADY running, and writes phase-a2-s8b-report.json.
//
//   RV_VITE_OPEN=0 npx vite --port 5316 --strictPort        (own terminal, stop it afterwards)
//   node spikes/2316/browser/s8b-measure.mjs --port 5316 [--seconds 60] [--shots <dir>]
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; };
const port = Number(arg('--port', 5316));
const seconds = Number(arg('--seconds', 60));
const shots = arg('--shots', '');
const runs = [
  { scene: 'pendulum', seconds },
  { scene: 'circle', seconds },
  { scene: 'circle1ms', seconds },
  { scene: 'recompile', backend: 'spec', seconds: 54 },
  { scene: 'recompile', backend: 'text', seconds: 54 },
];

// Hardware GL where the machine has it; the report records which renderer really ran.
const browser = await chromium.launch({ headless: true, args: ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist'] });
const results = [];
try {
  for (const run of runs) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    const url = `http://localhost:${port}/spikes/2316/browser/s8b.html?scene=${run.scene}&seconds=${run.seconds}${run.backend ? `&backend=${run.backend}` : ''}`;
    await page.goto(url, { waitUntil: 'load' });
    if (shots) { await page.waitForTimeout(9000); await page.screenshot({ path: `${shots}/s8b-${run.scene}${run.backend ? `-${run.backend}` : ''}.png` }); }
    await page.waitForFunction(() => window.__s8b?.done === true, null, { timeout: (run.seconds + 60) * 1000, polling: 500 });
    const result = await page.evaluate(() => window.__s8b);
    results.push({ ...result, pageErrors: errors });
    console.log(`${run.scene}${run.backend ? ` (${run.backend})` : ''}: ${result.fps?.toFixed(1)} fps, interval p50 ${result.frameIntervalMs?.p50.toFixed(1)} / p95 ${result.frameIntervalMs?.p95.toFixed(1)} ms, `
      + `step/frame p50 ${result.stepMsPerFrame?.p50.toFixed(2)} / max ${result.stepMsPerFrame?.max.toFixed(2)} ms, exploded "${result.exploded ?? result.failed}"`);
    await page.close();
  }
} finally { await browser.close(); }
writeFileSync(new URL('../phase-a2-s8b-report.json', import.meta.url), JSON.stringify({ timestamp: new Date().toISOString(),
  note: 'headless Chromium via Playwright, 1280x720, Vite dev server; see gpu for the renderer that ran', results }, null, 2) + '\n');
