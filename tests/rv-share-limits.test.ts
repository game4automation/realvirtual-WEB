// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { it, expect, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import { shareSizeBudget, fitsShareSizeBudget, envelopeSizeFor } from '../src/core/share/rv-share-encrypt';
import { fetchSharedGlb } from '../src/core/share/rv-share-fetch';
import * as mobile from '../src/hooks/use-mobile-layout';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { configureShareApi, SHARE_EMAIL_KEY, fetchShareLimits, clearShareDraft, SHARE_TERMS_VERSION } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';
vi.mock('../src/hooks/use-mobile-layout', async importOriginal => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  isMobileDevice: vi.fn(() => false),
}));

let restore: (() => void) | undefined;
afterEach(() => { vi.mocked(mobile.isMobileDevice).mockReset(); vi.unstubAllGlobals(); vi.restoreAllMocks(); cleanup(); clearShareDraft(); clearShareConsent(); localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY); restore?.(); });
function setup(options: ConstructorParameters<typeof ShareBackendStub>[0] = {}) {
  const stub = new ShareBackendStub({ altchaTestMode: true, ...options });
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: stub.fetch }); return stub;
}
function dialog(open = true) { return createElement(ShareDialog, { open, onClose: () => {}, getBytes: () => shareGlbBytes() }); }
function acceptTerms() { fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } }); fireEvent.click(screen.getByTestId('share-terms')); }
const submit = () => screen.getByTestId('share-submit') as HTMLButtonElement;
it('reports anonymous limits, fixed lifetime and demo tier', async () => {
  const stub = setup({ maxFileBytes: 2048 });
  expect(await fetchShareLimits()).toEqual({ maxFileBytes: 2048, expiryDays: 30,
    uploadsEnabled: true, downloadsEnabled: true, mailEnabled: false, tier: 'demo', termsVersion: SHARE_TERMS_VERSION });
  render(dialog());
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size: 2 KB'));
  expect(screen.getByTestId('share-notice').textContent).toContain('30 days');
  expect(stub.requests.some(req => req.authorized)).toBe(false);
});
it('keeps uploads disabled while limits are loading', async () => {
  const stub = setup(); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  restore?.(); restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: async (input, init) => {
    if (String(input).endsWith('/limits')) await gate; return stub.fetch(input, init);
  } });
  render(dialog()); acceptTerms(); expect(submit().disabled).toBe(true);
  fireEvent.click(submit()); expect(stub.requests).toEqual([]);
  await act(async () => { release(); });
  await waitFor(() => expect(submit().disabled).toBe(false));
});
it.each(['404', 'network'])('fails closed on missing limits (%s)', async failure => {
  const stub = setup({ limitsEnabled: false });
  if (failure === 'network') { restore?.(); restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: async () => { throw new Error('offline'); } }); }
  expect(await fetchShareLimits()).toBeNull(); render(dialog());
  await screen.findByText('Upload limits could not be loaded. Please try again.'); acceptTerms();
  expect(submit().disabled).toBe(true); expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  expect(screen.queryByTestId('share-target-own')).toBeNull();
});
it('reflects uploads-disabled from limits', async () => {
  setup({ uploadsEnabled: false }); render(dialog());
  await screen.findByText('Uploads are temporarily disabled.'); acceptTerms(); expect(submit().disabled).toBe(true);
});
it('does not accept a server terms version the page cannot show', async () => {
  const stub = setup({ termsVersion: 'future-terms' }); render(dialog());
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  await screen.findByTestId('share-terms-outdated');
  expect(screen.queryByTestId('share-terms')).toBeNull(); expect(submit().disabled).toBe(true);
  fireEvent.click(submit());
  expect(stub.requests.some(req => req.method === 'POST' && req.url.endsWith('/uploads'))).toBe(false);
});
it('refreshes limits after upload, local deletion and reopening', async () => {
  const stub = setup(); const ui = render(dialog());
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:')); acceptTerms();
  fireEvent.click(submit()); await screen.findByTestId('share-done', undefined, { timeout: 30_000 });
  await waitFor(() => expect(stub.requests.filter(req => req.url.endsWith('/limits'))).toHaveLength(2));
  fireEvent.click(screen.getByTestId('share-open-myshares'));
  fireEvent.click(screen.getByTestId(`my-share-delete-${stub.lastCreatedId()}`));
  await waitFor(() => expect(stub.requests.filter(req => req.url.endsWith('/limits'))).toHaveLength(3));
  ui.rerender(dialog(false)); ui.rerender(dialog());
  await waitFor(() => expect(stub.requests.filter(req => req.url.endsWith('/limits'))).toHaveLength(4));
});
it('ignores an earlier response after close and reopen', async () => {
  const stub = setup(); let finish!: (response: Response) => void; let calls = 0;
  restore?.(); restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: (input, init) => {
    if (String(input).endsWith('/limits') && calls++ === 0) return new Promise(resolve => { finish = resolve; });
    return stub.fetch(input, init);
  } });
  const ui = render(dialog()); ui.rerender(dialog(false)); ui.rerender(dialog());
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  await act(async () => { finish(Response.json({ maxFileBytes: 1, expiryDays: 90, uploadsEnabled: false,
    downloadsEnabled: false, tier: 'demo', termsVersion: 'old' })); });
  expect(screen.getByTestId('share-notice').textContent).toContain('30 days');
  expect(screen.queryByText('Uploads are temporarily disabled.')).toBeNull();
});

const MiB = 1024 * 1024;
it.each([false, true])('caps the transport at the released size (large = %s)', async large => {
  vi.stubGlobal('__RV_RELEASED_GATES__', large ? ['share.largeEnvelope'] : []);
  const cap = (large ? 700 : 250) * MiB;
  expect(shareSizeBudget(800 * MiB)).toBe(cap);
  expect(shareSizeBudget(120)).toBe(120);
  const maxPlain = cap - (envelopeSizeFor(cap) - cap);
  expect(fitsShareSizeBudget(maxPlain, cap)).toBe(true);
  expect(fitsShareSizeBudget(maxPlain + 1, cap)).toBe(false);
  setup();
  render(createElement(ShareDialog, { open: true, onClose: () => {}, sizeBytes: 300 * MiB, getBytes: () => shareGlbBytes() }));
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain(String(cap / MiB)));
  expect(Boolean(screen.queryByTestId('share-too-large'))).toBe(!large);
  if (large) expect(document.body.textContent).toContain('of 700 MB');
  await expect(fetchSharedGlb('https://example.org/model.glb', {
    fetchImpl: async () => new Response('', { headers: { 'Content-Length': String(cap + 1) } }),
  })).rejects.toMatchObject({ kind: 'too-large' });
});

it.each(['Open anyway', 'Cancel'])('waits at 250 MiB on mobile before reading (%s)', async action => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.largeEnvelope']);
  vi.mocked(mobile.isMobileDevice).mockReturnValue(true);
  const read = vi.fn((c: ReadableStreamDefaultController<Uint8Array>) => c.close());
  const body = new ReadableStream<Uint8Array>({ pull: read }, { highWaterMark: 0 });
  const done = fetchSharedGlb('https://example.org/m.glb', {
    fetchImpl: async () => new Response(body, { headers: { 'Content-Length': String(250 * MiB) } }),
  }).catch((e: unknown) => e);
  // The notice is lazy: give its first import the same time as the other dialog tests.
  const button = await screen.findByRole('button', { name: action }, { timeout: 30_000 });
  expect(screen.getByRole('alert').textContent).toContain('This model is 250 MB. It may not open on a phone.');
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await done).toMatchObject({ kind: action === 'Cancel' ? 'aborted' : 'network' });
  expect(read).toHaveBeenCalledTimes(action === 'Cancel' ? 0 : 1);
});

it('uses the bounded full reader for unknown mobile sizes and skips the warning below the threshold', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.largeEnvelope']);
  vi.mocked(mobile.isMobileDevice).mockReturnValue(true);
  const get = (headers: Record<string, string>, byteBudget = 4) => fetchSharedGlb('https://example.org/m.glb', {
    byteBudget,
    fetchImpl: async () => new Response('glTF', { headers }),
  });
  await expect(get({})).resolves.toMatchObject({ bytes: { byteLength: 4 } });
  await expect(get({}, 3)).rejects.toMatchObject({ kind: 'too-large' });
  await expect(get({ 'Content-Length': '4' })).resolves.toMatchObject({ bytes: { byteLength: 4 } });
  expect(screen.queryByText('Open anyway')).toBeNull();
});
