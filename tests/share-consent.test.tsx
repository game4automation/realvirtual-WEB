// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { buildTermsAcceptance, clearShareConsent, loadShareConsent, saveShareConsent } from '../src/core/share/rv-share-consent';
import { clearShareDraft, SHARE_EMAIL_KEY, configureShareApi, hasShareTerms, SHARE_TERMS_VERSION } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { SHARE_TERMS_TEXT } from '../src/core/share/rv-share-terms-text';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';

const CONSENT_KEY = 'rv-share-terms-accepted';
const NOTICE = 'Anyone with the link can view this model for 30 days. It is stored on realvirtual servers in the EU. Do not share anything confidential.';
let stub: ShareBackendStub;
let restore: () => void;
const getBytes = vi.fn(() => shareGlbBytes());
const dialog = (open = true) => <ShareDialog open={open} onClose={() => {}} getBytes={getBytes} />;
const submit = () => screen.getByTestId('share-submit') as HTMLButtonElement;
const uploads = () => stub.requests.filter(req => req.method === 'POST' && req.url.endsWith('/uploads'));
const ready = async () => {
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
};

beforeEach(() => {
  clearShareConsent(); clearShareDraft(); localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY); getBytes.mockClear();
  stub = new ShareBackendStub({ altchaTestMode: true });
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: stub.fetch });
});
afterEach(() => {
  cleanup(); restore(); vi.restoreAllMocks(); clearShareConsent(); clearShareDraft(); localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
});

describe('Share consent (plan-2250 9.18)', () => {
  it.each([false, true])('shows collapsed full terms without changing consent or uploading (accepted: %s)', async accepted => {
    if (accepted) saveShareConsent(SHARE_TERMS_VERSION);
    render(dialog()); await ready();
    const consentBefore = localStorage.getItem(CONSENT_KEY);
    const requestsBefore = stub.requests.length;
    const toggle = screen.getByRole('button', { name: 'Read the full terms' });
    expect(toggle).toBe(screen.getByTestId('share-terms-toggle'));
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('share-terms-text')).toBeNull();
    expect(screen.queryByText(SHARE_TERMS_TEXT.title)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const text = screen.getByTestId('share-terms-text');
    expect(within(text).getByRole('heading', { name: SHARE_TERMS_TEXT.title })).toBeTruthy();
    for (const section of SHARE_TERMS_TEXT.sections) {
      expect(within(text).getByRole('heading', { name: `${section.id} ${section.heading}` })).toBeTruthy();
      expect(within(text).getByText(section.body)).toBeTruthy();
    }
    if (SHARE_TERMS_TEXT.draft) {
      const alert = within(text).getByRole('alert');
      expect(alert).toBe(screen.getByTestId('share-terms-draft'));
      expect(alert.textContent).toBe('Draft - not yet legally reviewed. The wording may change before release.');
    } else {
      expect(screen.queryByTestId('share-terms-draft')).toBeNull();
    }
    if (!accepted) expect((screen.getByTestId('share-terms') as HTMLInputElement).checked).toBe(false);
    expect(localStorage.getItem(CONSENT_KEY)).toBe(consentBefore);
    expect(submit().disabled).toBe(!accepted);
    expect(stub.requests).toHaveLength(requestsBefore);
    expect(uploads()).toHaveLength(0); expect(getBytes).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => expect(screen.queryByTestId('share-terms-text')).toBeNull());
    if (!accepted) expect((screen.getByTestId('share-terms') as HTMLInputElement).checked).toBe(false);
    expect(localStorage.getItem(CONSENT_KEY)).toBe(consentBefore);
    expect(submit().disabled).toBe(!accepted);
    expect(stub.requests).toHaveLength(requestsBefore);
    expect(uploads()).toHaveLength(0); expect(getBytes).not.toHaveBeenCalled();
  });

  it('requires one explicit acceptance and does not upload on opening (a, g)', async () => {
    render(<StrictMode>{dialog()}</StrictMode>); await ready();
    expect(submit().disabled).toBe(true);
    expect(screen.queryByTestId('share-terms-demo')).toBeNull();
    expect(screen.queryByTestId('share-terms-public')).toBeNull();
    expect(screen.getByLabelText('I accept the realvirtual Share terms')).toBe(screen.getByTestId('share-terms'));
    expect(screen.getByTestId('share-notice').textContent).toBe(NOTICE);
    const link = screen.getByRole('link', { name: 'realvirtual Share terms' });
    expect(link.getAttribute('href')).toBe('https://realvirtual.io/en/terms/#part-e');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    fireEvent.click(submit());
    expect(uploads()).toHaveLength(0); expect(getBytes).not.toHaveBeenCalled();
    expect(stub.requests.every(req => req.url.endsWith('/limits'))).toBe(true);
  });

  it('persists acceptance immediately and reuses it in a second dialog without uploading (b, g)', async () => {
    const first = render(dialog()); await ready();
    fireEvent.click(screen.getByTestId('share-terms'));
    const consent = loadShareConsent(SHARE_TERMS_VERSION)!;
    expect(consent).toEqual({ version: SHARE_TERMS_VERSION, acceptedAt: expect.any(String) });
    expect(JSON.parse(localStorage.getItem(CONSENT_KEY)!)).toEqual(consent);
    expect(submit().disabled).toBe(false);
    first.unmount(); render(dialog()); await ready();
    expect(screen.getByTestId('share-terms-toggle').textContent).toContain('Read the full terms');
    expect(screen.getByText(/Terms accepted on/).textContent).toContain(new Date(consent.acceptedAt).toLocaleDateString());
    expect(screen.queryByTestId('share-terms')).toBeNull();
    expect(screen.getByTestId('share-notice').textContent).toBe(NOTICE);
    expect(submit().disabled).toBe(false); expect(uploads()).toHaveLength(0); expect(getBytes).not.toHaveBeenCalled();
  });

  it('revokes consent and requires acceptance again', async () => {
    saveShareConsent(SHARE_TERMS_VERSION); render(dialog()); await ready();
    fireEvent.click(screen.getByTestId('share-terms-revoke'));
    expect(loadShareConsent(SHARE_TERMS_VERSION)).toBeNull(); expect(localStorage.getItem(CONSENT_KEY)).toBeNull();
    expect(screen.getByTestId('share-terms')).toBeTruthy(); expect(submit().disabled).toBe(true);
    expect(screen.getByTestId('share-notice').textContent).toBe(NOTICE); expect(uploads()).toHaveLength(0);
  });

  it('asks again when the stored consent belongs to an older version (c)', async () => {
    saveShareConsent('2026-01-01');
    render(dialog()); await ready();
    expect(screen.getByTestId('share-terms')).toBeTruthy(); expect(submit().disabled).toBe(true);
    expect(screen.queryByText(/Terms accepted on/)).toBeNull();
    fireEvent.click(screen.getByTestId('share-terms'));
    expect(loadShareConsent(SHARE_TERMS_VERSION)?.version).toBe(SHARE_TERMS_VERSION); expect(submit().disabled).toBe(false);
  });

  it('refuses terms the server runs but this page does not show (newer server version)', async () => {
    saveShareConsent(SHARE_TERMS_VERSION);
    const next = new ShareBackendStub({ altchaTestMode: true, termsVersion: '2026-12-01' });
    restore(); restore = configureShareApi({ baseUrl: next.apiBase, fetchImpl: next.fetch });
    render(dialog()); await ready();
    expect(screen.getByTestId('share-terms-outdated').textContent).toContain('The service has newer terms than this page shows.');
    expect(screen.queryByTestId('share-terms')).toBeNull();
    expect(screen.queryByText(/Terms accepted on/)).toBeNull();
    expect(submit().disabled).toBe(true);
    expect(loadShareConsent('2026-12-01')).toBeNull();
    expect(next.requests.every(req => req.method === 'GET')).toBe(true);
  });

  it('follows a revocation made in another tab or dialog (storage event)', async () => {
    saveShareConsent(SHARE_TERMS_VERSION);
    render(dialog()); await ready();
    expect(submit().disabled).toBe(false);
    clearShareConsent();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: CONSENT_KEY })); });
    expect(screen.getByTestId('share-terms')).toBeTruthy();
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    expect(uploads()).toHaveLength(0);
  });

  it('sends the server version and original acceptance time only after Create link (d, g)', async () => {
    const acceptedAt = new Date(Date.now() - 86_400_000).toISOString();
    const consent = saveShareConsent(SHARE_TERMS_VERSION, acceptedAt);
    render(dialog()); await ready(); expect(uploads()).toHaveLength(0);
    fireEvent.click(submit()); await screen.findByTestId('share-done', undefined, { timeout: 30_000 });
    expect(uploads()).toHaveLength(1);
    const body = JSON.parse(uploads()[0]!.body!);
    expect(body.terms).toEqual(buildTermsAcceptance(consent));
    expect(stub.termsOf(stub.lastCreatedId()!)).toMatchObject({ version: SHARE_TERMS_VERSION, acceptedAt });
  });

  it('shows the update-in-progress wording for an older server', async () => {
    restore();
    stub = new ShareBackendStub({ termsVersion: '2026-01-01' });
    restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: stub.fetch });
    render(dialog()); await ready();
    expect(screen.getByTestId('share-terms-outdated').textContent)
      .toBe('The share service is being updated to new terms. Please try again shortly.');
    expect(screen.queryByTestId('share-terms')).toBeNull();
    expect(submit().disabled).toBe(true);
  });
});

describe('Consent storage and validation', () => {
  it.each([null, '', 'broken JSON', 'null', '{}', '[]', JSON.stringify({ version: 'old', acceptedAt: new Date().toISOString() }),
    ...[undefined, '', 'invalid', '11/08/2026', '2026-99-99T00:00:00Z', new Date(Date.now() + 6 * 60_000).toISOString()]
      .map(acceptedAt => JSON.stringify({ version: SHARE_TERMS_VERSION, acceptedAt })),
  ])('ignores missing, invalid and outdated consent (%s)', raw => {
    if (raw !== null) localStorage.setItem(CONSENT_KEY, raw);
    expect(loadShareConsent(SHARE_TERMS_VERSION)).toBeNull();
  });

  it('allows five minutes of client clock skew', () => {
    const consent = saveShareConsent(SHARE_TERMS_VERSION, new Date(Date.now() + 4 * 60_000).toISOString());
    expect(loadShareConsent(SHARE_TERMS_VERSION)).toEqual(consent);
    expect(hasShareTerms(buildTermsAcceptance(consent))).toBe(true);
  });

  it('handles blocked or full storage without throwing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(loadShareConsent(SHARE_TERMS_VERSION)).toBeNull();
    const consent = saveShareConsent(SHARE_TERMS_VERSION);
    expect(hasShareTerms(buildTermsAcceptance(consent))).toBe(true);
    expect(() => clearShareConsent()).not.toThrow();
  });
});
