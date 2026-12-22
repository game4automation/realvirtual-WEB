// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureShareApi, isValidShareEmail, SHARE_TERMS_VERSION, shareApiRequest,
  saveShareDraft, loadShareDraft, SHARE_DRAFT_KEY, saveShareEmail, loadShareEmail, SHARE_EMAIL_KEY,
  fetchShareLimits, shareApiErrorFrom } from '../src/core/share/rv-share-session';
import { uploadSharedGlb, sha256Hex, resolveShare, deleteShare, MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { solveChallenge } from '../src/core/share/rv-share-challenge';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { stampGeneratorGlb } from '../src/core/share/rv-share-generator';
import { defaultSceneExtras, parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';

const TERMS = { version: SHARE_TERMS_VERSION, demoNoWarranty: true, publicLink: true,
  rightsAndTerms: true, acceptedAt: new Date().toISOString() };
const META = { v: 2 as const, name: 'Cell', allowDownload: true };
const bytes = () => shareGlbBytes({}, 2048);
let stub: ShareBackendStub;
let restore: (() => void) | undefined;
function useStub(options: ConstructorParameters<typeof ShareBackendStub>[0] = {}) {
  restore?.(); stub = new ShareBackendStub({ altchaTestMode: true, ...options });
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: stub.fetch });
}
beforeEach(() => {
  const memory = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
    removeItem: (key: string) => { memory.delete(key); } });
  useStub();
});
afterEach(() => { restore?.(); restore = undefined; vi.unstubAllGlobals(); });
async function create(extra: Record<string, unknown> = {}) {
  return shareApiRequest<{ id: string; uploadUrl: string; uploadHeaders: Record<string, string>; deleteKey: string }>({
    method: 'POST', path: '/uploads', body: { email: 'sender@example.org', filename: 'cell.glb', size: bytes().byteLength,
      sha256: await sha256Hex(bytes()), terms: TERMS, altcha: await solveChallenge(), ...extra } });
}

it('sends trimmed contact email privately, always disables downloads and uses the 700 MiB server default (plan-2810 P3)', async () => {
  expect((await fetchShareLimits())?.maxFileBytes).toBe(700 * 1024 * 1024);
  const result = await uploadSharedGlb(bytes(), META, { email: ' sender@example.org ', terms: TERMS });
  const body = JSON.parse(stub.requests.find(req => req.url.endsWith('/uploads'))!.body!);
  expect(body.email).toBe('sender@example.org');
  expect(body.allowDownload).toBe(false); expect(body.meta.allowDownload).toBe(false);
  expect(body.meta).not.toHaveProperty('email');
  expect(JSON.stringify(result)).not.toContain('sender@example.org');
  expect(localStorage.getItem(MY_SHARES_KEY)).not.toContain('sender@example.org');
  expect(stub.emailOf(result.id)).toBe('sender@example.org');
  expect(JSON.stringify(await resolveShare(result.id))).not.toContain('sender@example.org');
});

it('recognizes the server email-required code and supplies its default sentence', async () => {
  expect(await shareApiErrorFrom(Response.json({ error: { code: 'email-required' } }, { status: 400 })))
    .toMatchObject({ code: 'email-required', message: 'Enter a valid e-mail address.' });
});

it('prefills only a saved valid email and tolerates unavailable storage', () => {
  expect(loadShareEmail()).toBe('');
  saveShareEmail('bad'); expect(loadShareEmail()).toBe('');
  saveShareEmail(' sender@example.org ');
  expect(localStorage.getItem(SHARE_EMAIL_KEY)).toBe('sender@example.org');
  expect(loadShareEmail()).toBe('sender@example.org');
  vi.stubGlobal('localStorage', { getItem() { throw Error('blocked'); }, setItem() { throw Error('full'); } });
  expect(loadShareEmail()).toBe('');
  expect(() => saveShareEmail('sender@example.org')).not.toThrow();
});

it('saves only name and time and reads old drafts without restoring their removed fields', () => {
  const old = { name: 'Cell', target: 'own-url', ownUrl: 'https://example.org/cell.glb', author: 'Jane',
    license: 'MIT', allowDownload: true, savedAt: new Date().toISOString() };
  localStorage.setItem(SHARE_DRAFT_KEY, JSON.stringify(old));
  expect(loadShareDraft()).toEqual({ name: 'Cell', savedAt: old.savedAt });
  saveShareDraft(old);
  expect(Object.keys(JSON.parse(localStorage.getItem(SHARE_DRAFT_KEY)!)).sort()).toEqual(['name', 'savedAt']);
});

it('stamps only the public dialog metadata and forces downloads off inside the GLB', () => {
  const glb = stampGeneratorGlb(shareGlbBytes(), { v: 2, name: 'Cell', level: 'assembly',
    author: 'Old author', license: 'MIT', allowDownload: true });
  expect(defaultSceneExtras(parseGlbChunks(glb).json)?.rv_share)
    .toEqual({ v: 2, name: 'Cell', level: 'assembly', allowDownload: false });
});

it.each(['', 'missing', '@example.org', 'a@domain', 'a@@example.org', 'a@.org', 'a@org.',
  'a@x..org', 'a b@x.org', 'a\u0000@x.org', 'a@x\u007f.org', 'a'.repeat(249) + '@x.org'])
('rejects invalid email before any network call: %s', async email => {
  expect(isValidShareEmail(email)).toBe(false);
  await expect(uploadSharedGlb(bytes(), META, { email, terms: TERMS }))
    .rejects.toMatchObject({ code: 'email-required', message: 'Enter a valid e-mail address.' });
  expect(stub.requests).toHaveLength(0);
});

it('validates the email boundary and trims only the outside', () => {
  expect(isValidShareEmail(' sender@example.org ')).toBe(true);
  expect(isValidShareEmail('a'.repeat(248) + '@x.org')).toBe(true);
  expect(isValidShareEmail('a@b.c')).toBe(true);
});

it('requires email without reserving quota or consuming the challenge', async () => {
  useStub({ dailyUploads: 1 });
  const altcha = await solveChallenge();
  const count = stub.requests.length;
  for (const email of [undefined, '', 'bad@address', 'a@x..org']) {
    await expect(create({ email, altcha })).rejects.toMatchObject({ code: 'email-required', status: 400 });
    expect(stub.lastCreatedId()).toBeUndefined();
  }
  const created = await create({ email: ' sender@example.org ', altcha, allowDownload: true });
  expect(stub.emailOf(created.id)).toBe('sender@example.org');
  expect(created).not.toHaveProperty('email');
  // One proof is reusable after the invalid reservations, but only once after success.
  expect(stub.requests.length).toBeGreaterThan(count);
  await expect(create({ altcha })).rejects.toMatchObject({ code: 'invalid-altcha' });
  await stub.fetch(created.uploadUrl, { method: 'PUT', headers: created.uploadHeaders, body: bytes() });
  await shareApiRequest({ method: 'POST', path: `/uploads/${created.id}/confirm`,
    headers: { 'Idempotency-Key': 'email' }, body: { sha256: await sha256Hex(bytes()), size: bytes().byteLength } });
  const resolved = await resolveShare(created.id);
  expect(resolved.allowDownload).toBe(false);
  expect(JSON.stringify(resolved)).not.toContain('sender@example.org');
  await deleteShare(created.id, created.deleteKey);
  expect(stub.emailOf(created.id)).toBeUndefined();
});

