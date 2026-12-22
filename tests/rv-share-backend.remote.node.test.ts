// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
//
// plan-2250 Phase 4 (test 9.8): the API part of the share upload suite against a REAL server. Skipped
// unless RV_SHARE_REMOTE_BASE names one (staging, e.g. https://<host>/v2).
import assert from 'node:assert/strict';
import { afterAll, afterEach, beforeAll, describe, it } from 'vitest';
import { configureShareApi, fetchShareLimits, shareApiRequest, type ShareLimits,
  type ShareTermsAcceptance } from '../src/core/share/rv-share-session';
import { deleteShare, resolveShare, resolveShareDownloadUrl, sha256Hex, uploadSharedGlb,
  type SharedUploadResult } from '../src/core/share/rv-share-upload';
import { solveChallenge } from '../src/core/share/rv-share-challenge';

/** Small, valid WEB GLB. No external buffers/images and no browser APIs. */
function webGlb(generator = 'realvirtual WEB 0.0.0-test'): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0', generator },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Remote suite', extras: { realvirtual: {} } }] }));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const bytes = new Uint8Array(20 + jsonLength), view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, bytes.length, true);
  view.setUint32(12, jsonLength, true); view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(0x20, 20); bytes.set(json, 20);
  return bytes.buffer;
}

interface Created {
  id: string;
  deleteKey: string;
  uploadUrl: string;
  uploadMethod: string;
  uploadHeaders: Record<string, string>;
}

// Destination: WEB/tests/rv-share-backend.remote.node.test.ts. The browser
// config excludes *.node.test.ts; only the Node config collects this name.
// Run serially, once per staging IP: the real service's quotas still apply.
describe.skipIf(!process.env.RV_SHARE_REMOTE_BASE)('share backend remote v2 (explicit opt-in, real server)', () => {
  const baseUrl = process.env.RV_SHARE_REMOTE_BASE!;
  const origin = process.env.RV_SHARE_REMOTE_ALLOWED_ORIGIN ?? 'https://web.realvirtual.io';
  const owned = new Map<string, string>();
  let restore: (() => void) | undefined;
  let limits: ShareLimits;
  let terms: ShareTermsAcceptance;

  beforeAll(async () => {
    let validBase = false;
    try {
      const url = new URL(baseUrl);
      validBase = !url.username && !url.password && !url.search && !url.hash && url.pathname === '/v2'
        && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
    } catch { /* Fail with a static message, without echoing configuration. */ }
    assert.ok(validBase, 'RV_SHARE_REMOTE_BASE must be an origin plus /v2, without trailing slash or credentials.');
    restore = configureShareApi({ baseUrl, fetchImpl: fetch });
    const response = await fetchShareLimits();
    assert.ok(response, 'Remote limits unavailable.');
    limits = response;
    terms = { demoNoWarranty: true, publicLink: true, rightsAndTerms: true,
      version: limits.termsVersion, acceptedAt: new Date().toISOString() };
  }, 30000);

  afterEach(async () => {
    // Only capabilities returned by this run are ever used for deletion.
    const cleanup = await Promise.allSettled([...owned].map(async ([id, key]) => {
      await deleteShare(id, key); owned.delete(id);
    }));
    assert.equal(cleanup.filter(result => result.status === 'rejected').length, 0, 'Remote cleanup failed; operator sweep may be needed.');
  }, 60000);
  afterAll(() => restore?.());

  async function upload(options: { idempotencyKey?: string } = {}): Promise<SharedUploadResult> {
    const result = await uploadSharedGlb(webGlb(), { v: 2, name: 'Remote suite', author: 'Integration test' }, { email: 'share-test@realvirtual.io', terms, ...options });
    owned.set(result.id, result.deleteKey);
    return result;
  }
  async function create(extra: Record<string, unknown> = {}, validAltcha = true): Promise<Created> {
    const bytes = webGlb();
    const result = await shareApiRequest<Created>({ method: 'POST', path: '/uploads', body: {
      email: 'share-test@realvirtual.io', filename: 'remote.glb', size: bytes.byteLength, sha256: await sha256Hex(bytes), contentType: 'model/gltf-binary',
      terms, ...(validAltcha ? { altcha: await solveChallenge() } : {}), ...extra,
    } });
    owned.set(result.id, result.deleteKey);
    return result;
  }
  async function put(created: Created, bytes = webGlb()) {
    const response = await fetch(created.uploadUrl, { method: created.uploadMethod ?? 'PUT', headers: created.uploadHeaders, body: bytes });
    assert.equal(response.ok, true, 'Presigned storage PUT failed.');
  }
  async function confirm(created: Created, key: string, extra: Record<string, unknown> = {}) {
    const bytes = webGlb();
    return shareApiRequest<{ id: string; url: string; expiresAt: string }>({ method: 'POST', path: `/uploads/${created.id}/confirm`,
      headers: { 'Idempotency-Key': key }, body: { sha256: await sha256Hex(bytes), size: bytes.byteLength, ...extra } });
  }
  async function fails(action: () => Promise<unknown>, status: number, code?: string, reason?: string) {
    // Avoid printing capabilities/signed URLs through full assertion error objects.
    let caught: any;
    try { await action(); } catch (error) { caught = error; }
    assert.ok(caught, 'Expected remote API rejection.');
    assert.equal(caught.status, status);
    if (code) assert.equal(caught.code, code);
    if (reason) assert.equal(caught.reason, reason);
  }

  it('anonymous ALTCHA upload, resolve token Range fetch and report 202 (9.1)', async () => {
    const started = Date.now(), result = await upload();
    assert.match(result.id, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(typeof result.deleteKey, 'string'); assert.ok(result.deleteKey.length > 20);
    assert.equal(new URL(result.url).searchParams.get('glb'), `s:${result.id}`);
    const resolved = await resolveShare(result.id);
    assert.equal(resolved.id, result.id); assert.equal(resolved.tier, 'demo'); assert.equal(resolved.allowDownload, false);
    const tokenExpiry = Date.parse(resolved.tokenExpiresAt);
    assert.ok(tokenExpiry > started && tokenExpiry <= Date.now() + 600000 + 10000);
    const signed = new URL(resolved.url);
    assert.ok(signed.pathname.startsWith(`/pub/${result.id}/`));
    assert.ok(signed.searchParams.has('token')); assert.equal(signed.searchParams.get('token_path'), `/pub/${result.id}/`);
    const response = await fetch(resolved.url, { headers: { Range: 'bytes=0-19' } });
    assert.equal(response.status, 206); assert.match(response.headers.get('content-range') ?? '', /^bytes 0-19\//);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array(webGlb()).slice(0, 20));
    // shareApiRequest returns JSON rather than status, so the raw call checks 202.
    const report = await fetch(`${baseUrl}/shares/${result.id}/report`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'remote-integration-test', message: 'Test-owned share; no takedown needed.' }) });
    assert.equal(report.status, 202);
  }, 180000);

  it('fixes expiry at 30 days, ignoring the legacy expiry field (9.2)', async () => {
    const started = Date.now();
    const created = await create({ expiry: 'never' }); await put(created);
    const confirmed = await confirm(created, crypto.randomUUID());
    const expiry = Date.parse(confirmed.expiresAt), duration = 30 * 86400000;
    assert.ok(expiry >= started + duration - 10000 && expiry <= Date.now() + duration + 10000);
    assert.equal((await resolveShare(created.id)).shareExpiresAt, confirmed.expiresAt);
  }, 180000);

  it.skipIf(!process.env.RV_SHARE_REMOTE_FIXTURE_EXPIRED_ID)('returns 410 expired for the operator-provisioned fixture (9.2; no fixture deletion)', async () => {
    const id = process.env.RV_SHARE_REMOTE_FIXTURE_EXPIRED_ID!;
    assert.match(id, /^[A-Za-z0-9_-]{16}$/);
    await fails(() => resolveShareDownloadUrl(id), 410, undefined, 'expired');
  }, 30000);

  it('requires the deletion key, then resolves as 410 deleted (9.3)', async () => {
    const result = await upload();
    await fails(() => deleteShare(result.id, ''), 403, 'forbidden');
    await fails(() => deleteShare(result.id, 'wrong'), 403, 'forbidden');
    await deleteShare(result.id, result.deleteKey); owned.delete(result.id);
    await fails(() => resolveShareDownloadUrl(result.id), 410, undefined, 'deleted');
  }, 180000);

  it('rejects missing/current-version terms with 400 terms-required', async () => {
    for (const invalid of [undefined, {}, { ...terms, publicLink: false }, { ...terms, version: 'old' }])
      await fails(() => create({ terms: invalid }, false), 400, 'terms-required');
  }, 30000);

  it('rejects missing email with 400 email-required', async () => {
    await fails(() => create({ email: undefined }, false), 400, 'email-required');
  }, 30000);

  it('rejects invalid ALTCHA with 400 invalid-altcha', async () => {
    await fails(() => create({ altcha: 'not-a-proof' }, false), 400, 'invalid-altcha');
  }, 30000);

  it('rejects missing acceptedAt with 400 terms-required (9.18)', async () => {
    await fails(() => create({ terms: { ...terms, acceptedAt: undefined } }, false), 400, 'terms-required');
  }, 30000);

  it('replays an identical confirm Idempotency-Key and rejects another key', async () => {
    const key = crypto.randomUUID(), result = await upload({ idempotencyKey: key });
    const body = { sha256: await sha256Hex(webGlb()), size: webGlb().byteLength };
    const replay = await shareApiRequest({ method: 'POST', path: `/uploads/${result.id}/confirm`, headers: { 'Idempotency-Key': key }, body });
    assert.deepEqual(replay, { id: result.id, url: result.url, expiresAt: result.expiresAt });
    await fails(() => shareApiRequest({ method: 'POST', path: `/uploads/${result.id}/confirm`,
      headers: { 'Idempotency-Key': crypto.randomUUID() }, body }), 409, 'conflict');
  }, 180000);

  it('rejects too-large before transfer with 413', async () => {
    await fails(() => create({ size: limits.maxFileBytes + 1 }, false), 413, 'too-large');
  }, 30000);

  it('rejects a non-WEB GLB with 422 invalid-content', async () => {
    const bytes = webGlb('foreign exporter'), sha256 = await sha256Hex(bytes);
    // Raw client calls preserve the deletion capability even on invalid content.
    const created = await create({ size: bytes.byteLength, sha256 });
    await put(created, bytes);
    await fails(() => confirm(created, crypto.randomUUID(), { size: bytes.byteLength, sha256 }), 422, 'invalid-content');
  }, 180000);

  it('rejects a mismatched confirm hash with 422 hash-mismatch', async () => {
    const created = await create(); await put(created);
    await fails(() => confirm(created, crypto.randomUUID(), { sha256: '0'.repeat(64) }), 422, 'hash-mismatch');
    await fails(() => resolveShareDownloadUrl(created.id), 404);
  }, 180000);

  it('permits both capability headers in allowed-origin CORS preflight', async () => {
    const response = await fetch(baseUrl + '/uploads', { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,idempotency-key,x-rv-delete-key',
    } });
    assert.equal(response.status, 204); assert.equal(response.headers.get('access-control-allow-origin'), origin);
    const headers = (response.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',').map(value => value.trim());
    for (const name of ['content-type', 'idempotency-key', 'x-rv-delete-key']) assert.ok(headers.includes(name));
    assert.ok((response.headers.get('access-control-allow-methods') ?? '').includes('DELETE'));
  }, 30000);

  it('does not reflect a foreign origin, for preflight or a public response', async () => {
    for (const method of ['OPTIONS', 'GET']) {
      const response = await fetch(baseUrl + '/limits', { method, headers: { Origin: 'https://foreign-origin.invalid' } });
      assert.equal(response.status, method === 'OPTIONS' ? 204 : 200);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
  }, 30000);

  it('returns the complete limits shape', async () => {
    const result = await shareApiRequest<ShareLimits>({ path: '/limits' });
    assert.ok(Number.isSafeInteger(result.maxFileBytes) && result.maxFileBytes > 0);
    assert.equal(result.expiryDays, 30); assert.equal(result.tier, 'demo');
    assert.equal(typeof result.uploadsEnabled, 'boolean'); assert.equal(typeof result.downloadsEnabled, 'boolean');
    assert.equal(typeof result.termsVersion, 'string'); assert.ok(result.termsVersion.length > 0);
  }, 30000);
});
