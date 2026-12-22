// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * 2026-11-16: every demo:true project the deploy shipped (`demo-projects.json`
 * of the uploaded build) is LISTED in the Projects dashboard of the live demo
 * and OPENS — its start document loads. The 6.8.0 demo lost UR10e-Workcell
 * silently; the boot smoke only ever looked at the bundled DemoRealvirtual.
 *
 * The test title is part of the runner's contract (scripts/rv-demo-smoke.mjs
 * `demoProjectTitle()`, F14) — rename both together.
 */

import { expect, test } from 'playwright/test';
import {
  blockAnalytics, collectErrors, collectNotFound, criticalErrors, disallowedNotFound, waitForViewerReady,
} from '../_viewer-ready';
import { EXPECTED_DEMO_PROJECTS, EXPECTED_DEMOS, LIVE_BASE_URL } from './_live-target';

interface ProjectManifest {
  settings?: { start?: { document?: string } };
  documents?: Array<{ id?: string; name?: string; path?: string; devOnly?: boolean }>;
}

for (const project of EXPECTED_DEMO_PROJECTS) {
  test(`lists and opens demo project ${project.code}`, async ({ page, request }, testInfo) => {
    test.setTimeout(240_000);
    const errors = collectErrors(page);
    const notFound = collectNotFound(page);
    await blockAnalytics(page);

    // The served discovery list and manifest name the project and its start document.
    const list = await (await request.get(`${LIVE_BASE_URL}demo-projects.json`, { headers: { 'Cache-Control': 'no-cache' } })).json();
    expect((list.projects ?? []).map((p: { code: string }) => p.code), 'demo-projects.json lists the project').toContain(project.code);
    const manifestRes = await request.get(`${LIVE_BASE_URL}projects/${project.code}/project.json`, { headers: { 'Cache-Control': 'no-cache' } });
    expect(manifestRes.ok(), `projects/${project.code}/project.json`).toBe(true);
    const manifest = await manifestRes.json() as ProjectManifest;
    const docs = (manifest.documents ?? []).filter((d) => d.devOnly !== true && d.path && d.name);
    const start = docs.find((d) => d.id === manifest.settings?.start?.document) ?? docs[0];
    expect(start, 'the project has a start document').toBeTruthy();

    // Listed: the Projects dashboard's project list shows it.
    await page.goto(`?doc=${encodeURIComponent(EXPECTED_DEMOS.hmi)}&welcome=0`, { waitUntil: 'domcontentloaded' });
    await waitForViewerReady(page);
    await page.locator('[aria-label^="Projects"]').first().click();
    await page.locator('[aria-label="Back to projects"]').first().click();
    const card = page.getByText(project.name, { exact: true }).first();
    await expect(card, `"${project.name}" in the project list`).toBeVisible({ timeout: 30_000 });

    // Opens: the project opens and its start document loads.
    await card.click();
    await page.getByText(start!.name!, { exact: true }).last().dblclick({ timeout: 30_000 });
    const want = `rvproject:${start!.path}`;
    await waitForViewerReady(page, { modelUrl: want, timeoutMs: 150_000, notices: [] });

    const shot = testInfo.outputPath(`${project.code}.png`);
    await page.screenshot({ path: shot });
    await testInfo.attach(`${project.code}-screenshot`, { path: shot, contentType: 'image/png' });
    await testInfo.attach(`${project.code}-open`, {
      body: JSON.stringify({ project, start, notFound, rawErrors: errors }, null, 2), contentType: 'application/json',
    });
    expect(disallowedNotFound(notFound, LIVE_BASE_URL), '404 outside the allowlist').toEqual([]);
    expect(criticalErrors(errors), 'page/console errors while opening the demo project').toEqual([]);
  });
}
