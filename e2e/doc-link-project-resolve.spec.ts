// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { test, expect, type Page } from 'playwright/test';

// plan-2589 (LOP #663): a `?doc=<id>` link without `?project=` after a browser restart.
// All CONNECT content is served from memory. No checked-in project is read or written (files-models 7).
// The document id is invented, so no bundled project of the dev server lists it.
const DOCUMENT = 'doc_lop663-fixture_q8v2k1';
const PATH = 'lop663/lop663.glb';
const NAME = 'LOP 663 Fixture';

interface FixtureFolder { id: string; projectId: string; name: string; folderName: string; documents: string[] }

function fixtureGlb(): Buffer {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, scene: 0,
    scenes: [{ nodes: [0] }], nodes: [{ name: 'DocLinkFixture' }] }));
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

async function connectFixture(page: Page, folders: FixtureFolder[]) {
  const files = new Map(folders.map(folder => [folder.id, new Map<string, Buffer>([
    ['project.json', Buffer.from(JSON.stringify({ schemaVersion: 2, id: folder.projectId, name: folder.name,
      canonicalName: folder.folderName, kind: 'internal',
      documents: folder.documents.map(id => ({ id, name: NAME, path: PATH })) }))],
    [PATH, fixtureGlb()],
  ])]));
  const glbReads: string[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('rv-connect-url', location.origin);
    // The restart case: the last session left another project as the restore target.
    localStorage.setItem('rv-project/last', JSON.stringify({ backend: 'bundled', projectId: 'prj_sample' }));
  });
  await page.route(/^https?:\/\/(127\.0\.0\.1|localhost):5100\//, route => route.abort());
  await page.route('**/project-folders**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/project-folders') {
      await route.fulfill({ json: { folders: folders.map(f => ({ id: f.id, projectId: f.projectId, name: f.name,
        folderName: f.folderName, canonicalPathKey: `lop663-${f.id}`, state: 'ready', hasConnectConfig: false })) } });
      return;
    }
    const folder = folders.find(f => url.pathname.startsWith(`/project-folders/${f.id}/`));
    const store = folder ? files.get(folder.id)! : null;
    if (!folder || !store) { await route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } }); return; }
    if (url.pathname === `/project-folders/${folder.id}/tree`) {
      await route.fulfill({ json: { truncated: false, entries: [
        { path: 'lop663', kind: 'directory', size: 0 },
        ...[...store].map(([path, body]) => ({ path, kind: 'file', size: body.length, lastWriteTime: '2026-01-01T00:00:00Z' })),
      ] } });
      return;
    }
    const prefix = `/project-folders/${folder.id}/files/`;
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    if (!url.pathname.startsWith(prefix)) { await route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } }); return; }
    if (request.method() === 'PUT') {
      // The project's derived metadata cache may update its manifest (with its backup); GLB bytes stay read-only.
      expect(['project.json', 'project.json.bak']).toContain(path);
      store.set(path, request.postDataBuffer()!);
      await route.fulfill({ status: 200, json: { revision: 'fixture' } });
      return;
    }
    const body = store.get(path);
    if (!body) { await route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } }); return; }
    if (path.endsWith('.glb')) glbReads.push(`${folder.id}/${path}`);
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers().range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range ? Math.min(Number(range[2]) + 1, body.length) : body.length;
    await route.fulfill({ status: range ? 206 : 200, body: body.subarray(start, end),
      headers: { 'Content-Type': path.endsWith('.json') ? 'application/json' : 'model/gltf-binary',
        ETag: '"lop663-fixture"', ...(range ? { 'Content-Range': `bytes ${start}-${end - 1}/${body.length}` } : {}) } });
  });
  return { glbReads };
}

async function bootFinished(page: Page) {
  await page.waitForFunction(() => !!(window as unknown as { __rvViewer?: unknown }).__rvViewer, null, { timeout: 45_000 });
}

const ALPHA: FixtureFolder = { id: 'lpf_lop663_alpha', projectId: 'prj_lop663_alpha', name: 'Alpha Cell', folderName: 'alphacell', documents: [DOCUMENT] };
const BETA: FixtureFolder = { id: 'lpf_lop663_beta', projectId: 'prj_lop663_beta', name: 'Beta Cell', folderName: 'betacell', documents: [DOCUMENT] };
const GAMMA: FixtureFolder = { ...BETA, id: 'lpf_lop663_gamma', projectId: 'prj_lop663_gamma', name: 'Gamma Cell', folderName: 'gammacell', documents: ['doc_lop663_other'] };

test('LOP #663 unique: ?doc= without ?project= opens the owning project and adds ?project=', async ({ page }) => {
  const fixture = await connectFixture(page, [ALPHA, GAMMA]);
  await page.goto(`/?${new URLSearchParams({ doc: DOCUMENT, mode: 'hmi' })}`);
  await bootFinished(page);
  await expect(page.locator('#loading-overlay')).toBeHidden();
  const state = await page.evaluate(async () => {
    const projects = await import(/* @vite-ignore */ '/src/core/project/project-store.ts');
    const scenes = await import(/* @vite-ignore */ '/src/core/hmi/scene/scene-store-singleton.ts');
    return { project: projects.getProjectStore().getProject()?.id,
      document: scenes.getSceneStore()?.documentExportFacts().documentId,
      search: location.search };
  });
  expect(state.project).toBe(ALPHA.projectId);
  expect(state.document).toBe(DOCUMENT);
  const params = new URLSearchParams(state.search);
  expect(params.get('project')).toBe(ALPHA.projectId);
  expect(params.get('doc')).toBe(DOCUMENT);
  expect(fixture.glbReads).toContain(`${ALPHA.id}/${PATH}`);
});

test('LOP #663 ambiguous: the same id in two projects names both and opens nothing', async ({ page }) => {
  const fixture = await connectFixture(page, [ALPHA, BETA]);
  await page.goto(`/?${new URLSearchParams({ doc: DOCUMENT, mode: 'hmi' })}`);
  await bootFinished(page);
  await expect(page.locator('#loading-error')).toBeVisible();
  const detail = page.locator('#loading-error-detail');
  await expect(detail).toContainText('is in several projects');
  await expect(detail).toContainText(`Alpha Cell (?project=${ALPHA.projectId})`);
  await expect(detail).toContainText(`Beta Cell (?project=${BETA.projectId})`);
  await expect(page.getByRole('button', { name: 'Open project overview', exact: true })).toBeVisible();
  expect(fixture.glbReads).toEqual([]);
  expect(new URL(page.url()).searchParams.has('project')).toBe(false);
});

test('LOP #663 none: an id no project lists gets a clear notice instead of "not found"', async ({ page }) => {
  await connectFixture(page, [GAMMA]);
  await page.goto(`/?${new URLSearchParams({ doc: 'doc_lop663_nowhere', mode: 'hmi' })}`);
  await bootFinished(page);
  await expect(page.locator('#loading-error')).toBeVisible();
  await expect(page.locator('#loading-error-detail')).toContainText('was not found in any linked project');
  await expect(page.getByRole('button', { name: 'Open project overview', exact: true })).toBeVisible();
});
