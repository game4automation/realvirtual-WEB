// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * generate-library-thumbnails.mjs — render the saved previews of the bundled
 * library (plan-776 §9.6).
 *
 * The planner renders nothing for a catalog entry: the library panel shows
 * `<category>/.thumbnails/<encodedId>.<hash8>.webp` when the catalog's
 * `thumbnail` names one, else a placeholder. This script makes those files with
 * the SAME render path a document save uses (`renderThumbnailImage`: 512×512,
 * opaque dark backdrop, webp, hashed name). Every document of `public/library/project.json` (catalog.json before plan-778)
 * is opened in a running dev viewer, rendered, and written next to its GLB; the
 * previous sidecar of the same id is deleted. Rebuild the catalog afterwards
 * (`npm run build:library`) so the `thumbnail` pointers follow. A dev server
 * that was running while the files appeared does not serve them (its public-file
 * index is built at start and the watcher ignores `public/library/**`) — restart
 * it before looking at the library panel.
 *
 * Needs a running Vite dev server of THIS checkout and Playwright's Chromium:
 *   npx vite --port 5394 --strictPort
 *   node scripts/generate-library-thumbnails.mjs [--base http://127.0.0.1:5394] [--only <id>[,<id>]]
 *
 * Project mode: `--project <folder>[,<folder>]` (repeatable) renders the documents of
 * `../realvirtual-WebViewer-Private~/projects/<folder>` (other root: `--private <dir>`) — by default
 * only non-devOnly documents without a valid `thumbnail`, `--only <id,...>` forces named ids. Each
 * document is opened as `?project=<id>&doc=<id>` for demo projects. With `--project-url <base>`
 * alongside `--project <folder>`, the viewer opens `?projectUrl=<encoded base>&doc=<id>` instead.
 * The base serves the folder containing project.json (e.g. http://127.0.0.1:8817/ for Examples). Both modes write
 * `<project>/.thumbnails/<encodedId>.<hash8>.webp`, and the row's `thumbnail` is set in project.json
 * (nothing else in the file changes; predecessors of the same id are deleted). The browser context
 * is cut off from CONNECT (port 5100 blocked, `rv-connect-url` bent to a dead port). Without the
 * Private tree the script says so and ends without error.
 */

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ROOT, LIBRARY_DIR, encodeThumbnailId } from './build-local-library-catalog.mjs';
import {
  projectDocumentUrl,
  selectThumbnailTargets,
  projectThumbnailPointer,
  withThumbnailPointers,
  staleThumbnailSidecars,
} from './_project-thumbnails.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const BASE = opt('--base', 'http://127.0.0.1:5394');
const PROJECT_URL = opt('--project-url');
const only = new Set((opt('--only', '') ?? '').split(',').filter(Boolean));
const projectFolders = args.flatMap((a, i) => (a === '--project' ? (args[i + 1] ?? '').split(',') : []))
  .map((s) => s.trim()).filter(Boolean);
const PRIVATE_ROOT = resolve(opt('--private', join(ROOT, '..', 'realvirtual-WebViewer-Private~')));

const require = createRequire(join(ROOT, 'package.json'));
const { chromium } = require('playwright');

// ─── Shared browser ──────────────────────────────────────────────────────

/** CONNECT's own port — the agent tab must never reach it (it would take the user's lease). */
const CONNECT_PORT = '5100';
/** Where `rv-connect-url` points instead: a port nothing listens on. */
const DEAD_CONNECT_URL = 'http://127.0.0.1:9';

async function launchBrowser() {
  // Headed + no throttling: a headless shell has no WebGPU device and an
  // occluded window renders at a crawl.
  const browser = await chromium.launch({
    headless: false,
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const isConnect = (url) => { try { return new URL(String(url)).port === CONNECT_PORT; } catch { return false; } };
  await context.route((url) => isConnect(url), (route) => route.abort());
  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket((url) => isConnect(url), (ws) => ws.close());
  }
  await context.addInitScript((dead) => {
    try { localStorage.setItem('rv-connect-url', dead); } catch { /* storage blocked: nothing to bend */ }
  }, DEAD_CONNECT_URL);
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.log(`[page:error] ${m.text().slice(0, 300)}`); });
  return { browser, page };
}

// ─── Project mode ────────────────────────────────────────────────────────

async function runProjectMode() {
  const projectsDir = join(PRIVATE_ROOT, 'projects');
  if (!existsSync(projectsDir)) {
    console.log(`No Private project tree at ${projectsDir} — project mode needs realvirtual-WebViewer-Private~ next to this checkout (or --private <dir>). Nothing to do.`);
    return;
  }
  const jobs = [];
  for (const folder of projectFolders) {
    const dir = join(projectsDir, folder);
    const manifestPath = join(dir, 'project.json');
    if (!existsSync(manifestPath)) { console.log(`SKIP ${folder}: no project.json`); process.exitCode = 1; continue; }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const { targets, unknown } = selectThumbnailTargets(manifest, {
      fileExists: (rel) => existsSync(join(dir, ...rel.split('/'))),
      only: only.size > 0 ? [...only] : null,
    });
    for (const id of unknown) console.log(`SKIP ${folder}: no rendered document "${id}" (unknown or devOnly)`);
    if (targets.length === 0) { console.log(`${folder}: nothing to render`); continue; }
    jobs.push({ folder, dir, manifestPath, projectId: manifest.id, targets });
  }
  if (jobs.length === 0) return;

  const { browser, page } = await launchBrowser();
  const failed = [];
  let written = 0;
  let total = 0;
  try {
    for (const job of jobs) {
      const pointers = {};
      for (const doc of job.targets) {
        total++;
        const t0 = Date.now();
        const res = await renderProjectDocument(page, job.projectId, doc.id, doc.path);
        if (res.error) {
          failed.push({ id: `${job.folder}/${doc.id}`, reason: res.error });
          console.log(`FAIL ${job.folder}/${doc.id}: ${res.error}`);
          continue;
        }
        const pointer = projectThumbnailPointer(doc.id, res.hash8, res.ext);
        const thumbsDir = join(job.dir, '.thumbnails');
        mkdirSync(thumbsDir, { recursive: true });
        const buf = Buffer.from(res.b64, 'base64');
        // Bytes first, pointer second (documents-projects rule 2's order for a write).
        writeFileSync(join(job.dir, ...pointer.split('/')), buf);
        pointers[doc.id] = pointer;
        written++;
        console.log(`ok   ${job.folder}/${doc.id} -> ${pointer} (${buf.length} B, ${Date.now() - t0} ms)`);
      }
      if (Object.keys(pointers).length === 0) continue;
      const text = readFileSync(job.manifestPath, 'utf8');
      writeFileSync(job.manifestPath, withThumbnailPointers(text, pointers));
      const thumbsDir = join(job.dir, '.thumbnails');
      const names = readdirSync(thumbsDir);
      for (const [id, pointer] of Object.entries(pointers)) {
        for (const old of staleThumbnailSidecars(id, pointer, names)) {
          rmSync(join(thumbsDir, old));
          console.log(`del  ${job.folder}/.thumbnails/${old}`);
        }
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${written}/${total} written.`);
  if (failed.length) {
    console.log('Not rendered:');
    for (const f of failed) console.log(`  ${f.id}: ${f.reason}`);
    process.exitCode = 1;
  }
}

/**
 * Open one document the way a link does (fresh load, no
 * session restore), prove it is THAT document of THAT project, wait for the
 * scene, render with the save's render path.
 */
async function renderProjectDocument(page, projectId, docId, docPath) {
  const url = projectDocumentUrl(BASE, projectId, docId, PROJECT_URL);
  try {
    await page.goto(url);
    await page.waitForFunction(() => !!window.viewer, null, { timeout: 180000 });
    await page.waitForFunction(async ({ projectId, docId }) => {
      const { getSceneStore } = await import('/src/core/hmi/scene/scene-store-ref.ts');
      const { getProjectStore } = await import('/src/core/project/project-store.ts');
      const store = getSceneStore();
      return !!store && getProjectStore().getProject()?.id === projectId && store.openDocumentId === docId;
    }, { projectId, docId }, { timeout: 180000, polling: 1000 });
  } catch (e) {
    return { error: `document did not open: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` };
  }
  return page.evaluate(async ({ projectId, docId, servedPath }) => {
    const { getSceneStore } = await import('/src/core/hmi/scene/scene-store-ref.ts');
    const { getProjectStore } = await import('/src/core/project/project-store.ts');
    const { renderThumbnailImage } = await import('/src/core/thumbnails/rv-thumbnail-write.ts');
    const viewer = window.viewer;
    try {
      await Promise.race([viewer.whenSceneReady?.(), new Promise((r) => setTimeout(r, 120000))]);
      // Textures and late placements settle a moment after the join.
      await new Promise((r) => setTimeout(r, 2500));
      await Promise.race([viewer.whenSceneReady?.(), new Promise((r) => setTimeout(r, 60000))]);
      // A served project can clear the workspace id after the confirmed open.
      // Only accept that case while the exact project asset is still loaded.
      const { projectAssetUrl } = await import('/src/core/project/rv-project-asset-source.ts');
      const stillCurrent = () => {
        if (getProjectStore().getProject()?.id !== projectId) return false;
        const id = getSceneStore()?.openDocumentId;
        return id === docId || (id === null && !!servedPath && viewer.currentModelUrl === projectAssetUrl(servedPath));
      };
      if (!stillCurrent()) return { error: 'another document replaced the requested one' };
      const image = await renderThumbnailImage(viewer, stillCurrent);
      if (!image) return { error: 'nothing renderable (empty scene, lost context or blank image)' };
      let s = '';
      for (let i = 0; i < image.bytes.length; i += 0x8000) s += String.fromCharCode(...image.bytes.subarray(i, i + 0x8000));
      return { b64: btoa(s), hash8: image.hash8, ext: image.ext };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, { projectId, docId, servedPath: PROJECT_URL ? docPath : null });
}

// ─── Library mode ────────────────────────────────────────────────────────

async function runLibraryMode() {
  // plan-778: the library is a project — read its documents (id, name, path). The bundled
  // catalog.json is gone (Phase 4); `npm run prebuild` writes project.json.
  function readLibraryEntries() {
    const project = JSON.parse(readFileSync(join(LIBRARY_DIR, 'project.json'), 'utf8'));
    return (Array.isArray(project.documents) ? project.documents : [])
      .map((d) => ({ id: d.id, name: d.name, glbUrl: d.path }));
  }
  const entries = readLibraryEntries().filter((e) => only.size === 0 || only.has(e.id));

  const { browser, page } = await launchBrowser();
  await page.goto(`${BASE}/?consent=decline&hmi=0`);
  await page.waitForFunction(() => !!window.viewer, null, { timeout: 180000 });
  await page.waitForFunction(async () => {
    const m = await import('/src/core/hmi/scene/scene-store-ref.ts');
    return !!m.getSceneStore();
  }, null, { timeout: 180000, polling: 1000 });
  await page.waitForTimeout(3000);

  const failed = [];
  let bytesTotal = 0;
  for (const entry of entries) {
    const t0 = Date.now();
    const res = await page.evaluate(async ({ url, label }) => {
      const { getSceneStore } = await import('/src/core/hmi/scene/scene-store-ref.ts');
      const { renderThumbnailImage } = await import('/src/core/thumbnails/rv-thumbnail-write.ts');
      const viewer = window.viewer;
      try {
        let store = getSceneStore();
        for (let i = 0; i < 120 && !store; i++) { await new Promise((r) => setTimeout(r, 1000)); store = getSceneStore(); }
        if (!store) return { error: 'scene store not available' };
        await store.openBuiltin(url, label, { updateUrl: false });
        await Promise.race([viewer.whenSceneReady?.(), new Promise((r) => setTimeout(r, 120000))]);
        await new Promise((r) => setTimeout(r, 500));
        const image = await renderThumbnailImage(viewer);
        if (!image) return { error: 'nothing renderable (empty scene, lost context or blank image)' };
        let s = '';
        for (let i = 0; i < image.bytes.length; i += 0x8000) s += String.fromCharCode(...image.bytes.subarray(i, i + 0x8000));
        return { b64: btoa(s), hash8: image.hash8, ext: image.ext };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    }, { url: `/library/${entry.glbUrl}`, label: entry.name });

    if (res.error) {
      failed.push({ id: entry.id, reason: res.error });
      console.log(`FAIL ${entry.id}: ${res.error}`);
      continue;
    }
    const folder = entry.glbUrl.includes('/') ? entry.glbUrl.slice(0, entry.glbUrl.indexOf('/')) : '';
    const dir = join(LIBRARY_DIR, ...(folder ? [folder] : []), '.thumbnails');
    mkdirSync(dir, { recursive: true });
    const prefix = `${encodeThumbnailId(entry.id)}.`;
    const name = `${prefix}${res.hash8}.${res.ext}`;
    // One picture per id: drop the predecessors (only exact hashed names of this id).
    for (const old of readdirSync(dir)) {
      if (old !== name && old.startsWith(prefix) && /^[0-9a-f]{8}\.(webp|png)$/.test(old.slice(prefix.length))) rmSync(join(dir, old));
    }
    const buf = Buffer.from(res.b64, 'base64');
    writeFileSync(join(dir, name), buf);
    bytesTotal += buf.length;
    console.log(`ok   ${entry.id} -> ${folder ? `${folder}/` : ''}.thumbnails/${name} (${buf.length} B, ${Date.now() - t0} ms)`);
  }

  await browser.close();
  console.log(`\n${entries.length - failed.length}/${entries.length} written, ${bytesTotal} bytes total.`);
  if (failed.length) {
    console.log('Not rendered:');
    for (const f of failed) console.log(`  ${f.id}: ${f.reason}`);
    process.exitCode = 1;
  }
}

// Dispatch last: the helpers above use module constants that must be initialised first.
if (projectFolders.length > 0) await runProjectMode();
else await runLibraryMode();
