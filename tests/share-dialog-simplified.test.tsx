// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2250 (Thomas' acceptance 2026-11-09): the share dialog asks only for a name and a
// required e-mail; author, licence, own URL, download switch and commercial line are gone.
import { it, expect, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { configureShareApi, SHARE_EMAIL_KEY, clearShareDraft } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';

let restore: (() => void) | undefined;
afterEach(() => {
  vi.unstubAllGlobals(); cleanup(); clearShareDraft(); clearShareConsent();
  localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY); restore?.();
});
function setup() {
  const stub = new ShareBackendStub({ altchaTestMode: true });
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: stub.fetch });
  return stub;
}
const dialog = () => createElement(ShareDialog, { open: true, onClose: () => {}, getBytes: () => shareGlbBytes() });
const submit = () => screen.getByTestId('share-submit') as HTMLButtonElement;
const uploads = (stub: ShareBackendStub) => stub.requests.filter(r => r.method === 'POST' && r.url.endsWith('/uploads'));
async function loaded() {
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
}

it('shows only name, e-mail, one notice and the terms, with the large envelope budget', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.largeEnvelope']);
  setup(); render(dialog()); await loaded();
  expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size: 700.0 MB');
  expect(screen.getByTestId('share-name')).toBeTruthy();
  expect(screen.getByTestId('share-email')).toBeTruthy();
  expect(screen.getByTestId('share-terms')).toBeTruthy();
  const notice = screen.getByTestId('share-notice').textContent ?? '';
  expect(notice).toContain('30 days'); expect(notice).toContain('EU'); expect(notice).toContain('confidential');
  for (const id of ['share-author', 'share-target-upload', 'share-target-own', 'share-own-url', 'share-allow-download',
    'share-nda-warning', 'share-upload-notice']) expect(screen.queryByTestId(id)).toBeNull();
  const text = screen.getByTestId('share-dialog').textContent ?? '';
  for (const gone of ['Author', 'Licence', 'Where the file lives', 'Use my own URL', 'Allow downloading', 'commercial'])
    expect(text).not.toContain(gone);
});

it('keeps Create link disabled and sends nothing without a valid e-mail', async () => {
  const stub = setup(); render(dialog()); await loaded();
  fireEvent.click(screen.getByTestId('share-terms'));
  expect(submit().disabled).toBe(true);
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'not-an-address' } });
  expect(submit().disabled).toBe(true);
  fireEvent.click(submit());
  expect(screen.getByText('Enter a valid e-mail address.')).toBeTruthy();
  expect(uploads(stub)).toEqual([]);
});

it('still requires the terms checkbox when the e-mail is valid', async () => {
  const stub = setup(); render(dialog()); await loaded();
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
  expect(submit().disabled).toBe(true);
  fireEvent.click(submit());
  expect(uploads(stub)).toEqual([]);
});

it('sends the e-mail with the upload, never in the link, and prefills it next time', async () => {
  const stub = setup(); render(dialog()); await loaded();
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: ' sender@example.org ' } });
  fireEvent.click(screen.getByTestId('share-terms'));
  await waitFor(() => expect(submit().disabled).toBe(false));
  fireEvent.click(submit());
  await screen.findByTestId('share-done', undefined, { timeout: 30_000 });
  const body = JSON.parse(uploads(stub)[0]!.body!) as { email?: string; allowDownload?: boolean; meta?: Record<string, unknown> };
  expect(body.email).toBe('sender@example.org');
  expect(body.allowDownload).toBe(false);
  expect(JSON.stringify(body.meta)).not.toContain('sender@example.org');
  const link = (screen.getByTestId('share-link') as HTMLInputElement).value;
  expect(link).not.toContain('example.org');
  expect(localStorage.getItem(MY_SHARES_KEY) ?? '').not.toContain('sender@example.org');
  cleanup();
  render(dialog()); await loaded();
  expect((screen.getByTestId('share-email') as HTMLInputElement).value).toBe('sender@example.org');
});
