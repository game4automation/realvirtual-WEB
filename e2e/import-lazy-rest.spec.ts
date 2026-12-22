// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Set RV_IMPORT_LAZY_URL to the CONNECT 5100 dev URL for the acceptance run.
// The request assertions require Vite module URLs, as in feature-lazy.spec.ts.
import { test, expect, type Page } from 'playwright/test';
import { answerConsentGate, dismissStartupNotices, waitForViewerReady } from './_viewer-ready';
import type { RVViewer } from '../src/core/rv-viewer';

const START_URL = process.env.RV_IMPORT_LAZY_URL ?? '/?model=DemoRealvirtualWeb.glb&consent=decline';
const RUNTIME = /(?:usd-import|fbx-import|dxf-import|aml-import|aml-attributes|asset-manager-import)\.body|(?:usd|fbx|dxf|aml)-import-provider|asset-manager-provider|\/simready-import\.ts/;
const ASSET_BODY = /asset-manager-import\.body/;
type TestWindow = Window & { viewer: RVViewer; importStore2659?: object };

async function state(page: Page, id: string) {
  return page.evaluate(id => (window as TestWindow).viewer?.features?.statuses().find(row => row.id === id)?.state, id);
}

test('boot without SimReady parts loads no import runtime; editor activates the tabs', async ({ page }) => {
  test.setTimeout(240_000);
  const requests: string[] = [];
  page.on('request', request => { if (RUNTIME.test(request.url())) requests.push(request.url()); });
  await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
  await waitForViewerReady(page);
  // A1: the boot (no Editor, no SimReady parts) requests none of the import runtime, including
  // simready-import.ts. After the Editor switch simready-import.ts MAY load: simready-editor-import
  // (plan-2632, mode:editor) needs the pipeline for its own Editor import.
  expect(requests).toEqual([]);
  expect(await state(page, 'usd-import')).toBe('declared');
  await page.evaluate(() => (window as TestWindow).viewer.modes.setModeAsync('editor'));
  for (const id of ['usd-import', 'fbx-import', 'dxf-import', 'asset-manager-import']) {
    expect(await state(page, id)).toBe('active');
  }
  const providers = await page.evaluate(async () => {
    const { importProviderRegistry } = await import('/src/core/import/rv-import-provider.ts');
    return importProviderRegistry.list().map(provider => provider.id);
  });
  expect(providers).toEqual(expect.arrayContaining(['usd', 'fbx', 'dxf', 'unity-asset-manager', 'step', 'jt', 'onshape']));
});

test('USD menu outside the Editor opens USD with all command-triggered tabs', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
  await waitForViewerReady(page);
  const mode = await page.evaluate(() => (window as TestWindow).viewer.modes.activeMode);
  expect(mode).not.toBe('editor');
  await page.getByTestId('usd-tool-button').click();
  await page.getByRole('menuitem', { name: /Import USD scene/ }).click();
  const fileViewReleased = await page.evaluate(async () => {
    const { isReleased } = await import('/src/core/rv-release-gate.ts');
    return isReleased('import.fileTab');
  });
  if (fileViewReleased) {
    await expect(page.getByRole('tab')).toHaveCount(0);
    await expect(page.getByText('From:', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Asset Manager', exact: true })).toBeVisible();
    await expect(page.getByText('Drop files or folders here')).toBeVisible();
  } else {
    await expect(page.getByRole('tab', { name: 'USD', exact: true })).toHaveAttribute('aria-selected', 'true');
    for (const name of ['STEP', 'FBX', 'DXF', 'Asset Manager']) {
      await expect(page.getByRole('tab', { name, exact: true })).toBeVisible();
    }
  }
  expect(await page.evaluate(() => (window as TestWindow).viewer.modes.activeMode)).toBe(mode);
});

test('doc=new in editor mode has the import providers ready before the initial dialog', async ({ page }) => {
  test.setTimeout(240_000);
  const url = new URL(START_URL, 'http://fixture.invalid');
  url.searchParams.delete('model');
  url.searchParams.set('doc', 'new');
  url.searchParams.set('mode', 'editor');
  await page.goto(url.origin === 'http://fixture.invalid' ? `${url.pathname}${url.search}` : url.href,
    { waitUntil: 'domcontentloaded' });
  await answerConsentGate(page);
  await dismissStartupNotices(page);
  await expect.poll(() => state(page, 'usd-import'), { timeout: 120_000 }).toBe('active');
  for (const id of ['fbx-import', 'dxf-import', 'asset-manager-import']) expect(await state(page, id)).toBe('active');
  // The providers are registered before boot opens the dialog (ensureForMode precedes
  // requestUnifiedImportOpen). The dialog itself is not asserted here: on the e2e dev server this
  // projectless start stays on the splash before any dialog, independent of plan-2659.
  const providers = await page.evaluate(async () => {
    const { importProviderRegistry } = await import('/src/core/import/rv-import-provider.ts');
    return importProviderRegistry.list().map(provider => provider.id);
  });
  expect(providers).toEqual(expect.arrayContaining(['usd', 'fbx', 'dxf', 'unity-asset-manager', 'step', 'jt', 'onshape']));
});

test('a saved SimReady project loads its pipeline on restoration and shows the placed part', async ({ page }) => {
  test.skip(!process.env.RV_IMPORT_LAZY_SIMREADY_URL || !process.env.RV_IMPORT_LAZY_SIMREADY_PART,
    'Acceptance supplies an internal saved SimReady project URL and its placed node name');
  test.setTimeout(240_000);
  const requests: string[] = [];
  page.on('request', request => { if (/\/simready-import\.ts/.test(request.url())) requests.push(request.url()); });
  await page.goto(process.env.RV_IMPORT_LAZY_SIMREADY_URL!, { waitUntil: 'domcontentloaded' });
  await waitForViewerReady(page);
  await page.evaluate(() => (window as TestWindow).viewer.whenSceneReady());
  expect(requests.length).toBeGreaterThan(0);
  expect(await page.evaluate(name => {
    const viewer = (window as TestWindow).viewer;
    const part = viewer.currentModelRoot?.getObjectByName(name!);
    let visible = !!part;
    part?.traverseAncestors(parent => { if (!parent.visible) visible = false; });
    return { visible: visible && part?.visible, editor: viewer.modes.activeMode === 'editor' };
  }, process.env.RV_IMPORT_LAZY_SIMREADY_PART)).toEqual({ visible: true, editor: false });
});

test('real Asset Manager chunk failure and cache-bust Retry preserve the startup store', async ({ page }) => {
  test.setTimeout(240_000);
  const urls: string[] = [];
  page.on('request', request => urls.push(request.url()));
  await page.route(ASSET_BODY, route => route.abort());
  await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
  await waitForViewerReady(page);
  const slotUrl = urls.find(url => /\/cloud-store-slot\.ts(?:\?|$)/.test(url));
  expect(slotUrl).toBeTruthy();
  await page.evaluate(async url => {
    const slot = await import(/* @vite-ignore */ url!);
    const target = window as TestWindow;
    target.importStore2659 = slot.getCloudStore(target.viewer);
    if (!target.importStore2659) throw new Error('Acceptance requires the layout planner cloud store');
    await target.viewer.features.ensure('asset-manager-import', 'command:import.open').catch(() => {});
  }, slotUrl);
  expect(await state(page, 'asset-manager-import')).toBe('failed');
  const action = await page.evaluate(async () => {
    const { getProblems } = await import('/src/core/hmi/problems-store.ts');
    return getProblems().find(row => row.id === 'feature-load-failed:asset-manager-import')?.action;
  });
  expect(action?.commandId).toBe('feature.retry');
  await page.unroute(ASSET_BODY);
  await page.evaluate(async action => {
    const { commandRegistry } = await import('/src/core/hmi/rv-command-registry.ts');
    await commandRegistry.execute(action!.commandId, action!.args, { viewer: (window as TestWindow).viewer, origin: 'ui' });
  }, action);
  expect(await state(page, 'asset-manager-import')).toBe('active');
  expect(urls.some(url => ASSET_BODY.test(url) && url.includes('rv-retry='))).toBe(true);
  const result = await page.evaluate(async url => {
    const slot = await import(/* @vite-ignore */ url!);
    const { importProviderRegistry } = await import('/src/core/import/rv-import-provider.ts');
    const target = window as TestWindow;
    const store = slot.getCloudStore(target.viewer);
    let reads = 0;
    const original = store.getSnapshot;
    store.getSnapshot = () => { reads++; return original(); };
    try {
      const provider = importProviderRegistry.get('unity-asset-manager');
      return { same: store === target.importStore2659, tab: typeof provider?.renderConfigTab,
        availability: provider?.availability(), reads };
    } finally { store.getSnapshot = original; }
  }, slotUrl);
  expect(result).toMatchObject({ same: true, tab: 'function' });
  expect(result.reads).toBeGreaterThan(0);
});
