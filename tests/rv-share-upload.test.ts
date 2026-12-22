// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import sessionSource from '../src/core/share/rv-share-session.ts?raw';
import uploadSource from '../src/core/share/rv-share-upload.ts?raw';
import dialogSource from '../src/core/share/ShareDialog.tsx?raw';
import panelSource from '../src/core/share/MySharesPanel.tsx?raw';
import { configureShareApi, SHARE_TERMS_VERSION, SHARE_DRAFT_KEY, shareApiRequest,
  SHARE_EMAIL_KEY, saveShareDraft, loadShareDraft, type ShareTermsAcceptance } from '../src/core/share/rv-share-session';
import { uploadSharedGlb, loadMyShares, MY_SHARES_KEY, deleteShare, resolveShare,
  resolveShareDownloadUrl, sha256Hex, installShareIdResolver } from '../src/core/share/rv-share-upload';
import { solveChallenge } from '../src/core/share/rv-share-challenge';
import { resolveShareTarget } from '../src/core/share/rv-share-target';
import { ShareFetchError } from '../src/core/share/rv-share-fetch';
import { MySharesPanel } from '../src/core/share/MySharesPanel';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';

const TERMS: ShareTermsAcceptance = { version: SHARE_TERMS_VERSION,
  demoNoWarranty: true, publicLink: true, rightsAndTerms: true, acceptedAt: new Date().toISOString() };
const META = { v: 2 as const, name: 'Pick & Place Cell', author: 'Jane' };
const bytes = () => shareGlbBytes({}, 2048);
let stub: ShareBackendStub;
let restore: () => void;
function useStub(options: ConstructorParameters<typeof ShareBackendStub>[0] = {}) {
  restore?.(); stub = new ShareBackendStub({ altchaTestMode: true, ...options });
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: stub.fetch });
  return stub;
}
beforeEach(() => { clearShareConsent(); localStorage.removeItem(MY_SHARES_KEY); localStorage.removeItem(SHARE_DRAFT_KEY); localStorage.removeItem(SHARE_EMAIL_KEY); useStub(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); restore?.(); clearShareConsent(); localStorage.removeItem(MY_SHARES_KEY); localStorage.removeItem(SHARE_DRAFT_KEY); localStorage.removeItem(SHARE_EMAIL_KEY); });
const upload = () => uploadSharedGlb(bytes(), META, { email: 'sender@example.org', terms: TERMS });
async function create(extra: Record<string, unknown> = {}) {
  return shareApiRequest<{ id: string; uploadUrl: string; uploadHeaders: Record<string, string>; deleteKey: string }>({
    method: 'POST', path: '/uploads', body: { email: 'sender@example.org', filename: 'cell.glb', size: bytes().byteLength,
      sha256: await sha256Hex(bytes()), terms: TERMS, altcha: await solveChallenge(), ...extra } });
}

it('upload_Anonymous_ReturnsLinkAndDeleteKey (9.1)', async () => {
  const result = await upload();
  expect(result.url).toMatch(/\?glb=s:/);
  expect(loadMyShares()).toEqual([{ id: result.id, url: result.url, deleteKey: result.deleteKey,
    name: META.name, expiresAt: result.expiresAt }]);
  expect(stub.requests.some(req => req.headers.authorization)).toBe(false);
  expect(stub.deleteKeyHashOf(result.id)).toBe(await sha256Hex(new TextEncoder().encode(result.deleteKey).buffer));
  expect(stub.deleteKeyHashOf(result.id)).not.toBe(result.deleteKey);
  expect(stub.termsOf(result.id)?.version).toBe(TERMS.version);
  expect(stub.termsOf(result.id)?.acceptedAt).toBe(TERMS.acceptedAt);
  expect(Number.isFinite(Date.parse(stub.termsOf(result.id)!.termsAt))).toBe(true);
  const binary = stub.binaryRequests();
  expect(binary).toHaveLength(1);
  expect(binary[0]!.url).toContain('/incoming/');
  expect(JSON.stringify(binary[0]!.headers)).not.toContain(result.deleteKey);
  const payload = JSON.parse(stub.requests.find(req => req.url.endsWith('/uploads'))!.body!);
  expect(payload.terms).toEqual(TERMS); expect(payload.altcha).toBeTruthy();
  expect(payload.expiry).toBeUndefined(); expect(payload.allowDownload).toBe(false);
});

it.each([resolveShare, resolveShareDownloadUrl])('resolver reports unknown and unpublished shares as not-found (%s)', async resolve => {
  const unpublished = await create();
  for (const id of ['unknown-share', unpublished.id]) {
    await expect(resolve(id)).rejects.toMatchObject({
      kind: 'not-found', status: 404,
      message: 'This share does not exist (or was never published).',
    });
  }
});

it('upload_ExpiryIsFixed30Days_Then410Expired (9.2)', async () => {
  let now = Date.now(); useStub({ now: () => now });
  const result = await upload();
  expect(Date.parse(result.expiresAt) - now).toBe(30 * 86_400_000);
  expect(await resolveShare(result.id)).toMatchObject({ id: result.id, tier: 'demo',
    shareExpiresAt: result.expiresAt, allowDownload: false });
  now += 31 * 86_400_000;
  await expect(resolveShareDownloadUrl(result.id)).rejects.toMatchObject({ kind: 'gone', status: 410, reason: 'expired', message: 'This shared link has expired.' });
});

it('upload_IgnoresLegacyExpiry', async () => {
  const start = Date.now(); const created = await create({ expiry: 'never' });
  await stub.fetch(created.uploadUrl, { method: 'PUT', headers: created.uploadHeaders, body: bytes() });
  const confirmed = await shareApiRequest<{ expiresAt: string }>({ method: 'POST', path: `/uploads/${created.id}/confirm`,
    headers: { 'Idempotency-Key': 'expiry' }, body: { sha256: await sha256Hex(bytes()), size: bytes().byteLength } });
  expect(Date.parse(confirmed.expiresAt) - start).toBeGreaterThanOrEqual(30 * 86_400_000);
  expect(Date.parse(confirmed.expiresAt) - start).toBeLessThan(30 * 86_400_000 + 10_000);
});

it('delete_RequiresDeletionKey_Then410Deleted (9.3)', async () => {
  const result = await upload();
  await expect(deleteShare(result.id, '')).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  await expect(deleteShare(result.id, 'wrong')).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  const another = await upload();
  await expect(deleteShare(result.id, another.deleteKey)).rejects.toMatchObject({ code: 'forbidden' });
  expect(loadMyShares()).toHaveLength(2);
  await deleteShare(result.id, result.deleteKey);
  expect(loadMyShares().map(entry => entry.id)).toEqual([another.id]);
  expect(stub.requests.at(-1)?.headers['x-rv-delete-key']).toBe(result.deleteKey);
  await expect(resolveShareDownloadUrl(result.id)).rejects.toMatchObject({ kind: 'gone', status: 410, reason: 'deleted', message: 'This shared link was deleted by its owner.' });
});

it.each([undefined, {}, { ...TERMS, demoNoWarranty: false }, { ...TERMS, publicLink: false },
  { ...TERMS, rightsAndTerms: false }, { ...TERMS, version: '' }, { ...TERMS, version: 'old' },
  { ...TERMS, acceptedAt: undefined }, { ...TERMS, acceptedAt: 'not-a-date' },
  { ...TERMS, acceptedAt: '11/08/2026' }, { ...TERMS, acceptedAt: '2026-99-99T12:00:00Z' },
  { ...TERMS, acceptedAt: new Date(Date.now() + 60_000).toISOString() },
  { ...TERMS, acceptedAt: new Date(Date.now() - 401 * 86_400_000).toISOString() },
  { version: TERMS.version, demoNoWarranty: true, publicLink: true },
])('server rejects incomplete terms with 400 (%j)', async terms => {
  await expect(create({ terms })).rejects.toMatchObject({ code: 'terms-required', status: 400 });
  expect(stub.confirmedCount()).toBe(0);
});
it('client rejects missing consent before any request', async () => {
  await expect(uploadSharedGlb(bytes(), META, { email: 'sender@example.org', terms: { ...TERMS, publicLink: false } })).rejects.toMatchObject({ code: 'terms-required' });
  expect(stub.requests).toHaveLength(0);
});
it.each([undefined, '', 'invalid', '11/08/2026', new Date(Date.now() + 6 * 60_000).toISOString()])
  ('client rejects invalid acceptedAt before any request (%s)', async acceptedAt => {
    await expect(uploadSharedGlb(bytes(), META, { email: 'sender@example.org', terms: { ...TERMS, acceptedAt } as ShareTermsAcceptance }))
      .rejects.toMatchObject({ code: 'terms-required' });
    expect(stub.requests).toHaveLength(0);
  });
it('stores client acceptance time separately from server time', async () => {
  const acceptedAt = new Date(Date.now() - 86_400_000).toISOString();
  const result = await uploadSharedGlb(bytes(), META, { email: 'sender@example.org', terms: { ...TERMS, acceptedAt } });
  expect(stub.termsOf(result.id)).toMatchObject({ version: TERMS.version, acceptedAt });
  expect(Date.parse(stub.termsOf(result.id)!.termsAt)).toBeGreaterThan(Date.parse(acceptedAt));
});

it.each([undefined, '', 'bad-payload', btoa('{}')])('ALTCHA is mandatory even in test mode (%s)', async altcha => {
  await expect(create({ altcha })).rejects.toMatchObject({ code: 'invalid-altcha', status: 400 });
});
it('rejects forged, expired and reused ALTCHA', async () => {
  let now = Date.now(); useStub({ now: () => now });
  const altcha = await solveChallenge(); const forged = JSON.parse(atob(altcha)); forged.number++;
  await expect(create({ altcha: btoa(JSON.stringify(forged)) })).rejects.toMatchObject({ code: 'invalid-altcha' });
  await create({ altcha });
  await expect(create({ altcha })).rejects.toMatchObject({ code: 'invalid-altcha' });
  const expired = await solveChallenge(); now += 301_000;
  await expect(create({ altcha: expired })).rejects.toMatchObject({ code: 'invalid-altcha' });
});
it('one proof cannot reserve twice concurrently', async () => {
  const altcha = await solveChallenge();
  const results = await Promise.allSettled([create({ altcha }), create({ altcha })]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
});
it('enforces per-file size before transfer', async () => {
  useStub({ maxFileBytes: 1024 });
  await expect(upload()).rejects.toMatchObject({ code: 'too-large', status: 413 });
  expect(stub.binaryRequests()).toHaveLength(0);
});
it('reserves daily bytes and count before returning URLs under concurrency', async () => {
  useStub({ dailyBytes: 3 * bytes().byteLength, dailyUploads: 2 });
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => create()));
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(2);
  for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'rate-limited', status: 429 });
});

it('confirm before PUT is rejected and unconfirmed bytes do not resolve', async () => {
  const created = await create();
  await expect(shareApiRequest({ method: 'POST', path: `/uploads/${created.id}/confirm`,
    headers: { 'Idempotency-Key': 'early' }, body: { sha256: await sha256Hex(bytes()), size: bytes().byteLength } })).rejects.toMatchObject({ code: 'not-uploaded' });
  await expect(resolveShareDownloadUrl(created.id)).rejects.toBeInstanceOf(ShareFetchError);
});
it('rejects tampered bytes and cleans up without exposing a local link', async () => {
  configureShareApi({ fetchImpl: (input, init) => stub.fetch(input, init?.method === 'PUT'
    ? { ...init, body: shareGlbBytes({ nodes: [{ name: 'Tampered' }] }, 2048) } : init) });
  await expect(upload()).rejects.toMatchObject({ code: 'hash-mismatch' });
  expect(loadMyShares()).toHaveLength(0); expect(stub.confirmedCount()).toBe(0);
  expect(stub.stateOf(stub.lastCreatedId()!)).toBe('deleted');
});
it('signed PUT binds headers, length and signature', async () => {
  const created = await create();
  expect((await stub.fetch(created.uploadUrl, { method: 'PUT', body: bytes() })).status).toBe(403);
  expect((await stub.fetch(created.uploadUrl.replace(/sig=.*/, 'sig=wrong'), { method: 'PUT', headers: created.uploadHeaders, body: bytes() })).status).toBe(403);
  expect((await stub.fetch(created.uploadUrl, { method: 'PUT', headers: created.uploadHeaders, body: new ArrayBuffer(2049) })).ok).toBe(false);
});
it('confirm is idempotent and PUT replay never changes published bytes', async () => {
  const result = await uploadSharedGlb(bytes(), META, { email: 'sender@example.org', terms: TERMS, idempotencyKey: 'fixed' });
  const body = { sha256: await sha256Hex(bytes()), size: bytes().byteLength };
  const repeat = await shareApiRequest({ method: 'POST', path: `/uploads/${result.id}/confirm`, headers: { 'Idempotency-Key': 'fixed' }, body });
  expect(repeat).toEqual({ id: result.id, url: result.url, expiresAt: result.expiresAt });
  await expect(shareApiRequest({ method: 'POST', path: `/uploads/${result.id}/confirm`, headers: { 'Idempotency-Key': 'other' }, body })).rejects.toMatchObject({ code: 'conflict' });
  await expect(shareApiRequest({ method: 'POST', path: `/uploads/${result.id}/confirm`, headers: { 'Idempotency-Key': 'fixed' }, body: { ...body, size: 1 } })).rejects.toMatchObject({ code: 'hash-mismatch' });
  const put = stub.requests.find(req => req.method === 'PUT')!;
  expect((await stub.fetch(put.url, { method: 'PUT', headers: put.headers, body: bytes() })).status).toBe(200);
  expect(stub.stateOf(result.id)).toBe('confirmed');
  const url = await resolveShareDownloadUrl(result.id);
  expect(await (await stub.fetch(url)).arrayBuffer()).toEqual(bytes());
  expect(stub.confirmedCount()).toBe(1);
});
it('failed confirm and failed cleanup keep the deletion key locally, the orphan sweep still removes it', async () => {
  configureShareApi({ fetchImpl: (input, init) => {
    if (String(input).includes('/confirm') || init?.method === 'DELETE') throw new TypeError('offline');
    return stub.fetch(input, init);
  } });
  await expect(upload()).rejects.toMatchObject({ code: 'network' });
  const id = stub.lastCreatedId()!;
  expect(loadMyShares()).toMatchObject([{ id, deleteKey: expect.any(String), name: expect.stringContaining('upload not confirmed') }]);
  expect(stub.stateOf(id)).toBe('uploaded');
  expect(stub.runOrphanCleanup(Date.now() + 3600_001)).toContain(id);
  expect(stub.stateOf(id)).toBe('absent');
});

it('download option and metadata survive resolve; issued URLs honor shutdown and deletion', async () => {
  const result = await uploadSharedGlb(bytes(), META, { email: 'sender@example.org', terms: TERMS });
  const resolved = await resolveShare(result.id);
  expect(resolved).toMatchObject({ allowDownload: false, tier: 'demo', meta: { name: META.name } });
  expect((await stub.fetch(resolved.url)).status).toBe(200);
  stub.downloadsEnabled = false;
  expect((await stub.fetch(resolved.url)).status).toBe(503);
  stub.downloadsEnabled = true;
  await deleteShare(result.id, result.deleteKey);
  expect((await stub.fetch(resolved.url)).status).toBe(404);
});
it('signed download tokens expire after ten minutes', async () => {
  let now = Date.now(); useStub({ now: () => now });
  const result = await upload(); const resolved = await resolveShare(result.id);
  now += 600_001; expect((await stub.fetch(resolved.url)).status).toBe(403);
});

it('supports shutdown switches, reports and blocked tombstones', async () => {
  const result = await upload(); stub.uploadsEnabled = false;
  await expect(upload()).rejects.toMatchObject({ code: 'uploads-disabled', status: 503 });
  await shareApiRequest({ method: 'POST', path: `/shares/${result.id}/report`, body: { reason: 'copyright', message: 'Please review' } });
  expect(stub.reports).toEqual([{ id: result.id, reason: 'copyright', message: 'Please review' }]);
  stub.downloadsEnabled = false;
  await expect(resolveShareDownloadUrl(result.id)).rejects.toMatchObject({ status: 503 });
  stub.downloadsEnabled = true; stub.blockShare(result.id);
  await expect(resolveShareDownloadUrl(result.id)).rejects.toMatchObject({ kind: 'gone', reason: 'blocked', status: 410, message: 'This shared link has been blocked.' });
});
it('rate limits reports', async () => {
  useStub({ reportLimit: 1 }); const result = await upload();
  const report = () => shareApiRequest({ method: 'POST', path: `/shares/${result.id}/report`, body: { reason: 'abuse' } });
  await report(); await expect(report()).rejects.toMatchObject({ code: 'rate-limited', status: 429 });
});
it('installs the v2 resolver behind the existing opaque-link seam', async () => {
  const result = await upload(); const uninstall = installShareIdResolver();
  try { expect(await resolveShareTarget(`s:${result.id}`)).toContain(`/pub/${result.id}/model.glb`); }
  finally { uninstall(); }
});
it('removed v1 routes return 404', async () => {
  for (const [method, path] of [['POST', '/auth/request'], ['POST', '/auth/exchange'], ['GET', '/auth/session'],
    ['POST', '/auth/logout'], ['GET', '/shares'], ['GET', '/shares/id/download-url'], ['DELETE', '/uploads/id']]) {
    expect((await stub.fetch(stub.apiBase + path, { method })).status).toBe(404);
  }
});

it('local inventory never fetches another browser inventory', async () => {
  const result = await upload(); localStorage.removeItem(MY_SHARES_KEY);
  const before = stub.requests.length; expect(loadMyShares()).toEqual([]);
  render(createElement(MySharesPanel, {}));
  expect(screen.getByTestId('my-shares-empty')).toBeTruthy(); expect(stub.requests.length).toBe(before);
  expect(await resolveShareDownloadUrl(result.id)).toBeTruthy();
});
it('MySharesPanel deletes using its locally stored key', async () => {
  const result = await upload(); render(createElement(MySharesPanel, {}));
  fireEvent.click(screen.getByTestId(`my-share-delete-${result.id}`));
  await waitFor(() => expect(screen.queryByTestId(`my-share-${result.id}`)).toBeNull());
  expect(loadMyShares()).toEqual([]);
});
it('corrupt and disabled storage do not break rendering or upload', async () => {
  localStorage.setItem(MY_SHARES_KEY, 'not json'); expect(loadMyShares()).toEqual([]);
  localStorage.setItem(MY_SHARES_KEY, '[null, {}, {"id":5}]'); expect(loadMyShares()).toEqual([]);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('disabled'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
  render(createElement(MySharesPanel, {})); expect(screen.getByTestId('my-shares-empty')).toBeTruthy();
  expect((await upload()).deleteKey).toBeTruthy();
});
it('drafts ignore legacy consent while retaining form fields', () => {
  const legacyDraft = { name: 'Cell', target: 'upload' as const, allowDownload: false, terms: TERMS };
  saveShareDraft(legacyDraft);
  expect(JSON.parse(localStorage.getItem(SHARE_DRAFT_KEY)!)).not.toHaveProperty('terms');
  localStorage.setItem(SHARE_DRAFT_KEY, JSON.stringify({ ...legacyDraft, savedAt: new Date().toISOString() }));
  expect(loadShareDraft()?.name).toBe('Cell'); expect(loadShareDraft()).not.toHaveProperty('terms');
});
it('dialog requires consent and uploads without login (9.5)', async () => {
  render(createElement(ShareDialog, { open: true, onClose: () => {}, getBytes: () => shareGlbBytes() }));
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  const submit = screen.getByTestId('share-submit') as HTMLButtonElement;
  expect(submit.textContent).toBe('Create link'); expect(submit.disabled).toBe(true);
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
  fireEvent.click(screen.getByTestId('share-terms')); expect(submit.disabled).toBe(false);
  fireEvent.click(screen.getByTestId('share-terms-revoke')); expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByTestId('share-terms'));
  expect(screen.getByTestId('share-email')).toBeTruthy(); expect(screen.queryByTestId('share-mode-viewer')).toBeNull();
  expect(screen.queryByTestId('share-expiry-30d')).toBeNull();
  expect(screen.queryByTestId('share-allow-download')).toBeNull();
  expect(screen.getByRole('link', { name: 'realvirtual Share terms' }).getAttribute('href')).toBe('https://realvirtual.io/en/terms/#part-e');
  fireEvent.click(submit); await screen.findByTestId('share-done', undefined, { timeout: 30_000 }); expect(loadMyShares()).toHaveLength(1);
});
it('upload_NoCredentialsInClient', () => {
  const sources = [sessionSource, uploadSource, dialogSource, panelSource].join('\n');
  for (const pattern of [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAKIA[0-9A-Z]{16}\b/,
    /"type"\s*:\s*"service_account"/, /\bclient_secret\b/i,
    /\b(?:apiKey|accessKey|secretKey)\s*[:=]\s*['"][A-Za-z0-9_\-]{12,}['"]/i]) expect(sources).not.toMatch(pattern);
  expect(sessionSource).not.toMatch(/Bearer|Authorization|MagicLinkSession|requestMagicLink/);
  const put = uploadSource.slice(uploadSource.indexOf('async function putBytes'), uploadSource.indexOf('async function abandonUpload'));
  expect(put).not.toMatch(/deleteKey|Authorization|Bearer/);
});

it('contains only the simple share form and the short notice', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  render(createElement(ShareDialog, { open: true, onClose: () => {}, getBytes: () => shareGlbBytes() }));
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toBe('Maximum file size: 250.0 MB.')); // plan-2327 F9: envelope budget min(700, 250) MiB
  for (const id of ['share-author', 'share-target-upload', 'share-target-own', 'share-own-url',
    'share-allow-download', 'share-nda-warning', 'share-upload-notice']) expect(screen.queryByTestId(id)).toBeNull();
  expect(screen.queryByLabelText(/Licence/)).toBeNull();
  expect(screen.queryByText(/For commercial use/)).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.getByTestId('share-notice').textContent).toBe('Anyone with the link can view this model for 30 days. It is stored on realvirtual servers in the EU. Do not share anything confidential.');
  const email = screen.getByTestId('share-email') as HTMLInputElement;
  expect(email.type).toBe('email'); expect(email.required).toBe(true);
  expect(screen.getByText('Only used to contact you about this share. Never shown in the link.')).toBeTruthy();
});

it('requires a valid email as well as terms, sends it privately and prefills the next open', async () => {
  let stamped: unknown;
  const getBytes = vi.fn(meta => { stamped = meta; return shareGlbBytes(); });
  const first = render(createElement(ShareDialog, { open: true, onClose: () => {}, getBytes }));
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  const submit = () => screen.getByTestId('share-submit') as HTMLButtonElement;
  fireEvent.click(screen.getByTestId('share-terms'));
  expect(submit().disabled).toBe(true);
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'invalid@address' } });
  expect(screen.getByTestId('share-email').getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByText('Enter a valid e-mail address.')).toBeTruthy();
  fireEvent.click(submit());
  expect(stub.requests.some(req => req.method === 'POST' && req.url.endsWith('/uploads'))).toBe(false);
  expect(getBytes).not.toHaveBeenCalled();
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: ' sender@example.org ' } });
  expect(submit().disabled).toBe(false);
  fireEvent.click(screen.getByTestId('share-terms-revoke'));
  expect(submit().disabled).toBe(true);
  fireEvent.click(screen.getByTestId('share-terms')); fireEvent.click(submit());
  await screen.findByTestId('share-done', undefined, { timeout: 30_000 });
  const body = JSON.parse(stub.requests.find(req => req.url.endsWith('/uploads'))!.body!);
  expect(body.email).toBe('sender@example.org');
  expect(stamped).toMatchObject({ allowDownload: false });
  expect(stamped).not.toHaveProperty('author'); expect(stamped).not.toHaveProperty('license');
  expect(stamped).not.toHaveProperty('email'); expect(body.meta).not.toHaveProperty('email');
  expect(localStorage.getItem(MY_SHARES_KEY)).not.toContain('sender@example.org');
  expect((screen.getByTestId('share-link') as HTMLInputElement).value).not.toContain('sender');
  expect(localStorage.getItem(SHARE_EMAIL_KEY)).toBe('sender@example.org');
  first.unmount(); render(createElement(ShareDialog, { open: true, onClose: () => {}, getBytes }));
  expect((screen.getByTestId('share-email') as HTMLInputElement).value).toBe('sender@example.org');
});
