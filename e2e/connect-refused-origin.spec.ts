// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from 'playwright/test';

if (process.env.RV_E2E_CHANNEL) test.use({ channel: process.env.RV_E2E_CHANNEL });
test.use({ serviceWorkers: 'block' });

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test('a real opaque health response distinguishes a CORS refusal from a closed port', async ({ page, baseURL }, testInfo) => {
  const events: Record<string, unknown>[] = [];
  const serverCounts: Record<string, Record<string, number>> = { gateway: {}, harness: {}, stopped: {} };
  const received: Record<string, unknown>[] = [];
  const probeUrls = new Set<string>();
  const recordRequest = (server: string, req: import('node:http').IncomingMessage) => {
    const key = `${req.method} ${req.url}`;
    serverCounts[server][key] = (serverCounts[server][key] ?? 0) + 1;
    received.push({ server, method: req.method, path: req.url, origin: req.headers.origin,
      fetchMode: req.headers['sec-fetch-mode'], fetchSite: req.headers['sec-fetch-site'],
      preflightMethod: req.headers['access-control-request-method'],
      preflightHeaders: req.headers['access-control-request-headers'] });
  };
  const diagnostics: Record<string, unknown> = {
    browserVersion: page.context().browser()?.version(), channel: process.env.RV_E2E_CHANNEL ?? null,
    baseURL, events, serverCounts, received,
    context: { serviceWorkers: 'block', offline: testInfo.project.use.offline ?? false,
      bypassCSP: testInfo.project.use.bypassCSP ?? false,
      extraHTTPHeaderNames: Object.keys(testInfo.project.use.extraHTTPHeaders ?? {}),
      proxyServer: testInfo.project.use.proxy?.server ?? null,
      launchArgs: testInfo.project.use.launchOptions?.args ?? [] },
  };
  page.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning') {
      events.push({ event: 'console', type: message.type(), text: message.text(), location: message.location() });
    }
  });
  page.on('requestfailed', request => events.push({ event: 'requestfailed', url: request.url(),
    method: request.method(), errorText: request.failure()?.errorText }));
  page.on('request', request => {
    if (probeUrls.has(request.url())) events.push({ event: 'request', url: request.url(),
      method: request.method(), resourceType: request.resourceType(), headers: request.headers() });
  });
  page.on('response', response => {
    if (probeUrls.has(response.url())) events.push({ event: 'response', url: response.url(),
      status: response.status(), headers: response.headers(), fromServiceWorker: response.fromServiceWorker() });
  });
  const gateway = createServer((req, res) => {
    recordRequest('gateway', req);
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
    } else {
      res.writeHead(403);
      res.end();
    }
    // Deliberately no Access-Control-Allow-Origin on ANY route.
  });
  // The first harness used page.route on the app's dev-server origin. Its no-cors probe to
  // the answering server failed in Chromium 145 and Chrome 157. The cause was not determined
  // (presumably request interception); keep this page on its own server instead.
  const harness = createServer((req, res) => {
    recordRequest('harness', req);
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>Gateway probe evidence</title>');
  });
  const stopped = createServer((req, res) => { recordRequest('stopped', req); res.end(); });
  try {
    const gatewayUrl = await listen(gateway);
    const harnessUrl = await listen(harness);
    const closedUrl = await listen(stopped);
    await close(stopped);
    probeUrls.add(`${gatewayUrl}/health`);
    probeUrls.add(`${closedUrl}/health`);
    // Vite's default CORS origin pattern allows this 127.0.0.1 origin. Import real app code
    // by absolute URL, with no app boot, page routing, CSP or service worker on the harness.
    const moduleUrl = new URL('/src/core/hmi/connect-config-ops.ts', baseURL).href;
    probeUrls.add(moduleUrl); // Also expose Vite's actual module CORS/response headers.
    diagnostics.urls = { gatewayUrl, closedUrl, harnessUrl, moduleUrl };
    const navigation = await page.goto(harnessUrl);
    diagnostics.harnessHeaders = navigation?.headers();
    diagnostics.pageEnvironment = await page.evaluate(() => ({ origin: location.origin,
      serviceWorkerController: navigator.serviceWorker?.controller?.scriptURL ?? null,
      cspMeta: [...document.querySelectorAll('meta[http-equiv]')].map(meta => ({
        name: meta.getAttribute('http-equiv'), content: meta.getAttribute('content'),
      })) }));
    expect(new URL(page.url()).origin).not.toBe(gatewayUrl);

    const results = await page.evaluate(async ({ urls, modulePath }) => {
      const { classifyGatewayProbeFailure } = await import(/* @vite-ignore */ modulePath);
      const outcomes = [];
      for (const url of urls) {
        let corsError: { name: string; message: string } | null = null;
        let initialError: unknown;
        try {
          await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) });
        } catch (error) {
          initialError = error;
          corsError = { name: (error as Error).name, message: (error as Error).message };
        }
        let opaqueType: string | null = null;
        let opaqueError: { name: string; message: string } | null = null;
        const kind = await classifyGatewayProbeFailure(initialError, url, {
          // The harness itself is loopback. Inject the hosted-page context to enter diagnosis;
          // both requests below still run in real Chromium across two different actual origins.
          // Permission resolution and the loopback-page guard have separate injected unit tests.
          pageOrigin: 'https://viewer.example.com',
          permissions: { query: async () => ({ state: 'granted' }) },
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            try {
              const response = await fetch(input, init);
              opaqueType = response.type;
              return response;
            } catch (error) {
              opaqueError = { name: (error as Error).name, message: (error as Error).message };
              throw error;
            }
          },
        });
        outcomes.push({ corsError, opaqueType, opaqueError, kind });
      }
      return outcomes;
    }, { urls: [gatewayUrl, closedUrl], modulePath: moduleUrl });
    diagnostics.results = results;
    const evidence = JSON.stringify(diagnostics, null, 2);
    expect(results[0], evidence).toMatchObject({ corsError: { name: 'TypeError' }, opaqueType: 'opaque', opaqueError: null, kind: 'refused-origin' });
    expect(results[1], evidence).toMatchObject({ corsError: { name: 'TypeError' }, opaqueType: null, opaqueError: { name: 'TypeError' }, kind: 'unreachable' });
  } finally {
    try {
      // stdout survives assertion/evaluate failures and is visible without opening an HTML report.
      console.log('[connect-refused-origin diagnostics]', JSON.stringify(diagnostics, null, 2));
      await testInfo.attach('connect-refused-origin-diagnostics', {
        body: JSON.stringify(diagnostics, null, 2), contentType: 'application/json',
      });
    } finally {
      await Promise.all([close(gateway), close(harness), close(stopped)]);
    }
  }
});
