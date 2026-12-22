// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { test, expect } from 'playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RVViewer } from '../../src/core/rv-viewer';
import { startStaticServer, type StaticServer } from './_static-server';

const dist = resolve(process.env.RV_TERMS_BOOT_DIST ?? '../dist-demo');
let server: StaticServer;
test.beforeAll(async () => { server = await startStaticServer(dist); });
test.afterAll(async () => { await server?.close(); });

test('narrow window (600 px), fresh storage: no left panel open after start', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 900 });
  const settings = JSON.parse(readFileSync(resolve(dist, 'settings.json'), 'utf8'));
  await page.route(/\/settings\.json(?:\?|$)/, route => route.fulfill({ json: {
    ...settings, termsOnFirstAction: true,
  } }));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.goto(server.baseUrl);
  await page.waitForFunction(() => !!(window as Window & { viewer?: RVViewer }).viewer, undefined, { timeout: 120_000 });
  await page.evaluate(async () => {
    const viewer = (window as Window & { viewer: RVViewer }).viewer;
    await viewer.whenDocumentOpened();
    await viewer.whenSceneReady();
  });
  expect(await page.evaluate(() => (window as Window & { viewer: RVViewer }).viewer.leftPanelManager.activePanel)).toBeNull();
  await expect(page.locator('[data-rv-usage-gate]')).toHaveCount(0);
  await expect(page.getByTestId('rv-demo-welcome')).toHaveCount(0);
});
