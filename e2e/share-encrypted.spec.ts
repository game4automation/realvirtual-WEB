// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2327 §9.4 — an encrypted share, sender -> contract stub -> receiver.
 *
 * Sender: the real pipeline the Share dialog runs (`runEncryptedShare`:
 * stamp -> budget -> encrypt -> upload the ciphertext), loaded from the dev
 * server into a page, talking to `tests/helpers/rv-share-backend-stub.ts`,
 * which runs in this Node process and keeps state across browser contexts.
 * The dialog's own UI, lifecycle and texts are covered in
 * `tests/share-dialog-encrypt.test.tsx`.
 *
 * Receiver: every variant in a NEW browser context through the real URL and the
 * real app boot. Fragment secret and password live in module variables of
 * `password-gate.tsx`; a second viewer in the same page would not be fresh.
 * - complete link (`#k=…&pw=…`) opens without a password prompt;
 * - link with `#k=` only shows the password gate, the right password opens it;
 * - link without `#k=` says the link is incomplete.
 *
 * Needs the private sibling repository: decryption is customer tier
 * (`share-decrypt.register.ts`), contained in the demo build the links target.
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Browser, type BrowserContext, type Page } from 'playwright/test';
import { ShareBackendStub } from '../tests/helpers/rv-share-backend-stub';

const HERE = dirname(fileURLToPath(import.meta.url));
const HAS_SHARE_DECRYPTOR = [
  resolve(HERE, '../../realvirtual-WebViewer-Private~/src/features/share-decrypt.register.ts'),
  resolve(HERE, '../../realvirtual-web-pro/src/features/share-decrypt.register.ts'),
].some(candidate => existsSync(candidate));

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': '*',
};

interface BridgeRequest { url: string; method: string; headers: Record<string, string>; text?: string; b64?: string }
interface BridgeResponse { status: number; headers: Record<string, string>; b64: string }
interface SenderResult { id: string; complete: string; link: string; password: string; expiresAt: string }

function toArrayBuffer(bytes: Buffer): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

/** The stub's `fetch`, callable from a page through `exposeFunction`. */
function bridgeTo(stub: ShareBackendStub) {
  return async (req: BridgeRequest): Promise<BridgeResponse> => {
    const body = req.b64 !== undefined ? toArrayBuffer(Buffer.from(req.b64, 'base64')) : req.text;
    const resp = await stub.fetch(req.url, { method: req.method, headers: req.headers, body });
    const headers: Record<string, string> = {};
    resp.headers.forEach((value, key) => { headers[key] = value; });
    return { status: resp.status, headers, b64: Buffer.from(await resp.arrayBuffer()).toString('base64') };
  };
}

/** Sender side: run the dialog's pipeline in a page against the stub. */
const SENDER_SCRIPT = (apiBase: string) => `(async () => {
  const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
  const fromB64 = (b) => Uint8Array.from(atob(b), c => c.charCodeAt(0));
  const bridgeFetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input.url ?? String(input));
    const headers = {};
    new Headers(init.headers ?? {}).forEach((v, k) => { headers[k] = v; });
    const req = { url, method: init.method ?? 'GET', headers };
    if (typeof init.body === 'string') req.text = init.body;
    else if (init.body instanceof ArrayBuffer) req.b64 = toB64(new Uint8Array(init.body));
    else if (ArrayBuffer.isView(init.body)) req.b64 = toB64(new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength));
    const r = await window.__rvShareStub(req);
    return new Response(r.status === 204 ? null : fromB64(r.b64), { status: r.status, headers: r.headers });
  };
  const glb = () => {
    const json = new TextEncoder().encode(JSON.stringify({
      asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'E2E encrypted part' }],
    }));
    const length = (json.byteLength + 3) & ~3;
    const buffer = new ArrayBuffer(20 + length);
    const view = new DataView(buffer);
    view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, buffer.byteLength, true);
    view.setUint32(12, length, true); view.setUint32(16, 0x4e4f534a, true);
    const bytes = new Uint8Array(buffer); bytes.fill(0x20, 20); bytes.set(json, 20);
    return buffer;
  };
  const session = await import('/src/core/share/rv-share-session.ts');
  const consent = await import('/src/core/share/rv-share-consent.ts');
  const meta = await import('/src/core/share/rv-share-meta.ts');
  const flow = await import('/src/core/share/rv-share-encrypted-flow.ts');
  const restore = session.configureShareApi({ baseUrl: ${JSON.stringify(apiBase)}, fetchImpl: bridgeFetch });
  try {
    const limits = await session.fetchShareLimits();
    if (!limits) throw new Error('stub limits unavailable');
    const accepted = consent.buildTermsAcceptance(consent.saveShareConsent(limits.termsVersion));
    return await flow.runEncryptedShare({
      getBytes: glb,
      meta: { v: meta.RV_SHARE_VERSION, name: 'E2E encrypted share', allowDownload: false },
      serverMaxBytes: limits.maxFileBytes,
      upload: { terms: accepted, email: 'sender@example.org', filename: 'e2e-encrypted' },
    });
  } finally {
    restore();
    consent.clearShareConsent();
  }
})()`;

/** Serve the share API resolve route and the stub's storage to a receiver context. */
async function routeShareBackend(context: BrowserContext, stub: ShareBackendStub): Promise<void> {
  const storageOrigin = new URL(stub.storageBase).origin;
  await context.route(url => url.origin === storageOrigin || /\/shares\/[^/]+\/resolve$/.test(url.pathname), async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: CORS }); return; }
    const url = new URL(request.url());
    const target = url.origin === storageOrigin
      ? url.href
      : stub.apiBase + url.pathname.slice(url.pathname.indexOf('/shares/')) + url.search;
    const resp = await stub.fetch(target, { method: request.method(), headers: request.headers() });
    const headers: Record<string, string> = { ...CORS };
    resp.headers.forEach((value, key) => { headers[key] = value; });
    await route.fulfill({ status: resp.status, headers, body: Buffer.from(await resp.arrayBuffer()) });
  });
}

/** The share points at the public demo; open the same query and fragment on the dev server. */
function onDevServer(link: string, baseURL: string | undefined): string {
  const url = new URL(link);
  return new URL(`/${url.search}${url.hash}`, baseURL ?? 'http://localhost:5187').href;
}

async function freshReceiver(browser: Browser, stub: ShareBackendStub): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext();
  await routeShareBackend(context, stub);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  return { context, page, errors };
}

const gate = (page: Page) => page.locator('#rv-password-gate-root');
const card = (page: Page) => page.locator('[data-testid="shared-glb-info-card"]');
const cardError = (page: Page) => page.locator('[data-testid="shared-glb-error"]');

test.describe('plan-2327 §9.4 — encrypted share, sender to receiver', () => {
  test.skip(!HAS_SHARE_DECRYPTOR, 'needs the private sibling repository (share decryptor, customer tier)');
  test.describe.configure({ mode: 'serial' });

  const stub = new ShareBackendStub({ altchaTestMode: true });
  let shared: SenderResult;

  test.beforeAll(async ({ browser, baseURL }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.exposeFunction('__rvShareStub', bridgeTo(stub));
      await page.goto(new URL('/', baseURL ?? 'http://localhost:5187').href, { waitUntil: 'domcontentloaded' });
      shared = await page.evaluate(SENDER_SCRIPT(stub.apiBase)) as SenderResult;
    } finally {
      await context.close();
    }
    // Only ciphertext went to storage, and nothing secret went to the API.
    const put = stub.requests.find(req => req.method === 'PUT');
    expect(put?.byteLength).toBeGreaterThan(0);
    const fragment = new URLSearchParams(new URL(shared.complete).hash.slice(1));
    for (const req of stub.requests) {
      expect(`${req.url} ${req.body ?? ''}`).not.toContain(fragment.get('k')!);
      expect(`${req.url} ${req.body ?? ''}`).not.toContain(shared.password);
    }
    expect(stub.stateOf(shared.id)).toBe('confirmed');
  });

  test('the complete link opens without a password prompt', async ({ browser, baseURL }) => {
    test.setTimeout(90_000);
    const { context, page, errors } = await freshReceiver(browser, stub);
    try {
      await page.goto(onDevServer(shared.complete, baseURL), { waitUntil: 'domcontentloaded' });
      await expect(card(page)).toBeVisible({ timeout: 45_000 });
      await expect(cardError(page)).toHaveCount(0);
      await expect(gate(page)).toHaveCount(0);
      // The secrets are scrubbed from the address bar after boot.
      expect(new URL(page.url()).hash).toBe('');
      expect(errors.filter(e => !/ResizeObserver|favicon/.test(e))).toEqual([]);
    } finally { await context.close(); }
  });

  test('the link without pw asks for the password, and the right one opens the model', async ({ browser, baseURL }) => {
    test.setTimeout(90_000);
    expect(shared.link).not.toContain('pw=');
    const { context, page } = await freshReceiver(browser, stub);
    try {
      await page.goto(onDevServer(shared.link, baseURL), { waitUntil: 'domcontentloaded' });
      const input = gate(page).locator('input');
      await expect(input).toBeVisible({ timeout: 45_000 });
      await input.fill(shared.password);
      await input.press('Enter');
      await expect(card(page)).toBeVisible({ timeout: 45_000 });
      await expect(cardError(page)).toHaveCount(0);
      await expect(gate(page).locator('input')).toHaveCount(0, { timeout: 20_000 });
    } finally { await context.close(); }
  });

  test('a link without #k= says it is incomplete', async ({ browser, baseURL }) => {
    test.setTimeout(90_000);
    const bare = shared.link.slice(0, shared.link.indexOf('#'));
    const { context, page } = await freshReceiver(browser, stub);
    try {
      await page.goto(onDevServer(bare, baseURL), { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-testid="shared-glb-error"], #rv-password-gate-root')
        .filter({ hasText: /incomplete/i }).first()).toBeVisible({ timeout: 45_000 });
      await expect(gate(page).locator('input')).toHaveCount(0);
    } finally { await context.close(); }
  });
});
