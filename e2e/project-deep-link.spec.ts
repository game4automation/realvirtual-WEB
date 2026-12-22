// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { test, expect, type Page } from 'playwright/test';

// All CONNECT content is served from memory. No checked-in project is read or written.
const PROJECT = 'prj_development_lszgkvg';
const FOLDER = 'lpf_lop641_fixture';
const DOCUMENT = 'doc_dual-crx-rail-dual-crx-rail_bxaiht';
const PATH = 'dual-crx-rail/dual-crx-rail.glb';
const NAME = 'Dual CRX Rail';

function fixtureGlb(): Buffer {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, scene: 0,
    scenes: [{ nodes: [0] }], nodes: [{ name: 'DeepLinkFixture' }] }));
  const padded = Math.ceil(json.length / 4) * 4;
  const bytes = Buffer.alloc(20 + padded, 0x20);
  bytes.writeUInt32LE(0x46546c67, 0);
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(padded, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  json.copy(bytes, 20);
  return bytes;
}

async function connectFixture(page: Page, opts: { state?: 'ready' | 'unapproved'; offline?: boolean; listDelay?: number } = {}) {
  const files = new Map<string, Buffer>([
    ['project.json', Buffer.from(JSON.stringify({ schemaVersion: 2, id: PROJECT, name: 'Development',
      canonicalName: 'development', kind: 'internal', documents: [{ id: DOCUMENT, name: NAME, path: PATH }] }))],
    [PATH, fixtureGlb()],
  ]);
  const glbReads: string[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('rv-connect-url', location.origin);
    localStorage.setItem('rv-project/last', JSON.stringify({ backend: 'folder', projectId: 'prj_previous', connectFolderId: 'lpf_previous' }));
  });
  // Hermetic: a real CONNECT on this machine's default port would otherwise be adopted as the
  // fallback gateway (the Vite origin answers /health with HTML), which moves the page off the
  // in-memory folder routes.
  await page.route(/^https?:\/\/(127\.0\.0\.1|localhost):5100\//, route => route.abort());
  await page.route('**/project-folders**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/project-folders') {
      if (opts.offline) {
        // Longer than discovery's 3 s deadline. The browser aborts this request itself.
        await new Promise(resolve => setTimeout(resolve, 4000));
        await route.abort().catch(() => {});
        return;
      }
      if (opts.listDelay) await new Promise(resolve => setTimeout(resolve, opts.listDelay));
      await route.fulfill({ json: { folders: [{ id: FOLDER, projectId: PROJECT, name: 'Development', folderName: 'development',
        canonicalPathKey: 'lop641-fixture', state: opts.state ?? 'ready', hasConnectConfig: false }] } });
      return;
    }
    if (url.pathname === `/project-folders/${FOLDER}/tree`) {
      await route.fulfill({ json: { truncated: false, entries: [
        { path: 'dual-crx-rail', kind: 'directory', size: 0 },
        ...[...files].map(([path, body]) => ({ path, kind: 'file', size: body.length, lastWriteTime: '2026-01-01T00:00:00Z' })),
      ] } });
      return;
    }
    const prefix = `/project-folders/${FOLDER}/files/`;
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    if (!url.pathname.startsWith(prefix)) { await route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } }); return; }
    if (request.method() === 'PUT') {
      // The project's derived metadata cache may update its manifest; GLB bytes stay read-only.
      expect(path).toBe('project.json');
      files.set(path, request.postDataBuffer()!);
      await route.fulfill({ status: 200, json: { revision: 'fixture' } });
      return;
    }
    const body = files.get(path);
    if (!body) { await route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } }); return; }
    if (path.endsWith('.glb')) glbReads.push(path);
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers().range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range ? Math.min(Number(range[2]) + 1, body.length) : body.length;
    await route.fulfill({ status: range ? 206 : 200, body: body.subarray(start, end),
      headers: { 'Content-Type': path.endsWith('.json') ? 'application/json' : 'model/gltf-binary',
        ETag: '"lop641-fixture"', ...(range ? { 'Content-Range': `bytes ${start}-${end - 1}/${body.length}` } : {}) } });
  });
  return { glbReads };
}

async function bootFinished(page: Page) {
  await page.waitForFunction(() => !!(window as unknown as { __rvViewer?: unknown }).__rvViewer, null, { timeout: 45_000 });
}

for (const [label, project, doc] of [
  ['repro ids', PROJECT, DOCUMENT],
  ['stable path', 'development', PATH],
  ['document name', 'development', NAME],
  ['CONNECT folder id', FOLDER, PATH],
]) {
  test(`LOP #641 ${label}: late CONNECT list opens the selected document`, async ({ page }) => {
    const fixture = await connectFixture(page, { listDelay: 1000 });
    await page.goto(`/?${new URLSearchParams({ project, doc, mode: 'hmi' })}`);
    await bootFinished(page);
    await expect(page.locator('#loading-overlay')).toBeHidden();
    const state = await page.evaluate(async () => {
      const projects = await import(/* @vite-ignore */ '/src/core/project/project-store.ts');
      const scenes = await import(/* @vite-ignore */ '/src/core/hmi/scene/scene-store-singleton.ts');
      return { project: projects.getProjectStore().getProject()?.id,
        // The draft row id is always 'draft'; the open document's manifest id lives in the workspace.
        document: scenes.getSceneStore()?.documentExportFacts().documentId,
        name: scenes.getSceneStore()?.getSnapshot().draft?.name };
    });
    expect(state).toEqual({ project: PROJECT, document: DOCUMENT, name: NAME });
    expect(fixture.glbReads).toContain(PATH);
  });
}

for (const scenario of ['missing-project', 'missing-document', 'permission', 'timeout'] as const) {
  test(`LOP #641 ${scenario}: visible reason and project overview action`, async ({ page }) => {
    await connectFixture(page, { state: scenario === 'permission' ? 'unapproved' : 'ready', offline: scenario === 'timeout' });
    const project = scenario === 'missing-project' ? 'project-that-does-not-exist' : 'development';
    const doc = scenario === 'missing-document' ? 'doc_foreign' : DOCUMENT;
    await page.goto(`/?${new URLSearchParams({ project, doc, mode: 'hmi' })}`);
    await bootFinished(page);
    await expect(page.locator('#loading-error')).toBeVisible();
    const reason = { 'missing-project': /Project .* was not found/, 'missing-document': /not in the selected project/,
      permission: /Folder permission is missing/, timeout: /CONNECT did not answer within 3000 ms/ }[scenario];
    await expect(page.locator('#loading-error-detail')).toContainText(reason);
    await expect(page.getByRole('button', { name: 'Open project overview', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Open project overview', exact: true }).click();
    await expect(page.locator('#loading-overlay')).toBeHidden();
    const overview = await page.evaluate(async () => {
      const dashboard = await import(/* @vite-ignore */ '/src/core/hmi/projects/projects-dashboard-store.ts');
      return dashboard.getProjectsDashboardSnapshot();
    });
    expect(overview.open).toBe(true);
    expect(overview.view).toBe('projects');
  });
}
