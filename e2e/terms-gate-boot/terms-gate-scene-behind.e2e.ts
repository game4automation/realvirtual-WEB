// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { test, expect, type Page, type Request } from 'playwright/test';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RVViewer } from '../../src/core/rv-viewer';
import { USECASE_ARRIVALS } from './usecase-arrivals';

// plan-2299 R1: exercise a hosted (non-loopback) origin, not only loopback paths. The bundle is served
// through page.route on https://demo.rv.test/ — an https origin is a secure context (crypto.subtle), which a
// plain http host alias is not; nothing touches the network for this origin.
const HOSTED = 'https://demo.rv.test/';
const dist = resolve(process.env.RV_TERMS_BOOT_DIST ?? '../dist-demo');
const NEWS_URL = 'https://news.example.invalid/usage-gate-news';
type Shell = Window & { viewer?: RVViewer; __rvUsageGate?: { readonly state: string } };
let base: string;

test.beforeAll(async () => {
  if (!existsSync(resolve(dist, 'index.html'))) throw new Error(`Missing demo build: ${dist}`);
  base = HOSTED;
});

async function fixture(page: Page): Promise<{ requests: Request[]; sockets: string[] }> {
  const requests: Request[] = [];
  const sockets: string[] = [];
  page.on('request', request => requests.push(request));
  page.on('websocket', socket => sockets.push(socket.url()));
  await page.route(/^https:\/\/demo\.rv\.test\//, async route => {
    let pathname = decodeURIComponent(new URL(route.request().url()).pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = resolve(dist, '.' + pathname);
    if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) {
      await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
      return;
    }
    await route.fulfill({ path: file, headers: { 'Cache-Control': 'no-store' } });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
  });
  const settings = JSON.parse(readFileSync(resolve(dist, 'settings.json'), 'utf8'));
  await page.route(/\/settings\.json(?:\?|$)/, async route => {
    await new Promise(resolve => setTimeout(resolve, 1500));
    await route.fulfill({ json: {
      ...settings, analytics: { ...settings.analytics, googleAnalyticsId: 'G-TEST000000' },
      news: { enabled: true, apiUrl: NEWS_URL },
      // The blocking gate is under test; the public demo build ships `termsOnFirstAction: true` (6d546b178).
      termsOnFirstAction: false,
    } });
  });
  await page.route(`${NEWS_URL}*`, route => route.abort());
  await page.route(/googletagmanager\.com|google-analytics\.com|analytics\.google\.com/, route => route.abort());
  return { requests, sockets };
}
async function loaded(page: Page): Promise<void> {
  await page.waitForFunction(() => !!(window as Shell).viewer?.currentModelUrl, undefined, { timeout: 120_000 });
  await page.evaluate(() => (window as Shell).viewer!.whenSceneReady());
  await page.waitForFunction(() => document.getElementById('loading-overlay')?.classList.contains('hidden'));
}
async function released(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const shell = window as Shell;
    return shell.__rvUsageGate?.state === 'granted' && !!shell.viewer &&
      !shell.viewer.simulationPauseReasons.includes('usage-gate');
  });
}
async function analytics(page: Page): Promise<void> {
  const root = page.locator('#rv-consent-gate-root');
  await expect(root).toBeVisible();
  await root.getByRole('button', { name: 'Accept', exact: true }).click();
  await released(page);
}
async function pose(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const viewer = (window as Shell).viewer!;
    return [...viewer.camera.position.toArray(), ...viewer.camera.quaternion.toArray(), ...viewer.controls.target.toArray()];
  });
}
function sceneRequests(requests: Request[]): string[] {
  return requests.filter(request => /\.(?:glb|gltf|bin)(?:\?|$)/i.test(request.url()))
    .map(request => request.url()).sort();
}
function allowed(request: Request): boolean {
  const url = new URL(request.url());
  if (url.origin !== new URL(base).origin || !['GET', 'HEAD'].includes(request.method())) return false;
  return url.pathname === '/'
    || /\/(?:settings|project|demo-projects|models|features|feature-chunks|index|catalog)\.json$/.test(url.pathname)
    || /^\/(?:assets|presets|demo-realvirtual|projects|library)\/.*\.json$/.test(url.pathname)
    || /\.(?:glb|gltf|bin|js|mjs|css|wasm|woff2?|ttf|png|jpe?g|webp|avif|svg|ico|hdr|exr|ktx2|webmanifest)$/.test(url.pathname);
}

test('(a)-(d) scene behind terms; input and network locked; Accept releases without a scene reload', async ({ page }) => {
  const network = await fixture(page);
  const search = USECASE_ARRIVALS[1].search;
  await page.goto(base + search + '#arrival');
  await expect(page.getByTestId('rv-terms-gate-accept')).toBeVisible();
  expect(await page.evaluate(() => (window as Shell).viewer?.currentModelUrl ?? null)).toBeNull();
  await loaded(page);
  expect(await page.evaluate(() => ({
    paused: (window as Shell).viewer!.isSimulationPaused,
    reasons: (window as Shell).viewer!.simulationPauseReasons,
  }))).toMatchObject({ paused: true, reasons: expect.arrayContaining(['usage-gate']) });
  await expect(page.locator('[data-testid="rv-terms-gate"]')).not.toHaveAttribute('aria-hidden', 'true');
  await expect(page.getByRole('dialog', { name: /Welcome/i })).toHaveCount(0);
  const beforePose = await pose(page);
  // A probe registered AFTER the gate's interceptor — like every app listener — must see nothing while
  // locked and everything once released. (Drag-orbit is not usable as proof: it does not move the
  // camera in headless Chromium even without any gate, see plan-2299 test log.)
  await page.evaluate(() => {
    const w = window as unknown as { __probe: Record<string, number> };
    w.__probe = {};
    for (const t of ['keydown', 'pointerdown', 'pointermove', 'wheel']) {
      window.addEventListener(t, () => { w.__probe[t] = (w.__probe[t] ?? 0) + 1; }, true);
    }
  });
  const probe = () => page.evaluate(() => (window as unknown as { __probe: Record<string, number> }).__probe);
  await page.keyboard.press('Space');
  await page.keyboard.press('Escape');
  const canvas = page.locator('#rv-viewport canvas').first();
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    await canvas.dispatchEvent(type, { pointerId: 1, pointerType: 'mouse', clientX: type === 'pointermove' ? 700 : 500, clientY: 350, buttons: type === 'pointerup' ? 0 : 1 });
  }
  await canvas.dispatchEvent('wheel', { deltaY: 400 });
  await page.waitForTimeout(300);
  expect(await pose(page)).toEqual(beforePose);
  expect(await probe()).toEqual({});
  expect(await page.evaluate(() => (window as Shell).viewer!.isSimulationPaused)).toBe(true);
  expect(network.sockets).toEqual([]);
  expect(network.requests.filter(request => !allowed(request)).map(request => request.url())).toEqual([]);
  expect(network.requests.some(request => /\/health|localhost:5100|google-analytics|googletagmanager/.test(request.url()))).toBe(false);

  await page.getByTestId('rv-terms-gate-not-now').click();
  await expect(page.getByTestId('rv-terms-gate')).toContainText('Nothing has been stored.');
  expect(await page.evaluate(() => localStorage.getItem('rv-terms-consent'))).toBeNull();
  expect(await page.evaluate(() => (window as Shell).__rvUsageGate!.state)).toBe('pending');
  await page.getByTestId('rv-terms-gate-back').click();
  const sceneBefore = sceneRequests(network.requests);
  expect(sceneBefore.length).toBeGreaterThan(0);
  await page.getByTestId('rv-terms-gate-accept').click();
  // Quiet onboarding (ee0befcaa): Accept alone releases usage; analytics consent is a non-blocking
  // bar, and Google Analytics stays unloaded until that bar is accepted.
  await released(page);
  expect(network.requests.some(request => /google-analytics|googletagmanager/.test(request.url()))).toBe(false);
  await analytics(page);
  await page.waitForFunction(() => !(window as Shell).viewer!.isSimulationPaused);
  const box = await canvas.boundingBox();
  await page.mouse.move(box!.x + box!.width * 0.4, box!.y + box!.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width * 0.65, box!.y + box!.height * 0.6, { steps: 12 });
  await page.mouse.up();
  await page.mouse.wheel(0, 200);
  await page.keyboard.press('KeyF');
  expect(await probe()).toMatchObject({
    keydown: expect.any(Number), pointerdown: expect.any(Number), pointermove: expect.any(Number), wheel: expect.any(Number),
  });
  expect(sceneRequests(network.requests)).toEqual(sceneBefore);
  expect(await page.evaluate(() => ({ search: location.search, hash: location.hash }))).toEqual({ search, hash: '#arrival' });
  expect(network.requests.some(request => request.url().startsWith(NEWS_URL))).toBe(true);

  // (e) stored consent: no dialog, same arrival after reload.
  await page.reload();
  await loaded(page); await released(page);
  await expect(page.getByTestId('rv-terms-gate')).toHaveCount(0);
  await page.waitForFunction(() => !(window as Shell).viewer!.isSimulationPaused);
});

test('(f) outdated terms reappear above the loaded scene', async ({ page }) => {
  await fixture(page);
  await page.addInitScript(() => localStorage.setItem('rv-terms-consent', JSON.stringify({ demo: {
    mode: 'demo', version: 'old', locale: 'en', acceptedAt: new Date().toISOString(),
  } })));
  await page.goto(base + USECASE_ARRIVALS[1].search);
  await loaded(page);
  await expect(page.getByTestId('rv-terms-gate-accept')).toBeVisible();
  expect(await page.evaluate(() => (window as Shell).viewer!.simulationPauseReasons)).toContain('usage-gate');
});

test('(g) missing document shows a retry and website link', async ({ page }) => {
  await fixture(page);
  await page.goto(base + '?doc=doc_does-not-exist&entry=usecase');
  await page.getByTestId('rv-terms-gate-accept').click();
  await analytics(page);
  await expect(page.locator('#loading-error')).toBeVisible();
  await expect(page.locator('#loading-error-detail')).toHaveText('This demo scene is not available.');
  await expect(page.locator('#loading-error-back')).toHaveAttribute('href', 'https://realvirtual.io');
  await expect(page.locator('#loading-error-back')).toBeVisible();
  await expect(page.locator('#loading-status')).toBeHidden();
  const before = page.url();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.waitForLoadState('domcontentloaded');
  expect(page.url()).toBe(before);
});

for (const [index, arrival] of USECASE_ARRIVALS.entries()) {
  test(`(h${index + 1}) ${arrival.name}`, async ({ page }, testInfo) => {
    await fixture(page);
    await page.goto(base + arrival.search);
    await page.getByTestId('rv-terms-gate-accept').click();
    await analytics(page);
    await loaded(page);
    await page.waitForFunction(mode => {
      const viewer = (window as Shell).viewer!;
      return viewer.modes.activeMode === mode && !viewer.isSimulationPaused;
    }, arrival.mode);
    await expect(page.locator('#loading-error')).toBeHidden();
    await expect(page.getByRole('dialog', { name: /Welcome/i })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`arrival-${index + 1}.png`), fullPage: true });
  });
}
