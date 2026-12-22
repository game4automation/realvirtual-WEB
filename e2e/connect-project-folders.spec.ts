// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — CONNECT-managed project folders end to end: a REAL CONNECT, the real
 * file routes, the handle shim, two independent clients.
 *
 * ## How to run it (not part of the default E2E run — every test skips without the env below)
 *
 * It needs a running CONNECT that serves (embedded) or proxies (dev mode) this viewer, on a FREE
 * port — never 5100 or 5110, which belong to the user's own instances. Before the run:
 *
 *  1. Start CONNECT on a free port P (Windows; project folders are Windows-only in v1), e.g. a
 *     worktree session instance, in dev mode in front of this checkout's Vite, or embedded.
 *  2. Register the installation (community registration), or the routes answer LICENSE_REQUIRED.
 *  3. Approve a root in the tray (Details > Project folders > Approved roots) that contains a
 *     scratch project folder with a `project.json` and one `models/e2e.glb` (any bytes).
 *  4. Link it from a local agent: the CONNECT gateway MCP tool `project_link(path)` (MCP write
 *     access on). Note the returned `lpf_…` id.
 *  5. Run, against that CONNECT's own origin (use 127.0.0.1 or localhost, never [::1]), through the
 *     repository's test wrapper (`npm run e2e` = `with-test-lock.mjs playwright test`):
 *       RV_E2E_CONNECT_URL=http://127.0.0.1:P RV_E2E_CONNECT_FOLDER_ID=lpf_… \
 *       RV_TEST_UNATTENDED=1 npm run e2e -- e2e/connect-project-folders.spec.ts --project=chromium
 *     The shim test additionally needs DEV mode (Vite behind the CONNECT dev proxy), because it
 *     imports the shim's source module in the page; set RV_E2E_CONNECT_DEV=1 for it.
 *
 * The tests write `models/e2e.glb` and `e2e-*.json` in the linked folder only.
 */

import { expect, test, type Page } from 'playwright/test';
import { waitForViewerReady } from './_viewer-ready';

const BASE = process.env.RV_E2E_CONNECT_URL ?? '';
const FOLDER = process.env.RV_E2E_CONNECT_FOLDER_ID ?? '';
const DEV = process.env.RV_E2E_CONNECT_DEV === '1';

test.skip(!BASE || !FOLDER, 'needs RV_E2E_CONNECT_URL and RV_E2E_CONNECT_FOLDER_ID (see the file header)');
test.skip(/:(5100|5110)\b/.test(BASE), 'never against port 5100 or 5110');
test.use({ baseURL: BASE, serviceWorkers: 'block' });

/** One same-origin request from the page, with the two own headers the routes require. */
async function call(page: Page, method: string, route: string, init: { headers?: Record<string, string>; body?: string } = {}) {
  return page.evaluate(async ({ method, route, init }) => {
    const response = await fetch(`${location.origin}/project-folders${route}`, {
      method,
      headers: { 'X-RV-Project-Folders': '1', 'X-RV-Page-Origin': location.origin, ...init.headers },
      body: init.body,
      cache: 'no-store',
    });
    return { status: response.status, etag: response.headers.get('ETag'), text: await response.text() };
  }, { method, route, init });
}

async function sha256(text: string): Promise<string> {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('rv-welcome-dismissed', '1'));
  await page.goto('/');
});

test('the own page lists the linked folder, reads its tree and a file', async ({ page }) => {
  const list = await call(page, 'GET', '');
  expect(list.status).toBe(200);
  const rows = JSON.parse(list.text).folders as Array<{ id: string; state: string }>;
  expect(rows.find(r => r.id === FOLDER)?.state).toBe('ready');

  const tree = await call(page, 'GET', `/${FOLDER}/tree`);
  expect(tree.status).toBe(200);
  expect(tree.text.endsWith('"truncated":false}')).toBe(true);

  const manifest = await call(page, 'GET', `/${FOLDER}/files/project.json`);
  expect(manifest.status).toBe(200);
  expect(manifest.etag).toBe(`"${await sha256(manifest.text)}"`);
});

test('two independent clients deliberately overwrite: the later write wins', async ({ browser }) => {
  const a = await (await browser.newContext({ baseURL: BASE, serviceWorkers: 'block' })).newPage();
  const b = await (await browser.newContext({ baseURL: BASE, serviceWorkers: 'block' })).newPage();
  await a.goto('/');
  await b.goto('/');
  const path = `/${FOLDER}/files/e2e-race.json`;
  const seeded = await call(a, 'PUT', path, { headers: { 'X-RV-Overwrite': 'any' }, body: '{"v":0}' });
  expect(seeded.status).toBe(200);
  const first = await call(a, 'PUT', path, { headers: { 'X-RV-Overwrite': 'any' }, body: '{"v":"A"}' });
  const second = await call(b, 'PUT', path, { headers: { 'X-RV-Overwrite': 'any' }, body: '{"v":"B"}' });
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect((await call(a, 'GET', path)).text).toBe('{"v":"B"}');
  expect((await call(a, 'PUT', path, { headers: { 'If-None-Match': '*' }, body: 'existing target' })).status).toBe(412);
  expect((await call(a, 'GET', path)).text).toBe('{"v":"B"}');

  // A write without an expectation is refused; a delete needs one too.
  expect((await call(a, 'PUT', path, { body: 'x' })).status).toBe(428);
  expect((await call(a, 'DELETE', path)).status).toBe(428);
  expect((await call(a, 'DELETE', path, { headers: { 'X-RV-Overwrite': 'any' } })).status).toBe(204);
  await a.context().close();
  await b.context().close();
});

test('the shim: two handles on the same folder, the later write wins', async ({ page }) => {
  test.skip(!DEV, 'needs dev mode (RV_E2E_CONNECT_DEV=1) to import the shim source in the page');
  const result = await page.evaluate(async (folderId) => {
    const client = await import('/src/core/project/connect/connect-folder-client.ts');
    const shim = await import('/src/core/project/connect/connect-directory-handle.ts');
    const make = () => shim.createConnectDirectoryHandle(new client.ConnectFolderClient({ pageOrigin: location.origin }), folderId, 'e2e');
    const key = Symbol.for('rv.connectFolder');
    const capA = (make() as unknown as Record<symbol, { write: Function }>)[key];
    const capB = (make() as unknown as Record<symbol, { write: Function }>)[key];
    await capA.write('e2e-shim.json', new Blob(['{"v":0}']), { kind: 'any' });
    await capA.write('e2e-shim.json', new Blob(['{"v":"A"}']), { kind: 'any' });
    let second = 'no error';
    try {
      await capB.write('e2e-shim.json', new Blob(['{"v":"B"}']), { kind: 'any' });
    } catch (error) {
      second = (error as { code?: string }).code ?? String(error);
    }
    const dir = make();
    const file = await (await dir.getFileHandle('e2e-shim.json')).getFile();
    return { second, text: await file.text(), size: file.size };
  }, FOLDER);
  expect(result.second).toBe('no error');
  expect(result.text).toBe('{"v":"B"}');
});

test('the Projects dashboard shows the linked folder "via CONNECT"', async ({ page }) => {
  test.skip(!DEV, 'needs dev mode (RV_E2E_CONNECT_DEV=1) to open the list through its store module');
  test.setTimeout(180_000);
  // Boot can reset the dashboard while the start model is still loading.
  await waitForViewerReady(page);
  await page.evaluate(async () => {
    const dash = await import('/src/core/hmi/projects/projects-dashboard-store.ts');
    dash.openProjectsDashboard({ kind: 'projects' });
  });
  await expect(page.getByTestId(`project-backend-connect:${FOLDER}`)).toHaveText('via CONNECT', { timeout: 30_000 });
});
