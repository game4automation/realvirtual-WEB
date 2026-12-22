// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Trusted content: real HTTP + Chromium integration; synthetic GLB fixtures only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { chromium, type Browser, type Page } from 'playwright';
import type {} from './helpers/trusted-code-sources';
import { lateDependencyLogger, waitForDevServerReady } from './helpers/vite-dev-server-ready';

let vite: ViteDevServer, browser: Browser, origin: string, listed: string, foreign: string;
// Dependencies the dev server pre-bundled only after it started; each reloads a running page (LOP #662).
const lateDependencies: string[] = [];
const servers: Server[] = [];
const routes = new Map<string, Uint8Array | string>();
async function httpOrigin() {
  const server = createHttpServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://fixture').pathname;
    res.setHeader('Access-Control-Allow-Origin', '*');
    const value = routes.get(path);
    if (value === undefined) { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Type', path.endsWith('.kin.json') ? 'application/json' : 'model/gltf-binary');
    res.end(typeof value === 'string' ? value : Buffer.from(value));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  return `http://127.0.0.1:${address.port}`;
}
beforeAll(async () => {
  listed = await httpOrigin(); foreign = await httpOrigin();
  vite = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), base: '/',
    // Own optimizer cache. script-trust-boot starts its dev server at the same moment with a different
    // config hash; sharing node_modules/.vite they invalidated each other ("config has changed") and
    // re-bundled into the same deps folder concurrently, and this server never came up (LOP #662).
    cacheDir: 'node_modules/.vite-trusted-code-sources',
    optimizeDeps: { entries: ['tests/helpers/trusted-code-sources.ts'] },
    customLogger: lateDependencyLogger(lateDependencies),
    server: { host: '127.0.0.1', port: 0, strictPort: false, open: false },
    plugins: [{ name: 'content-trust-spike-page', enforce: 'pre', configureServer(server) {
      server.middlewares.use('/__trusted_code_sources.html', async (_req, res, next) => {
        try {
          const html = await server.transformIndexHtml('/__trusted_code_sources.html',
            '<!doctype html><html><body><script type="module" src="/tests/helpers/trusted-code-sources.ts"></script></body></html>');
          res.setHeader('Content-Type', 'text/html'); res.end(html);
        } catch (error) { next(error); }
      });
    } }],
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('No Vite port');
  origin = `http://127.0.0.1:${address.port}`;
  // A cold optimizer cache is pre-bundled here, not inside the first test's page load (LOP #662).
  await waitForDevServerReady(vite, ['/tests/helpers/trusted-code-sources.ts']);
  browser = await chromium.launch({ headless: true });
}, 120_000);
afterAll(async () => {
  await browser?.close(); await vite?.close();
  await Promise.all(servers.map(server => new Promise<void>(resolve => {
    server.close(() => resolve()); server.closeAllConnections();
  })));
});
async function ready(page: Page) {
  page.removeAllListeners('pageerror');
  page.on('pageerror', error => console.error('[Content trust browser error]', error.message));
  await page.goto(`${origin}/__trusted_code_sources.html`);
  await page.waitForFunction(() => !!window.trustedCodeSourcesTest, undefined, { timeout: 90_000 });
  await page.evaluate(listed => window.trustedCodeSourcesTest.reset([listed]), listed);
}
async function fixture(page: Page, path: string, override = false, includeScript = true, sourceAttempt = false) {
  const url = `${listed}/${path}.glb`;
  const data = await page.evaluate(({ url, override, includeScript, sourceAttempt }) => window.trustedCodeSourcesTest.fixture(url, override, includeScript, sourceAttempt), { url, override, includeScript, sourceAttempt });
  routes.set(`/${path}.glb`, new Uint8Array(data.asset));
  routes.set(`/${path}-outer.glb`, new Uint8Array(data.outer));
  routes.delete(`/${path}.kin.json`);
  return { url, ...data };
}

describe('Trusted content through the real viewer and placement recipe', () => {
  it('1a: direct listed GLB runs WebComponent and hashes unchanged generator text', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'direct');
      const loaded = await page.evaluate(url => window.trustedCodeSourcesTest.open(url), f.url);
      expect(loaded.consent).toBeNull();
      expect(loaded.codes.filter(c => c.kind === 'Sandbox').map(c => c.key)).toContain(f.keys.generator);
      expect(loaded.codes.filter(c => c.kind === 'WebComponent').map(c => c.key)).toContain(f.keys.script);
      expect(loaded.codes.every(c => c.trusted)).toBe(true);
      expect(await page.evaluate(() => window.trustedCodeSourcesTest.wired())).toMatchObject({ instances: 1, started: true, consent: null, grants: null });
    } finally { await page.close(); }
  }, 120_000);

  it('1b: layout.setParams from mcp generates and bakes listed code with identical key', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'command');
      const command = await page.evaluate(url => window.trustedCodeSourcesTest.command(url, 300), f.url);
      expect(command.result).toMatchObject({ ok: true, value: { status: 'applied' } });
      expect(command.values).toEqual({ L: 300 }); expect(command.key).toBe(f.keys.generator);
      expect(command.stats.generatorRuns).toBeGreaterThan(0);
      expect(command.consent).toBeNull(); expect(command.grants).toBeNull();
    } finally { await page.close(); }
  }, 120_000);

  it('a reload argument cannot borrow the stored listed script hash', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'reload-argument');
      await page.evaluate(url => window.trustedCodeSourcesTest.open(url), f.url);
      await page.evaluate(() => window.trustedCodeSourcesTest.wired());
      const reloaded = await page.evaluate(() => window.trustedCodeSourcesTest.reloadArgumentOverride());
      expect(reloaded.before.consent).toMatchObject({ kind: 'script', origin: listed });
      expect(reloaded.allowed).toBe(false);
      expect(reloaded.runningCode).toBe(reloaded.storedCode);
      expect(reloaded.runningCode).not.toContain('// outer override');
    } finally { await page.close(); }
  }, 120_000);

  it('2: ModelCache-applied sidecar code does not inherit the listed GLB origin', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'sidecar');
      routes.set('/sidecar.kin.json', f.sidecar);
      const command = await page.evaluate(url => window.trustedCodeSourcesTest.command(url, 310), f.url);
      expect(command.origin.sourceOrigin).toBe(listed);
      expect(command.webCodes).toHaveLength(1);
      expect(command.webCodes[0].code).toContain('// outer override'); expect(command.webCodes[0].key).not.toBe(f.keys.script);
      expect(command.consent).toMatchObject({ kind: 'script', origin: listed });
      expect(command.instances).toBe(0);
      // The existing override policy strips ParametricComponent.Code. Its
      // unchanged generator remains trusted; WebComponent code must ask.
      expect(command.key).toBe(f.keys.generator);
      expect(command.result).toMatchObject({ ok: true });
      expect(command.grants).toBeNull();
    } finally { await page.close(); }
  }, 120_000);

  it.each([false, true])('3: foreign outer document, code override=%s', async override => {
    const page = await browser.newPage();
    try {
      await ready(page); const path = override ? 'outer-edit' : 'outer-same';
      await fixture(page, path, override);
      const loaded = await page.evaluate(url => window.trustedCodeSourcesTest.open(url), `${foreign}/${path}-outer.glb`);
      expect(loaded.codes.some(c => c.kind === 'WebComponent')).toBe(true);
      if (override) {
        expect(loaded.codes.some(c => c.code.includes('// outer override') && !c.trusted)).toBe(true);
        expect(loaded.consent).toMatchObject({ kind: 'script', origin: foreign });
        expect(loaded.instances).toBe(0);
      } else {
        expect(loaded.consent).toBeNull();
        expect(await page.evaluate(() => window.trustedCodeSourcesTest.wired())).toMatchObject({ instances: 1, started: true, grants: null });
      }
    } finally { await page.close(); }
  }, 120_000);

  it('4: real page reload + warm blob cache without origin evidence asks once and persists no grant', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'warm', false, false);
      expect((await page.evaluate(url => window.trustedCodeSourcesTest.command(url, 320), f.url)).result).toMatchObject({ ok: true });
      expect(await page.evaluate(url => window.trustedCodeSourcesTest.dropCachedOrigin(url), f.url)).toBeGreaterThan(0);
      await ready(page); // Same context's Cache API survives; runtime hash set does not.
      const command = await page.evaluate(url => window.trustedCodeSourcesTest.command(url, 330), f.url);
      expect(command.origin.sourceUrl).toBeNull();
      expect(command.result).toMatchObject({ ok: false, kind: 'consent-required' });
      const asked = await page.evaluate(() => window.trustedCodeSourcesTest.warmConsent());
      expect(asked.before.consent).toMatchObject({ kind: 'script' });
      expect(asked.after.consent).toBeNull(); expect(asked.after.grants).toBeNull();
    } finally { await page.close(); }
  }, 120_000);
  it('U1: the real editor refuses a source change while its consent is pending', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'editor-race', false, false);
      await page.evaluate(url => window.trustedCodeSourcesTest.open(url), f.url);
      const result = await page.evaluate(() => window.trustedCodeSourcesTest.editorRace());
      expect(result).toMatchObject({ status: 'failed', error: { code: 'parametric-generator-refused' } });
    } finally { await page.close(); }
  }, 120_000);

  it('U2: approving B and reloading its known neighbour still asks on Live attach', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'live-neighbours');
      await page.evaluate(url => window.trustedCodeSourcesTest.open(url), f.url);
      await page.evaluate(() => window.trustedCodeSourcesTest.wired());
      const result = await page.evaluate(() => window.trustedCodeSourcesTest.liveNeighbours());
      expect(result).toMatchObject({ unknownRunning: true, kind: 'live-attach', attached: false });
      expect(result.code).toContain('// outer override');
    } finally { await page.close(); }
  }, 120_000);

  it.each([false, true])('trusted code keeps Live rights; attach during cold WASM start=%s', async cold => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, cold ? 'live-cold' : 'live-before');
      const result = await page.evaluate(({ url, cold }) => cold
        ? window.trustedCodeSourcesTest.coldAttach(url) : window.trustedCodeSourcesTest.connectedLoad(url), { url: f.url, cold });
      expect(result.consent).toBeNull();
      expect(await page.evaluate(() => window.trustedCodeSourcesTest.wired())).toMatchObject({ instances: 1, started: true });
    } finally { await page.close(); }
  }, 120_000);

  it('removing the source revokes code on a real warm ModelCache load', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'removed-source', false, false);
      expect((await page.evaluate(url => window.trustedCodeSourcesTest.command(url, 401), f.url)).result).toMatchObject({ ok: true });
      await page.evaluate(() => window.trustedCodeSourcesTest.setSources([]));
      const next = await page.evaluate(url => window.trustedCodeSourcesTest.command(url, 402), f.url);
      expect(next.result).toMatchObject({ ok: false, kind: 'consent-required' });
      expect(next.grants).toBeNull();
    } finally { await page.close(); }
  }, 120_000);

  it('identical known code in a later foreign direct document is intentionally recognized', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); const f = await fixture(page, 'identical-foreign');
      await page.evaluate(url => window.trustedCodeSourcesTest.open(url), f.url);
      await page.evaluate(() => window.trustedCodeSourcesTest.wired());
      const next = await page.evaluate(url => window.trustedCodeSourcesTest.open(url), `${foreign}/identical-foreign.glb`);
      expect(next.consent).toBeNull();
      expect(await page.evaluate(() => window.trustedCodeSourcesTest.wired())).toMatchObject({ instances: 1, started: true, grants: null });
    } finally { await page.close(); }
  }, 120_000);

  it('model fields, sidecar settings and source URL parameters cannot populate an empty trusted list', async () => {
    const page = await browser.newPage();
    try {
      await ready(page); await fixture(page, 'settings-injection', false, true, true);
      routes.set('/settings-injection.kin.json', JSON.stringify({ behaviors: [],
        trustedCodeSources: [foreign], Settings: { TrustedCodeSources: [foreign] } }));
      await page.evaluate(() => window.trustedCodeSourcesTest.setSources([]));
      const loaded = await page.evaluate(url => window.trustedCodeSourcesTest.open(url),
        `${foreign}/settings-injection.glb?trustedCodeSources=${encodeURIComponent(foreign)}`);
      expect(loaded.consent).toMatchObject({ kind: 'script', origin: foreign });
      expect(loaded.instances).toBe(0);
      expect(await page.evaluate(() => window.trustedCodeSourcesTest.getSources())).toEqual([]);
    } finally { await page.close(); }
  }, 120_000);

  it('the dev server discovers no dependency after it started (add it to optimizeDeps.include in vite.config.ts)', () => {
    expect(lateDependencies).toEqual([]);
  });
});
