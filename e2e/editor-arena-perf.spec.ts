// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-766 §9.9 — the acceptance harness of Sektion 1 as a spec.
 *
 * The FA-11 workcell (the acceptance model) in the editor with arenas: render CPU
 * median over 20 orbit frames (`renderer.render` wrapped with
 * `performance.now()`, summed over every pass of a frame), draw calls
 * (`renderer.info.render.calls` after `info.reset()`), hover latency at 12
 * raster points, and the same orbit in capture mode (the unbatched tree) as
 * the in-run reference. Thresholds are the plan's NFR: ≤ 10 ms, ≤ 150 calls.
 *
 * The cage line (the stress model, ≤ 150 ms Richtwert, not an acceptance limit) runs
 * only with `RV_E2E_ARENA_STRESS=1` — its load alone takes a minute.
 *
 * Skips without the private project assets: the models are customer data and
 * live in the private sibling repository only. The public tree names them by
 * neutral id (`fa11-workcell`, `cageline`); the private sibling maps the ids to
 * its files (`tests/reference-models.json`, scripts/lib/rv-private-reference-models.mjs).
 */

import { test, expect } from 'playwright/test';
import { HAS_PRIVATE_SOURCE } from './private-module-url';
import { enterEditorOn, installArenaHarness } from './_editor-arena';
import { privateReferenceModel } from '../scripts/lib/rv-private-reference-models.mjs';

const WORKCELL = privateReferenceModel('fa11-workcell');
const HAS_WORKCELL = !!WORKCELL?.exists;

const CAGELINE = privateReferenceModel('cageline');
const HAS_CAGELINE = !!CAGELINE?.exists;
const RUN_STRESS = process.env.RV_E2E_ARENA_STRESS === '1';

interface PerfReading {
  arena: { renderMsMedian: number; renderMsP95: number; callsMedian: number };
  unbatched: { renderMsMedian: number; renderMsP95: number; callsMedian: number };
  hover: { medianMs: number; p95Ms: number; hits: number };
  buildMs: number;
}

async function measure(page: import('playwright/test').Page, frames = 20): Promise<PerfReading> {
  await installArenaHarness(page);
  return page.evaluate(async (n) => {
    const w = window as any;
    const v = w.viewer;
    const H = w.__rvArena;
    await H.orbit(3);
    const arena = await H.orbit(n);
    const hover = H.hover(12);
    v.editorArena.enterCapture();
    await H.orbit(2);
    const unbatched = await H.orbit(n);
    v.editorArena.leaveCapture();
    const t0 = performance.now();
    v.editorArena.rebuild();
    const buildMs = performance.now() - t0;
    await H.frame();
    return { arena, unbatched, hover, buildMs };
  }, frames);
}

test.describe('plan-766 — editor arena performance harness', () => {
  test.skip(!HAS_PRIVATE_SOURCE || !HAS_WORKCELL, 'needs the private sibling repository with the FA-11 workcell reference model');
  test.setTimeout(300_000);

  test('FA-11 workcell: render CPU ≤ 10 ms and ≤ 150 draw calls per frame', async ({ page }, info) => {
    const stats = await enterEditorOn(page, `/?model=${WORKCELL!.url}`, {
      builtin: { url: WORKCELL!.url, name: WORKCELL!.name },
      rootMatch: WORKCELL!.rootMatch ?? 'FA-11',
      timeoutMs: 180_000,
    });
    const r = await measure(page);
    info.annotations.push({ type: 'arena-perf', description: JSON.stringify({ stats, ...r }) });
    expect(stats.arenas).toBeGreaterThan(0);
    expect(r.arena.callsMedian, 'draw calls per frame (all passes)').toBeLessThanOrEqual(150);
    expect(r.arena.renderMsMedian, 'render CPU median over 20 orbit frames').toBeLessThanOrEqual(10);
    // The in-run reference: the arenas must beat the unbatched tree clearly.
    expect(r.arena.renderMsMedian * 3).toBeLessThan(r.unbatched.renderMsMedian);
    expect(r.hover.hits).toBeGreaterThan(0);
    expect(r.buildMs, 'arena build (plan budget 0.2 s)').toBeLessThanOrEqual(400);
  });

  test('cage line (stress, RV_E2E_ARENA_STRESS=1): render CPU ≤ 150 ms', async ({ page }, info) => {
    test.skip(!RUN_STRESS || !HAS_CAGELINE, 'stress model: set RV_E2E_ARENA_STRESS=1 (and have the cageline reference model)');
    test.setTimeout(600_000);
    const stats = await enterEditorOn(page, `/?model=${CAGELINE!.url}`, {
      builtin: { url: CAGELINE!.url, name: CAGELINE!.name },
      rootMatch: CAGELINE!.rootMatch ?? CAGELINE!.name,
      timeoutMs: 300_000,
    });
    const r = await measure(page, 10);
    info.annotations.push({ type: 'arena-perf', description: JSON.stringify({ stats, ...r }) });
    expect(r.arena.renderMsMedian, 'render CPU median (Richtwert)').toBeLessThanOrEqual(150);
    expect(r.arena.renderMsMedian * 3).toBeLessThan(r.unbatched.renderMsMedian);
    expect(r.buildMs, 'arena build (plan budget 1 s)').toBeLessThanOrEqual(1500);
  });
});
