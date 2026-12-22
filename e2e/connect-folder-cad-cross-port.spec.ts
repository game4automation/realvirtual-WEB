// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Opt-in: use a scratch linked project, a valid CAD source, and two loopback ports.
// RV_E2E_CONNECT_URL, RV_E2E_VIEWER_URL, RV_E2E_CONNECT_FOLDER_ID,
// RV_E2E_CONNECT_CAD_SOURCE (project-relative .step/.jt/.x_t) are required.
import { expect, test } from 'playwright/test';
const gateway = process.env.RV_E2E_CONNECT_URL ?? '';
const viewer = process.env.RV_E2E_VIEWER_URL ?? '';
const folderId = process.env.RV_E2E_CONNECT_FOLDER_ID ?? '';
const source = process.env.RV_E2E_CONNECT_CAD_SOURCE ?? '';
test.skip(!gateway || !viewer || !folderId || !source, 'needs two local origins and a scratch CONNECT CAD source');
test.skip(/:(5100|5110)\b/.test(gateway), 'never use the personal CONNECT instances');
test.use({ serviceWorkers: 'block' });

test('cross-port local-page preflight and CAD path POST succeed without an API key', async ({ page }) => {
  const pageUrl = new URL(viewer); const server = new URL(gateway);
  expect(pageUrl.origin).not.toBe(server.origin);
  expect(pageUrl.hostname).toBe(server.hostname);
  const format = /\.jt$/i.test(source) ? 'jt' : /\.(x_t|x_b)$/i.test(source) ? 'xt' : 'step';
  const endpoint = `${server.origin}/project-folders/${encodeURIComponent(folderId)}/cad/${format}-to-glb`;
  const preflight = await page.request.fetch(endpoint, { method: 'OPTIONS', headers: {
    Origin: pageUrl.origin, 'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'content-type,x-rv-project-folders,x-rv-page-origin',
  } });
  expect(preflight.ok()).toBe(true);
  expect(preflight.headers()['access-control-allow-origin']).toBe(pageUrl.origin);
  const allowed = preflight.headers()['access-control-allow-headers'].toLowerCase();
  expect(allowed).toContain('x-rv-project-folders'); expect(allowed).toContain('x-rv-page-origin');
  await page.goto(viewer);
  const result = await page.evaluate(async ({ endpoint, source }) => {
    const response = await fetch(endpoint, { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-RV-Project-Folders': '1', 'X-RV-Page-Origin': location.origin,
    }, body: JSON.stringify({ relPaths: [source], quality: 'standard', upAxis: 'z' }) });
    return { status: response.status, body: await response.json() };
  }, { endpoint, source });
  expect([200, 202]).toContain(result.status);
  expect(result.body.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
});
