// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Browser CPU profile of a model LOAD and an editor SAVE (plan-2297 Phase 1.0).
 *
 *   node scripts/with-test-lock.mjs scripts/perf/browser-profile.mjs \
 *     --project=<project folder> [--doc=<relPath of the document>] [--label=x]
 *     [--port=5397] [--save] [--out=<dir>] [--interval=500]
 *
 * - Starts its OWN Vite dev server on --port (never the developer's), no
 *   browser window from Vite (RV_VITE_OPEN=0), and a loopback-only static
 *   server that serves exactly the one GLB read-only (with CORS and
 *   Timing-Allow-Origin, so the resource timing is visible).
 * - Headed Playwright Chromium with GPU (not the headless shell: no WebGPU
 *   device there), anti-throttle flags; `rv-debug=perf` in localStorage.
 * - LOAD: navigation to `?model=<static url>` until `whenSceneReady()` plus
 *   two animation frames, under a CDP CPU profile. Reports wall-clock marks,
 *   the resource timing of the GLB, `[perf]` console lines and the top
 *   self-time functions / files / categories.
 * - SAVE (--save): copies the project manifest and the document into the
 *   browser's origin-private file system, links it as a folder project (the
 *   same IndexedDB handle + linked row the dashboard's Add writes), opens it,
 *   opens the document in the asset editor, changes one Drive field by a
 *   small value and saves through `web_editor_save` (the real registry and
 *   folder-backend write path), under a CDP CPU profile. Nothing is written
 *   outside the browser profile; the source files are only read.
 *
 * Results go to --out (default <workspace>/rv-tmp/perf-browser) as JSON.
 */
import { createServer as createHttpServer } from 'node:http';
import { createReadStream, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { execFileSync } from 'node:child_process';

process.env.RV_VITE_OPEN = '0';
process.env.PLAYWRIGHT_BROWSERS_PATH ??= 'C:\\ms-playwright';
const { startServer, launch, openCdp, gpuArgs, rootDir } = await import('../lib/perf-bench-lib.mjs');

const arg = (name, fallback) => {
  const hit = process.argv.find(v => v.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const projectDir = arg('project');
if (!projectDir) throw new Error('--project=<folder with project.json> is required');
const manifestText = readFileSync(join(projectDir, 'project.json'), 'utf8');
const manifest = JSON.parse(manifestText);
const startDoc = manifest.documents?.find(d => d.id === manifest.settings?.start?.document) ?? manifest.documents?.[0];
const docRel = arg('doc', startDoc?.path);
if (!docRel) throw new Error('no document: pass --doc=<relPath>');
const glbPath = join(projectDir, docRel);
const glbBytes = statSync(glbPath).size;
const label = arg('label', basename(rootDir));
const port = Number(arg('port', '5397'));
const doSave = process.argv.includes('--save');
const interval = Number(arg('interval', '500'));
const outDir = resolve(arg('out', join(rootDir, '..', '..', '..', 'rv-tmp', 'perf-browser')));
mkdirSync(outDir, { recursive: true });
const sha = (() => { try { return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: rootDir, encoding: 'utf8' }).trim(); } catch { return 'unknown'; } })();

// ── loopback static server: one file, read-only ──────────────────────────
const staticServer = createHttpServer((req, res) => {
  const headers = { 'Access-Control-Allow-Origin': '*', 'Timing-Allow-Origin': '*' };
  if (req.method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return; }
  if (req.url !== '/model.glb' && req.url !== '/project.json') { res.writeHead(404, headers); res.end(); return; }
  if (req.url === '/project.json') {
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }); res.end(manifestText); return;
  }
  res.writeHead(200, { ...headers, 'Content-Type': 'model/gltf-binary', 'Content-Length': glbBytes, 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(glbPath).pipe(res);
});
await new Promise(r => staticServer.listen(0, '127.0.0.1', r));
const staticBase = `http://127.0.0.1:${staticServer.address().port}`;

// ── profile aggregation ──────────────────────────────────────────────────
const CATEGORIES = [
  ['gltf-parse', /GLTFLoader|GLTFParser|three\/examples\/jsm\/loaders/],
  ['gltf-export', /GLTFExporter|three\/examples\/jsm\/exporters/],
  ['bake/pick', /rv-bake|rv-pick|bake-|pick-structure|rv-chunk|rv-segment|rv-prepare-and-bake/],
  ['scene-loader/prepare', /rv-scene-loader|rv-component-registry|rv-node-registry|rv-node-identity|rv-gltf-unwrap|prepare/],
  ['reference-writer/identity', /rv-reference-writer|rv-export-identity|rv-stored-ref|identity/],
  ['asset-export/save', /rv-asset-glb-export|rv-save-document|folder-backend|write-queue|project-backend/],
  ['three-core', /node_modules\/\.vite\/deps\/three|three\.module|three\.core|three\.webgpu/],
  ['react/ui', /react|hmi\//],
  ['native/gc', /^\(garbage collector\)|^\(program\)|^\(idle\)|^\(root\)/],
];
function aggregate(profile) {
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const self = new Map(), byFile = new Map(), byCat = new Map();
  let total = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const n = byId.get(profile.samples[i]);
    const d = (profile.timeDeltas[i + 1] ?? 0) / 1000;
    total += d;
    const cf = n.callFrame;
    const url = cf.url.replace(/^.*?\/(src|node_modules|@fs)\//, '$1/').replace(/\?.*$/, '');
    const fn = cf.functionName || '(anon)';
    const key = url ? `${fn} @ ${url}:${cf.lineNumber + 1}` : fn;
    self.set(key, (self.get(key) ?? 0) + d);
    const file = url || fn;
    byFile.set(file, (byFile.get(file) ?? 0) + d);
    const hay = url ? `${url} ${fn}` : fn;
    const cat = CATEGORIES.find(([, re]) => re.test(hay))?.[0] ?? (url ? 'other-js' : 'native/other');
    byCat.set(cat, (byCat.get(cat) ?? 0) + d);
  }
  const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([k, v]) => ({ ms: Math.round(v), pct: Math.round(1000 * v / total) / 10, name: k }));
  return { totalMs: Math.round(total), functions: top(self, 40), files: top(byFile, 25), categories: top(byCat, 20) };
}

// ── browser ──────────────────────────────────────────────────────────────
const vite = await startServer({ port, strictPort: true });
const browser = await launch({ headless: false, extraArgs: gpuArgs('default') });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const consoleLines = [];
const perfTables = [];
page.on('console', m => {
  const text = m.text();
  consoleLines.push({ t: Date.now(), type: m.type(), text: text.slice(0, 600) });
  // `[perf]` rows are tables of objects: keep their values, not "[Object, ...]".
  if (text.startsWith('[perf]')) {
    Promise.all(m.args().map(a => a.jsonValue().catch(() => null)))
      .then(values => perfTables.push({ text: text.slice(0, 200), values: values.slice(1) }))
      .catch(() => { /* page gone */ });
  }
});
const glbTimings = [];
page.on('requestfinished', req => {
  if (!req.url().includes('/model.glb')) return;
  const t = req.timing();
  glbTimings.push({ url: req.url(), startTime: t.startTime, responseStart: t.responseStart, responseEnd: t.responseEnd });
});
page.on('pageerror', e => consoleLines.push({ t: Date.now(), type: 'pageerror', text: String(e).slice(0, 600) }));
await page.addInitScript(() => {
  try {
    localStorage.setItem('rv-terms-accepted', '1');
    localStorage.setItem('rv-welcome-dismissed', 'true');
    localStorage.setItem('rv-auto-quality-applied', 'true');
    localStorage.setItem('rv-debug', 'perf');
  } catch { /* storage blocked */ }
  const marks = { modelLoaded: null, sceneReady: null, firstFrame: null };
  window.__perfMarks = marks;
  const t = setInterval(() => {
    const v = window.__rvViewer ?? window.viewer;
    if (!v || typeof v.on !== 'function') return;
    clearInterval(t);
    marks.viewer = performance.now();
    const on = () => {
      if (marks.modelLoaded) return;
      marks.modelLoaded = performance.now();
      Promise.resolve(v.whenSceneReady?.()).then(() => {
        marks.sceneReady = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => { marks.firstFrame = performance.now(); }));
      });
    };
    v.on('model-loaded', on);
    if (v.lastLoadResult?.root) on();
  }, 2);
});

const cdp = await openCdp(page);
await cdp.send('Profiler.enable');
await cdp.send('Profiler.setSamplingInterval', { interval });

const result = {
  host: hostname(), label, sha, root: rootDir, glbBytes, document: docRel, port,
  when: new Date().toISOString(), samplingIntervalUs: interval,
};

// LOAD
const modelUrl = `${staticBase}/model.glb`;
// Warm-up load (not measured): Vite optimises newly discovered dependencies on
// the first visit and reloads the page; a measured run must not see that.
const warmups = Number(arg('warmups', '1'));
for (let i = 0; i < warmups; i++) {
  await page.goto(`${vite.baseUrl}?model=${encodeURIComponent(modelUrl)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__perfMarks?.firstFrame, null, { timeout: 300_000, polling: 250 }).catch(() => {});
  await page.waitForTimeout(5000);
}
consoleLines.length = 0; perfTables.length = 0; glbTimings.length = 0;
await cdp.send('Profiler.start');
const wall0 = Date.now();
await page.goto(`${vite.baseUrl}?model=${encodeURIComponent(modelUrl)}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__perfMarks?.firstFrame, null, { timeout: 300_000, polling: 100 });
const loadProfile = (await cdp.send('Profiler.stop')).profile;
const loadWallMs = Date.now() - wall0;
result.load = await page.evaluate((url) => {
  const nav = performance.getEntriesByType('navigation')[0];
  const res = performance.getEntriesByName(url)[0];
  const v = window.__rvViewer ?? window.viewer;
  let status = null;
  try { status = v?.getStatus?.() ?? null; } catch { /* optional */ }
  return {
    marks: { ...window.__perfMarks },
    navigation: nav ? { domContentLoaded: nav.domContentLoadedEventEnd, load: nav.loadEventEnd } : null,
    glbResource: res ? { start: res.startTime, responseStart: res.responseStart, end: res.responseEnd, transferMs: res.responseEnd - res.requestStart } : null,
    lastLoadKeys: Object.keys(v?.lastLoadResult ?? {}).slice(0, 60),
    status: status && typeof status === 'object' ? JSON.parse(JSON.stringify(status)) : null,
  };
}, modelUrl);
result.load.wallMs = loadWallMs;
result.load.profile = aggregate(loadProfile);
result.load.perfConsole = consoleLines.filter(l => /perf|ms\b|bake|load/i.test(l.text)).map(l => l.text).slice(0, 300);
result.load.perfTables = perfTables.splice(0);
result.load.glbRequests = glbTimings.splice(0);
writeFileSync(join(outDir, `profile-${label}-load.cpuprofile`), JSON.stringify(loadProfile));

// SAVE
if (doSave) {
  await page.waitForTimeout(3000);
  const bridgeCall = (tool, args) => page.evaluate(async ({ tool, args }) => {
    const v = window.__rvViewer ?? window.viewer;
    const p = v.getPlugin('mcp-bridge');
    if (!p.__perfWs) {
      p.__perfWs = { readyState: 1, sent: [], send(s) { this.sent.push(s); } };
      p._ws = p.__perfWs; p._aiEnabled = true; p._sendDiscover();
    }
    const id = Math.floor(Math.random() * 1e9);
    p.__perfWs.sent.length = 0;
    const t0 = performance.now();
    await p._handleCall({ type: 'call', id, tool, arguments: args });
    const t1 = performance.now();
    const msg = p.__perfWs.sent.map(s => JSON.parse(s)).find(m => m.type === 'result' && m.id === id);
    return { ms: t1 - t0, result: msg?.result ?? null, error: msg?.error ?? null };
  }, { tool, args });

  const setup = {};
  // 1. Copy manifest + document into OPFS and link the folder as a project.
  setup.copy = await page.evaluate(async ({ staticBase, docRel }) => {
    const t0 = performance.now();
    const root = await navigator.storage.getDirectory();
    try { await root.removeEntry('perf-project', { recursive: true }); } catch { /* fresh */ }
    const dir = await root.getDirectoryHandle('perf-project', { create: true });
    const write = async (relPath, body) => {
      const parts = relPath.split('/');
      let d = dir;
      for (const part of parts.slice(0, -1)) d = await d.getDirectoryHandle(part, { create: true });
      const fh = await d.getFileHandle(parts.at(-1), { create: true });
      const w = await fh.createWritable();
      if (body instanceof ReadableStream) await body.pipeTo(w); else { await w.write(body); await w.close(); }
    };
    const manifestText = await (await fetch(`${staticBase}/project.json`)).text();
    await write('project.json', manifestText);
    await write(docRel, (await fetch(`${staticBase}/model.glb`)).body);
    const manifest = JSON.parse(manifestText);
    const fs = await import('/src/core/engine/rv-local-filesystem.ts');
    const linked = await import('/src/core/project/rv-project-linked.ts');
    await fs.putHandle(dir, fs.projectHandleKey(manifest.id));
    linked.recordLinkedProject({ id: manifest.id, name: manifest.name, slug: manifest.canonicalName, folderName: 'perf-project', opened: false });
    return { ms: performance.now() - t0, id: manifest.id, name: manifest.name, slug: manifest.canonicalName };
  }, { staticBase, docRel });
  // The first editor open on a cold dev server makes Vite optimise new
  // dependencies and reload the page; the setup then simply starts over.
  setup.reloads = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      setup.projectOpen = await bridgeCall('web_project_open', { project: setup.copy.slug || setup.copy.name, force: true });
      setup.editorOpen = await bridgeCall('web_editor_open', { source: 'library', relPath: docRel, ifDirty: 'discard' });
      setup.editorStatus = null;
      for (let i = 0; i < 180; i++) {
        const s = await bridgeCall('web_editor_status', {});
        if (s.result && /"placementsReady":\s*true/.test(s.result)) { setup.editorStatus = s.result.slice(0, 400); break; }
        await page.waitForTimeout(1000);
      }
      await page.waitForTimeout(5000);
      await bridgeCall('web_editor_status', {}); // still the same page?
      break;
    } catch (error) {
      if (!/Execution context was destroyed|navigation/i.test(String(error))) throw error;
      setup.reloads++;
      await page.waitForLoadState('domcontentloaded');
      await page.waitForFunction(() => (window.__rvViewer ?? window.viewer)?.getPlugin?.('mcp-bridge'), null, { timeout: 120_000 });
      await page.waitForTimeout(5000);
    }
  }
  // 2. One small value edit: the first Drive's TargetSpeed + 1.
  const drives = await bridgeCall('web_component_list', { type: 'Drive' });
  setup.drives = (drives.result ?? drives.error ?? '').slice(0, 300);
  const firstPath = (() => { try { const j = JSON.parse(drives.result); const list = j.components ?? j.items ?? j.results ?? j; return (Array.isArray(list) ? list[0] : null)?.path ?? null; } catch { return null; } })();
  if (firstPath) {
    const got = await bridgeCall('web_component_get', { path: firstPath, type: 'Drive' });
    let speed = 100;
    try { const j = JSON.parse(got.result); speed = Number(j.fields?.TargetSpeed ?? j.TargetSpeed ?? j.properties?.TargetSpeed ?? 100); } catch { /* default */ }
    setup.edit = await bridgeCall('web_execute', { command: 'editor.setField', args: JSON.stringify({ path: firstPath, componentType: 'Drive', fieldName: 'TargetSpeed', valueJson: JSON.stringify(speed + 1) }) });
    setup.edit.path = firstPath;
  }
  await page.waitForTimeout(2000);
  // 3. The profiled save.
  consoleLines.length = 0; perfTables.length = 0;
  await cdp.send('Profiler.start');
  const save = await bridgeCall('web_editor_save', {});
  const saveProfile = (await cdp.send('Profiler.stop')).profile;
  save.profile = aggregate(saveProfile);
  save.perfConsole = consoleLines.map(l => l.text).slice(0, 200);
  save.perfTables = perfTables.splice(0);
  save.writtenBytes = await page.evaluate(async (docRel) => {
    let d = await (await navigator.storage.getDirectory()).getDirectoryHandle('perf-project');
    const parts = docRel.split('/');
    for (const part of parts.slice(0, -1)) d = await d.getDirectoryHandle(part);
    return (await (await d.getFileHandle(parts.at(-1))).getFile()).size;
  }, docRel);
  writeFileSync(join(outDir, `profile-${label}-save.cpuprofile`), JSON.stringify(saveProfile));
  for (const k of Object.keys(setup)) if (setup[k]?.result) setup[k].result = String(setup[k].result).slice(0, 400);
  result.saveSetup = setup;
  result.save = save;
}

result.errors = consoleLines.filter(l => l.type === 'error' || l.type === 'pageerror').map(l => l.text).slice(0, 40);
writeFileSync(join(outDir, `profile-${label}.json`), JSON.stringify(result, null, 2));
const m = result.load.marks;
console.log(JSON.stringify({
  label, sha, host: result.host, loadWallMs, navToReadyMs: m.sceneReady && Math.round(m.sceneReady), firstFrameMs: m.firstFrame && Math.round(m.firstFrame),
  modelLoadedMs: m.modelLoaded && Math.round(m.modelLoaded), glb: result.load.glbResource,
  loadCategories: result.load.profile.categories.slice(0, 10),
  saveMs: result.save?.ms, saveError: result.save?.error, saveCategories: result.save?.profile.categories.slice(0, 10),
  writtenBytes: result.save?.writtenBytes,
}, null, 1));
await browser.close();
await vite.close();
staticServer.close();
process.exit(0);
