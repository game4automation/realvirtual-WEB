// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { test, expect, type Page } from 'playwright/test';

const LOADER = '/src/core/editor/rv-asset-glb-export-loader.ts';
const EXPORTER = /\/src\/core\/editor\/rv-asset-glb-export\.ts(?:\?|$)/;

async function openHarness(page: Page): Promise<void> {
  // As in feature-lazy.spec.ts, import the dev server's actual modules and
  // intercept real chunk requests. An empty page avoids unrelated warm-ups.
  await page.route('**/exporter-recovery-harness', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Exporter recovery</title>',
  }));
  await page.goto('/exporter-recovery-harness');
}

test('a failed exporter warm-up retries the real chunk with a new module-map URL', async ({ page }) => {
  const requests: string[] = [];
  await page.route(EXPORTER, route => {
    requests.push(route.request().url());
    return requests.length === 1 ? route.abort() : route.continue();
  });
  await openHarness(page);
  const failed = await page.evaluate(async (url) => {
    const loader = await import(/* @vite-ignore */ url);
    loader.warmAssetGlbExporter();
    return loader.loadAssetGlbExporter().then(() => false, () => true);
  }, LOADER);
  expect(failed).toBe(true);
  expect(requests).toHaveLength(1);
  const recovered = await page.evaluate(async (url) => {
    const loader = await import(/* @vite-ignore */ url);
    const exporter = await loader.loadAssetGlbExporter();
    return typeof exporter.exportAssetGlb;
  }, LOADER);
  expect(recovered).toBe('function');
  expect(requests).toHaveLength(2);
  const first = new URL(requests[0]);
  const retry = new URL(requests[1]);
  expect(first.searchParams.has('rv-retry')).toBe(false);
  expect(retry.searchParams.get('rv-retry')).toBe('1');
  retry.searchParams.delete('rv-retry');
  expect(retry.href).toBe(first.href);
});

test('a failed static dependency falls back to an explicit reload message after bounded retries', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => {
    if (/rv-asset-(glb-export|material)\.ts/.test(request.url())) requests.push(request.url());
  });
  await page.route(/\/src\/core\/editor\/rv-asset-material\.ts(?:\?|$)/, route => route.abort());
  await openHarness(page);
  const failures = await page.evaluate(async (url) => {
    const loader = await import(/* @vite-ignore */ url);
    const messages: string[] = [];
    for (let i = 0; i < 3; i++) {
      try {
        await loader.loadAssetGlbExporter();
        messages.push('unexpected success');
      } catch (error) {
        messages.push(error instanceof Error ? error.message : String(error));
      }
    }
    return messages;
  }, LOADER);
  expect(failures).toHaveLength(3);
  expect(failures).not.toContain('unexpected success');
  expect(failures[0]).not.toContain('Reload the page');
  expect(failures[2]).toContain('Reload the page to load the exporter');
  expect(requests.some(url => new URL(url).searchParams.has('rv-retry'))).toBe(true);
});
