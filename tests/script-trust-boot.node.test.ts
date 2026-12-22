// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Scenarios d/e: real openModelUrl / project boot, HTTP loader, lazy dialog,
 * QuickJS, encrypted placement and persisted draft resume. The test owns its
 * Vite server and Node HTTP fixtures; vite.config.ts needs no test bridge.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { chromium, type Browser, type Page } from 'playwright';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { originTestServer } from './helpers/rv-origin-test-server';
import { lateDependencyLogger, waitForDevServerReady } from './helpers/vite-dev-server-ready';
import type {} from './helpers/script-trust-boot';

let http: Awaited<ReturnType<typeof originTestServer>>;
let vite: ViteDevServer;
let browser: Browser;
let origin: string;
let redirectedYard: Buffer | undefined;
// Dependencies the dev server pre-bundled only AFTER it started. Each one reloads the page under a running
// test ("Execution context was destroyed"), so a cold cache made the first tests of this file fail. The names
// are collected from the server log and asserted at the end: the fix is an optimizeDeps.include entry.
const lateDependencies: string[] = [];

beforeAll(async () => {
  http = await originTestServer();
  vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    base: '/',
    // Own optimizer cache: a second test dev server (trusted-code-sources-browser) starts concurrently with
    // another config hash; one shared node_modules/.vite made both re-bundle into the same folder (LOP #662).
    cacheDir: 'node_modules/.vite-script-trust-boot',
    customLogger: lateDependencyLogger(lateDependencies),
    server: { host: '127.0.0.1', port: 0, strictPort: false, open: false },
    plugins: [{ name: 'script-trust-test-page', enforce: 'pre', configureServer(server) {
      // Register before the normal asset-404 guard, which deliberately rejects
      // virtual GLB paths before Vite's built-in proxy middleware gets them.
      // Chromium can follow a redirect without another Playwright route callback.
      server.middlewares.use('/demo-realvirtual/PalletYardFixture.glb', (_req, res, next) => {
        if (!redirectedYard) return next();
        res.setHeader('Content-Type', 'model/gltf-binary');
        res.end(redirectedYard);
      });
      server.middlewares.use('/__trust_project', async (req, res, next) => {
        try {
          const response = await fetch(`${http.page}${req.url}`);
          res.statusCode = response.status;
          res.setHeader('Content-Type', response.headers.get('Content-Type') ?? 'application/octet-stream');
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) { next(error); }
      });
      server.middlewares.use('/__trust_boot.html', async (_req, res, next) => {
        try {
          const html = await server.transformIndexHtml('/__trust_boot.html',
            '<!doctype html><html><body><script type="module" src="/tests/helpers/script-trust-boot.ts"></script></body></html>');
          res.setHeader('Content-Type', 'text/html'); res.end(html);
        } catch (error) { next(error); }
      });
    } }],
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('Missing Vite test port');
  origin = `http://127.0.0.1:${address.port}`;
  // A cold optimizer cache is pre-bundled here, not inside the first test's page load (LOP #662).
  await waitForDevServerReady(vite, ['/tests/helpers/script-trust-boot.ts']);
  browser = await chromium.launch({ headless: true });
}, 120_000);

afterAll(async () => {
  await browser?.close(); await vite?.close(); await http?.close();
});

const hosted = 'https://web.realvirtual.io';
const partner = 'https://hmi.example.test';
const appliance = 'http://appliance.test';
const deploy = '/app/6.11.3/';
async function ready(page: Page, scripts = true, base = origin, query = '',
  path = base === hosted ? '/demo/' : '/__trust_boot.html') {
  await page.goto(`${base}${path}${scripts ? '?scripts' : query}`);
  await page.waitForFunction(() => !!window.trustBoot, undefined, { timeout: 90_000 });
  // The appliance serves the viewer without hostedDeploy or a configured project.
  if (base === appliance) return;
  // The loopback server publishes all synthetic project fixtures under this one mount.
  await page.evaluate(isHosted => window.trustBoot.configure('/__trust_project/', isHosted), base === partner);
}

// Keep the real browser origin and Response.url. All assets, including
// workers, come from the test server, never from a hosted installation.
async function serveViewer(page: Page, base: string, build = base === hosted ? '/demo/' : base === appliance ? deploy : '') {
  await page.routeWebSocket('**/*', () => {});
  await page.context().route(base + '/**', async route => {
    const url = new URL(route.request().url());
    // Load the dependency-free module at a real build URL so import.meta.url
    // sees the same assets/ layout as production, even on a deep navigation.
    const source = '/src/core/engine/rv-page-origin-kind.ts';
    const chunk = build + 'assets/viewer-test.js';
    if (build && url.pathname === source) {
      return route.fulfill({ contentType: 'text/javascript', body: `export * from '${chunk}';` });
    }
    const path = route.request().isNavigationRequest() ? '/__trust_boot.html'
      : url.pathname === chunk ? source : url.pathname;
    const response = await fetch(origin + path + url.search);
    await route.fulfill({ status: response.status, body: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') ?? 'application/octet-stream' });
  });
}

describe('integrated HTTP script-trust boot scenarios', () => {
  it.each([
    { base: 'http://localhost:5100', project: hosted + '/b/p/', connect: true, sandbox: false, native: false },
    { base: partner, project: hosted + '/b/p/', connect: false, sandbox: false, native: false },
    { base: hosted, project: hosted + '/b/p/', connect: false, sandbox: true, native: false },
    { base: hosted, project: hosted + '/a/p/', connect: false, sandbox: true, native: false },
    { base: partner, project: partner + '/own/p/', connect: false, sandbox: true, native: true },
    { base: appliance, project: appliance + deploy + 'projects/own/', connect: false, sandbox: true, native: true },
    { base: appliance, project: appliance + deploy + 'projects/own/', connect: false, sandbox: true, native: true,
      viewer: deploy + 'sub/deeper/' },
    { base: appliance, project: appliance + '/p/', connect: false, sandbox: true, native: true },
    { base: appliance, project: appliance + '/app/other/', connect: false, sandbox: false, native: false },
  ])('project $project on $base$viewer checks the execution realm', async ({ base, project, connect, sandbox, native, viewer }) => {
    const page = await browser.newPage();
    try {
      await serveViewer(page, base);
      if (connect) await page.context().addCookies([{ url: base, name: 'rv_connect_origin', value: '1' }]);
      const external: string[] = [];
      await page.route(/\/(?:project-plugin|model-plugin)\.js$/, route => {
        external.push(route.request().url());
        return route.fulfill({ status: 404 });
      });
      await ready(page, false, base, '?projectUrl=' + encodeURIComponent(project), viewer ?? (base === appliance ? deploy : undefined));
      if (base === hosted) await page.evaluate(() => window.trustBoot.configure('/a/p/'));
      if (base === partner) await page.evaluate(() => window.trustBoot.configure('/own/p/', true));
      const body = Buffer.from(await page.evaluate(() => window.trustBoot.fixture(false)));
      const headers = { 'Access-Control-Allow-Origin': '*' };
      await page.route(project + '**', route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/project.json')) return route.fulfill({ headers, json: {
          schemaVersion: 2, id: 'fixture', name: 'Fixture', documents: [{ id: 'model', name: 'Model', path: 'model.glb' }],
        } });
        if (path.endsWith('/a.js')) return route.fulfill({ headers, contentType: 'text/javascript', body: 'export default 42' });
        if (path.endsWith('/model.glb')) return route.fulfill({ headers, contentType: 'model/gltf-binary', body });
        return route.fulfill({ headers, status: 404 });
      });
      expect(await page.evaluate(() => window.trustBoot.checkProjectCode())).toEqual({
        prompts: native ? 0 : 1, imports: native ? 1 : 0, ran: native, bundled: native,
        sandbox, sandboxPrompts: sandbox ? 0 : 1,
      });
      expect(external).toHaveLength(native || base === hosted ? 2 : 0);
      await page.evaluate(project => window.trustBoot.project(false, project), project);
      if (!sandbox) {
        const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
        await dialog.waitFor();
        expect((await page.evaluate(() => window.trustBoot.state())).instances).toBe(0);
        await dialog.getByRole('button', { name: "Don't run" }).click();
      }
      expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(sandbox ? 1 : 0);
    } finally { await page.close(); }
  }, 120_000);

  it('a project selected by query cannot reuse the demo grant by copying its manifest id', async () => {
    const page = await browser.newPage();
    try {
      await serveViewer(page, hosted);
      await ready(page, false, hosted);
      const body = Buffer.from(await page.evaluate(() => window.trustBoot.fixture(false)));
      for (const dir of ['/demo/', '/b/p/']) {
        await page.route(hosted + dir + 'project.json', route => route.fulfill({ json: {
          schemaVersion: 2, id: 'copied', name: 'Fixture', documents: [{ id: 'model', name: 'Model', path: 'model.glb' }],
        } }));
        await page.route(hosted + dir + 'model.glb', route => route.fulfill({ contentType: 'model/gltf-binary', body }));
        await page.route(hosted + dir + 'a.js', route => route.fulfill({ contentType: 'text/javascript', body: 'export default 42' }));
      }
      await page.route(hosted + '/demo/project-plugin.js', route => route.fulfill({ contentType: 'text/javascript',
        body: "document.body.dataset.plugin = 'imported'; export default () => { document.body.dataset.plugin = 'started'; }" }));
      await page.route(hosted + '/demo/models/model/model-plugin.js', route => route.fulfill({ status: 404 }));
      const first = await page.evaluate(() => window.trustBoot.checkProjectCode('/demo/', true));
      expect(first).toMatchObject({ prompts: 1, imports: 1, ran: true });
      expect(await page.evaluate(() => document.body.dataset.plugin)).toBe('started');
      await ready(page, false, hosted, '?projectUrl=/b/p/');
      const copied = await page.evaluate(() => window.trustBoot.checkProjectCode(undefined, false, 'a.ts', true));
      expect(copied).toMatchObject({ prompts: 1, imports: 0, ran: false });
      expect(await page.evaluate(() => document.body.dataset.plugin)).toBeUndefined();
    } finally { await page.close(); }
  }, 120_000);

  it.each([true, false])('hosted runtime and external plugins share one project answer across reloads (allow=%s)', async allow => {
    const page = await browser.newPage();
    try {
      await serveViewer(page, hosted, '/a/');
      const project = hosted + '/a/p/';
      await page.goto(hosted + '/a/?projectUrl=/b/p/');
      await page.waitForFunction(() => !!window.trustBoot);
      const body = Buffer.from(await page.evaluate(() => window.trustBoot.fixture(false)));
      await page.route(project + '**', route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/project.json')) return route.fulfill({ json: {
          schemaVersion: 2, id: 'fixture', name: 'Fixture', documents: [{ id: 'model', name: 'Model', path: 'model.glb' }],
        } });
        if (path.endsWith('/plugins/x.js')) return route.fulfill({ contentType: 'text/javascript', body: 'export default 42' });
        if (path.endsWith('/model.glb')) return route.fulfill({ contentType: 'model/gltf-binary', body });
        return route.fulfill({ status: 404 });
      });
      await page.route(hosted + '/a/project-plugin.js', route => route.fulfill({ contentType: 'text/javascript',
        body: "document.body.dataset.plugin = 'imported'; export default () => { document.body.dataset.plugin = 'started'; }" }));
      await page.route(hosted + '/a/models/model/model-plugin.js', route => route.fulfill({ status: 404 }));
      for (const reload of [false, true]) {
        if (reload) {
          await page.reload();
          await page.waitForFunction(() => !!window.trustBoot);
        }
        const result = await page.evaluate(({ project, allow }) => {
          window.trustBoot.configure('p/');
          return window.trustBoot.checkProjectCode(project, allow, 'plugins/x.ts', !allow);
        }, { project, allow });
        expect(result).toMatchObject({ prompts: reload ? 0 : 1, imports: allow ? 1 : 0, ran: allow, bundled: true });
        const keys = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('rv-project-code-consent')!)));
        expect(keys).toEqual([`project:${project}:fixture`]);
        expect(await page.evaluate(() => document.body.dataset.plugin)).toBe(allow ? 'started' : undefined);
      }
    } finally { await page.close(); }
  }, 120_000);

  it.each(['loopback', 'CONNECT cookie', 'changed bytes', 'wrong directory', 'redirect', 'changed child'])(
    'checks the build manifest before running WebComponents (%s)', async scenario => {
      const page = await browser.newPage();
      try {
        const base = scenario === 'CONNECT cookie' ? partner : origin;
        if (base === partner) {
          await serveViewer(page, base);
          await page.context().addCookies([{ url: base, name: 'rv_connect_origin', value: '1' }]);
        }
        await ready(page, false, base);
        const fixture = async (suffix: string) => Buffer.from(await page.evaluate(
          suffix => window.trustBoot.fixture(false, suffix), suffix));
        const main = await fixture('Yard'), child = await fixture('Part');
        const path = 'demo-realvirtual/PalletYardFixture.glb';
        const part = 'library/Parts/Fixture.glb';
        const row = (path: string, body: Buffer) => ({ path, sha256: createHash('sha256').update(body).digest('hex') });
        await page.route(base + '/assets/rv-documents-dev.json', route =>
          route.fulfill({ json: [row(path, main), row(part, child)] }));
        const url = base + (scenario === 'wrong directory' ? '/other/' : '/') + path;
        const body = scenario === 'changed bytes' ? child : main;
        const request = scenario === 'redirect' ? base + '/redirect.glb' : url;
        if (scenario === 'redirect') {
          redirectedYard = main;
          await page.route(request, route => route.fulfill({ status: 302, headers: { Location: url } }));
        } else {
          await page.route(url + '*', route => route.fulfill({ contentType: 'model/gltf-binary', body }));
        }
        const opened = await page.evaluate(url => window.trustBoot.open(url), request);
        const deny = async () => {
          const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
          await dialog.getByRole('button', { name: "Don't run" }).click();
        };
        const wired = () => page.evaluate(() => window.trustBoot.wired());
        if (['wrong directory', 'changed bytes', 'redirect'].includes(scenario)) {
          expect(opened.consentOpen).toBe(true);
          expect(opened.instances).toBe(0);
          await deny();
          expect((await wired()).instances).toBe(0);
          return;
        }
        expect(opened.consentOpen).toBe(false);
        expect(await wired()).toMatchObject({ instances: 1, started: true });
        const changed = scenario === 'changed child';
        const partUrl = base + '/' + part;
        const placedBytes = changed ? await fixture('Changed') : child;
        await page.route(partUrl + '*', route => route.fulfill({ contentType: 'model/gltf-binary', body: placedBytes }));
        const placed = await page.evaluate(url => window.trustBoot.placement(url), partUrl);
        expect(placed.childScripts).toBe(1);
        expect(placed.consentOpen).toBe(changed);
        if (changed) await deny();
        expect((await wired()).instances).toBe(changed ? 1 : 2);
      } finally { redirectedYard = undefined; await page.close(); }
    }, 120_000);

  it.each([
    '/api-bridge/x/m.glb', '/multiuser/blob/r/m.glb', '/simready/convert/1/glb',
    '/cad/step-to-glb/1', '/diag/snapshot/1/file', '/fmu/x.glb', '/@fs/x.glb',
    '/p/part.glb', '/served/part.glb',
  ])('loopback without a CONNECT cookie checks code consent for %s', async path => {
    const page = await browser.newPage();
    try {
      await ready(page, false);
      await page.evaluate(() => window.trustBoot.configure('/served/'));
      const body = Buffer.from(await page.evaluate(() => window.trustBoot.fixture(false)));
      const url = origin + path;
      await page.route(url + '*', route => route.fulfill({ contentType: 'model/gltf-binary', body }));
      const opened = await page.evaluate(url => window.trustBoot.open(url), url);
      const allowed = path === '/p/part.glb' || path === '/served/part.glb';
      expect(opened.provenance?.originClass).toBe('same-origin-http');
      if (!allowed) {
        const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
        await dialog.waitFor();
        expect(opened.instances).toBe(0);
        await dialog.getByRole('button', { name: "Don't run" }).click();
      }
      expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(allowed ? 1 : 0);
    } finally { await page.close(); }
  }, 120_000);

  it.each([
    { base: 'http://localhost:5100', viewer: '/api-bridge/', cookie: false, path: '/api-bridge/x.glb', allowed: false },
    { base: 'http://localhost:5100', viewer: '/api-bridge/', cookie: true, path: '/api-bridge/x.glb', allowed: false },
    { base: appliance, viewer: deploy, cookie: true, path: deploy + 'x.glb', allowed: false },
    { base: partner, viewer: '/', cookie: true, path: '/api-bridge/x/m.glb', allowed: false },
    { base: partner, viewer: '/', cookie: false, path: '/api-bridge/x.glb', allowed: false },
    { base: partner, viewer: '/', cookie: false, path: '/p/x.glb', allowed: true },
    { base: partner, viewer: '/', cookie: false, path: '/__trust_project/x.glb', allowed: true },
    { base: appliance, viewer: deploy, cookie: false, path: '/api-bridge/x.glb', allowed: false },
    { base: appliance, viewer: '/', cookie: false, path: '/api-bridge/x.glb', allowed: false },
    { base: appliance, viewer: '/', cookie: false, path: '/multiuser/blob/x.glb', allowed: false },
  ])('$base$viewer checks $path with CONNECT cookie=$cookie', async ({ base, viewer, cookie, path, allowed }) => {
    const page = await browser.newPage();
    try {
      await serveViewer(page, base, viewer === '/' ? '/' : undefined);
      if (cookie) await page.context().addCookies([{ url: base, name: 'rv_connect_origin', value: '1' }]);
      await ready(page, false, base, '', viewer);
      const body = Buffer.from(await page.evaluate(() => window.trustBoot.fixture(false)));
      const url = base + path;
      await page.route(url + '*', route => route.fulfill({ contentType: 'model/gltf-binary', body }));
      const opened = await page.evaluate(url => window.trustBoot.open(url), url);
      expect(opened.provenance?.originClass).toBe('same-origin-http');
      if (!allowed) {
        expect(opened.instances).toBe(0);
        const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
        await dialog.getByRole('button', { name: "Don't run" }).click();
      }
      expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(allowed ? 1 : 0);
    } finally { await page.close(); }
  }, 120_000);

  it.each(['x.bin', 'x.glb'])('ModelCache opens plain %s on an encrypted deploy and asks before starting', async name => {
    const page = await browser.newPage();
    try {
      await ready(page, false);
      const main = await page.evaluate(() => window.trustBoot.fixture(true));
      http.setBytesForPath('/plain-placement/model.glb', new Uint8Array(main).buffer);
      await page.evaluate(() => window.trustBoot.project(true, location.origin + '/__trust_project/plain-placement/'));
      expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(1);
      const body = Buffer.from(await page.evaluate(() => window.trustBoot.fixture(false, 'Plain')));
      const url = origin + '/p/' + name;
      await page.route(url + '*', route => route.fulfill({ contentType: 'application/octet-stream', body }));
      const result = await page.evaluate(url => window.trustBoot.placement(url), url);
      expect(result.placed.originClass).toBe('foreign-or-unknown');
      expect(result.childScripts).toBe(1);
      const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
      await dialog.getByRole('button', { name: "Don't run" }).click();
      expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(1);
    } finally { await page.close(); }
  }, 120_000);
  it.each([
    { kind: 'reference-script' as const, foreign: true },
    { kind: 'code-override' as const, foreign: true },
    { kind: 'reference-script' as const, foreign: false },
    { kind: 'code-override' as const, foreign: false },
  ])('placement code from an outer document: $kind, foreign=$foreign', async ({ kind, foreign }) => {
    const page = await browser.newPage();
    try {
      await ready(page);
      const fixture = await page.evaluate(kind => window.trustBoot.referenceFixture(kind), kind);
      http.setBytesForPath('/own-asset.glb', new Uint8Array(fixture.asset).buffer);
      http.setBytesForPath('/outer.glb', new Uint8Array(fixture.outer).buffer);
      const url = foreign ? `${http.foreign}/outer.glb` : `${origin}/__trust_project/outer.glb`;
      const loaded = await page.evaluate(url => {
        history.replaceState({}, '', `?scripts&model=${encodeURIComponent(url)}`);
        return window.trustBoot.openFromQuery();
      }, url);
      expect(loaded.provenance?.originClass).toBe(foreign ? 'foreign-or-unknown' : 'same-origin-http');
      expect(loaded.transient).toBe(foreign);
      const placed = await page.evaluate(() => window.trustBoot.materialized());
      expect(placed.references).toHaveLength(1);
      expect(placed.references[0].origin.originClass).toBe('same-origin-http');
      expect(placed.codes).toHaveLength(1);
      expect(placed.codes[0]).toContain("self.signal('Boot.Started').set(true)");
      const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
      if (foreign) {
        await dialog.waitFor();
        // materialized() joined any runnable QuickJS start: on the old code a
        // placement starts while the reference-node question is still open.
        const pending = await page.evaluate(() => window.trustBoot.state());
        expect(pending.consentOpen).toBe(true);
        expect(pending.instances, 'No script instance may exist before Run').toBe(0);
        expect(pending.started, 'No script setup may run before Run').toBe(false);
        expect(await dialog.textContent()).toContain(http.foreign);
        await dialog.getByRole('button', { name: 'Run', exact: true }).click();
      }
      const wired = await page.evaluate(() => window.trustBoot.wired());
      expect(wired.instances).toBe(1); expect(wired.started).toBe(true);
      expect(wired.consentOpen).toBe(false);
      // The consent promise resolves before MUI's closing transition unmounts
      // the dialog. Script wiring is not a join for that DOM transition.
      await dialog.waitFor({ state: 'detached' });
      expect(await dialog.count()).toBe(0);
    } finally { await page.close(); }
  }, 120_000);

  it.each([true, false])('d: ?scripts&model=<foreign> asks, then Run=%s controls actual execution', async allow => {
    const page = await browser.newPage();
    try {
      await ready(page);
      const bytes = await page.evaluate(() => window.trustBoot.fixture(false));
      http.setBytes(new Uint8Array(bytes).buffer);
      const url = `${http.foreign}/model.glb`;
      const loaded = await page.evaluate(url => {
        history.replaceState({}, '', `?scripts&model=${encodeURIComponent(url)}`);
        return window.trustBoot.openFromQuery();
      }, url);
      expect(loaded.provenance).toMatchObject({ originClass: 'foreign-or-unknown', trusted: false });
      expect(loaded.transient).toBe(true);
      expect(loaded.instances).toBe(0); expect(loaded.started).toBe(false);
      const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
      await dialog.waitFor();
      expect(await dialog.textContent()).toContain(http.foreign);
      await dialog.getByRole('button', { name: allow ? 'Run' : "Don't run", exact: true }).click();
      const wired = await page.evaluate(() => window.trustBoot.wired());
      expect(wired.instances).toBe(allow ? 1 : 0); expect(wired.started).toBe(allow);
      expect(wired.consentOpen).toBe(false);
    } finally { await page.close(); }
  }, 120_000);

  it('a valid key authenticates a foreign RVE1 document without granting script consent', async () => {
    const page = await browser.newPage();
    try {
      await ready(page, false);
      const bytes = await page.evaluate(() => window.trustBoot.fixture(true));
      http.setBytesForPath('/encrypted/model.glb', new Uint8Array(bytes).buffer);
      const loaded = await page.evaluate(base => window.trustBoot.project(true, base), http.foreign + '/encrypted/');
      expect(loaded.provenance?.originClass).toBe('foreign-or-unknown');
      const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
      await dialog.waitFor();
      expect(await dialog.textContent()).toContain(http.foreign);
      expect((await page.evaluate(() => window.trustBoot.state())).instances).toBe(0);
      await dialog.getByRole('button', { name: "Don't run", exact: true }).click();
      const wired = await page.evaluate(() => window.trustBoot.wired());
      expect(wired.instances).toBe(0);
      expect(wired.started).toBe(false);
    } finally { await page.close(); }
  }, 120_000);

  it.each([false, true])('e: same-origin project runs without consent, including placement and edited draft after reload; encrypted=%s', async encrypted => {
    const page = await browser.newPage();
    try {
      await ready(page, false);
      const bytes = await page.evaluate(encrypted => window.trustBoot.fixture(encrypted), encrypted);
      http.setBytes(new Uint8Array(bytes).buffer);
      const opened = await page.evaluate(encrypted => window.trustBoot.project(encrypted), encrypted);
      expect(opened.provenance).toMatchObject({ originClass: 'same-origin-http', trusted: true });
      expect(opened.transient).toBe(false); expect(opened.consentOpen).toBe(false);
      const loaded = await page.evaluate(() => window.trustBoot.wired());
      expect(loaded.instances).toBe(1);
      expect(loaded.started).toBe(true); expect(loaded.consentOpen).toBe(false);
      expect(await page.evaluate(() => window.trustBoot.editAndAutosave())).toEqual({ savedDraft: true, dirty: true });
      await ready(page, false); // Same browser context: actual OPFS/localStorage draft survives.
      const resumed = await page.evaluate(encrypted => window.trustBoot.project(encrypted), encrypted);
      expect(resumed.provenance).toMatchObject({ originClass: 'local-input', trusted: true });
      expect(resumed.identity).toMatchObject({ kind: 'document', documentId: 'model' });
      expect(resumed.transient).toBe(false); expect(resumed.draftBacked).toBe(true);
      expect(resumed.consentOpen).toBe(false);
      expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(1);
      const placement = await page.evaluate(() => window.trustBoot.placement());
      expect(placement.bytes.originClass).toBe('same-origin-http');
      expect(placement.placed.originClass).toBe('same-origin-http');
      expect(placement.rootScript).toBe(false);
      expect(placement.childScripts).toBe(1);
      expect(placement.consentOpen).toBe(false);
      expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(2);
      expect(await page.getByRole('dialog', { name: 'Run scripts?' }).count()).toBe(0);
    } finally { await page.close(); }
  }, 120_000);

  it.each([{ count: 40, encrypted: false }, { count: 40, encrypted: true }, { count: 1, encrypted: true }])(
    '$count distinct assets, encrypted=$encrypted, cold and warm, without script opt-in', async ({ count, encrypted }) => {
      const page = await browser.newPage();
      try {
        const base = encrypted && count === 40 ? hosted : origin;
        if (base === hosted) await serveViewer(page, base);
        await ready(page, false, base);
        if (base === hosted) await page.evaluate(() => window.trustBoot.configure('/__trust_project/hosted/p/'));
        const main = await page.evaluate(e => window.trustBoot.fixture(e), encrypted);
        http.setBytesForPath('/hosted/p/model.glb', new Uint8Array(main).buffer);
        http.setBytes(new Uint8Array(main).buffer);
        const parts = await page.evaluate(([n, e]: [number, boolean]) => window.trustBoot.partFixtures(n, e),
          [count, encrypted] as [number, boolean]);
        expect(new Set(parts.map(p => p.sha256)).size).toBe(count);
        http.setJsonForPath('/parts/project.json', { schemaVersion: 2, id: 'parts', name: 'Parts',
          documents: parts.map(({ id, path, sha256 }) => ({ id, path, sha256, name: id })) });
        for (const part of parts) http.setBytesForPath('/parts/' + part.path, new Uint8Array(part.data).buffer);
        await page.evaluate(e => window.trustBoot.project(e), encrypted);
        expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(1);
        const result = await page.evaluate(([e, n]: [boolean, number]) => window.trustBoot.parts(e, n),
          [encrypted, count] as [boolean, number]);
        expect(result).toMatchObject({ starts: 40, decodes: count, open: false, same: true, released: true,
          leases: encrypted ? count : 0, liveClasses: [encrypted ? 'foreign-or-unknown' : 'same-origin-http'] });
        if (base === hosted) {
          const project = base + '/__trust_project/hosted/p/';
          await page.route(project + 'a.js', route => route.fulfill({ contentType: 'text/javascript', body: 'export default 42' }));
          expect(await page.evaluate(p => window.trustBoot.checkProjectCode(p), project)).toMatchObject({
            prompts: 1, imports: 0, ran: false, bundled: false, sandbox: true, sandboxPrompts: 0,
          });
        }
        expect(await page.getByRole('dialog', { name: 'Run scripts?' }).count()).toBe(0);
        if (encrypted && count === 1) {
          expect(await page.evaluate(() => window.trustBoot.releasePaths())).toEqual({
            loadError: true, cancelled: true, leases: 3, released: true,
          });
        }
      } finally { await page.close(); }
    }, 120_000);

  it.each([false, true])('a direct CONNECT folder URL on the viewer host never auto-runs (opt-in=%s)', async scripts => {
    const page = await browser.newPage();
    try {
      await ready(page, scripts);
      const body = Buffer.from(await page.evaluate(() => window.trustBoot.fixture(false)));
      const url = origin + '/project-folders/fixture/files/part.glb';
      await page.route(url + '*', route => route.fulfill({ contentType: 'model/gltf-binary', body }));
      for (let pass = 0; pass < 2; pass++) {
        if (pass) await ready(page, scripts);
        const opened = await page.evaluate(url => window.trustBoot.open(url), url);
        expect(opened.provenance?.originClass).toBe('same-origin-http');
        expect(opened.instances).toBe(0);
        const question = page.getByRole('dialog', { name: 'Run scripts?' });
        await question.waitFor();
        await question.getByRole('button', { name: "Don't run" }).click();
        expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(0);
      }
    } finally { await page.close(); }
  }, 120_000);

  it.each([
    { source: 'https://web.realvirtual.io', asks: true, liveQuestion: false },
    { source: 'https://web.realvirtual.io', asks: true, liveQuestion: true },
    { source: 'https://library.realvirtual.io', asks: false, liveQuestion: false },
    { source: 'https://downloads.test', asks: true, liveQuestion: false },
  ])('late part from $source, asks=$asks, liveQuestion=$liveQuestion, fresh and warm', async ({ source, asks, liveQuestion }) => {
    const page = await browser.newPage();
    try {
      const base = liveQuestion ? partner : origin;
      if (base !== origin) await serveViewer(page, base);
      await ready(page, false, base);
      const main = await page.evaluate(() => window.trustBoot.fixture(false));
      http.setBytesForPath('/hosted/p/model.glb', new Uint8Array(main).buffer);
      const body = Buffer.from(await page.evaluate(() => window.trustBoot.fixture(false, 'Placed')));
      const url = source + '/codeB/part.glb';
      await page.route(source + '/**', route => route.fulfill({
        contentType: 'model/gltf-binary', headers: { 'Access-Control-Allow-Origin': '*' }, body,
      }));
      for (let pass = 0; pass < 2; pass++) {
        if (pass) await ready(page, false, base);
        await page.evaluate(() => window.trustBoot.project(false));
        expect((await page.evaluate(() => window.trustBoot.wired())).instances).toBe(1);
        const part = await page.evaluate(url => window.trustBoot.placement(url), url);
        expect(part.placed.originClass).toBe('foreign-or-unknown');
        expect(part.consentOpen).toBe(asks);
        if (asks) {
          expect(part.instances).toBe(1);
          const dialog = page.getByRole('dialog', { name: 'Run scripts?' });
          await dialog.waitFor();
          expect(await dialog.textContent()).toContain(source);
          await dialog.getByRole('button', { name: liveQuestion ? 'Run' : "Don't run", exact: true }).click();
        }
        const result = await page.evaluate(() => window.trustBoot.wired());
        expect(result.instances).toBe(asks && !liveQuestion ? 1 : 2);
        expect(result.untrustedRunning).toBe(liveQuestion);
        expect(result.consentOpen).toBe(false);
      }
    } finally { await page.close(); }
  }, 120_000);

  it('the dev server discovers no dependency after it started (add it to optimizeDeps.include in vite.config.ts)', () => {
    expect(lateDependencies).toEqual([]);
  });
});
