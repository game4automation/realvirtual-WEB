// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { WelcomeModal } from '../src/core/hmi/WelcomeModal';
import { showDeferredTermsNotice } from '../src/core/hmi/deferred-terms-notice';
import { _resetWelcomeModalForTests, setWelcomeModalOpen, welcomeWillShow } from '../src/core/hmi/welcome-modal-store';
import { _resetTermsNoticeForTests } from '../src/core/hmi/terms-notice-store';
import { _resetStore, activateContext } from '../src/core/hmi/ui-context-store';
import { applyConnectAgentApproval } from '../src/core/hmi/ai-consent-store';
import { _resetConnectStore, setServerUrl } from '../src/core/hmi/connect-state';
import { DEMO_TERMS_VERSION, hasTermsConsent, revokeTermsConsent, TERMS_URL } from '../src/core/hmi/terms-consent-store';
import { TERMS_CONSENT_KEY, TERMS_NOTICE_SEEN_PREFIX } from '../src/core/hmi/rv-storage-keys';
import { configureUsageGate, isUsageLocked, requireTermsForAction, reserveUsageGate, settleUsageGate } from '../src/core/hmi/usage-gate';
import { resetTermsGateForTests } from '../src/core/hmi/terms-gate';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { installRealTermsUi } from './helpers/install-terms-ui';
import indexHtml from '../index.html?raw';

const entry = vi.hoisted(() => ({ deepLinked: false }));
vi.mock('../src/core/rv-entry-intent', async original => ({
  ...await original<typeof import('../src/core/rv-entry-intent')>(),
  hadDeepLinkAtEntry: () => entry.deepLinked,
}));
installRealTermsUi();
const originalUrl = location.href;
const seenKey = `${TERMS_NOTICE_SEEN_PREFIX}${DEMO_TERMS_VERSION}`;
const notice = () => screen.queryByRole('region', { name: 'Terms of use' });
const removers: (() => void)[] = [];
const setSearch = (search = '') => history.replaceState(null, '', `${location.pathname}${search}`);
async function mountNotice() {
  await act(async () => { removers.push(showDeferredTermsNotice()); });
}

beforeEach(async () => {
  await configureUsageGate(false, 'off');
  localStorage.clear(); revokeTermsConsent();
  _resetStore(); _resetWelcomeModalForTests(); _resetTermsNoticeForTests(); _resetConnectStore();
  setServerUrl(location.origin); applyConnectAgentApproval(location.origin, null);
  entry.deepLinked = false; setSearch();
  Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })));
});
afterEach(async () => {
  await act(async () => {
    settleUsageGate(); resetTermsGateForTests();
    for (const remove of removers.splice(0)) remove();
    cleanup();
  });
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  await configureUsageGate(false, 'off');
  delete (navigator as unknown as Record<string, unknown>).webdriver;
  history.replaceState(null, '', originalUrl);
  localStorage.clear(); revokeTermsConsent();
  _resetStore(); _resetWelcomeModalForTests(); _resetTermsNoticeForTests(); _resetConnectStore();
  document.getElementById('rv-consent-notices')?.remove();
  document.getElementById('demo-link-fixture')?.remove();
  await page.viewport(1280, 720);
});

it('puts the binding demo sentence and link in the welcome footer without granting consent', async () => {
  await configureUsageGate(true, 'demo');
  const onClose = vi.fn();
  render(<ThemeProvider theme={rvDarkTheme}><WelcomeModal open auto={false} onClose={onClose} /></ThemeProvider>);
  const footer = screen.getByRole('dialog').querySelector('footer')!;
  expect(footer.textContent).toContain('By using the demo you agree to the terms of use.');
  const link = within(footer).getByRole('link', { name: 'terms of use' });
  expect(link).toHaveAttribute('href', TERMS_URL);
  expect(link.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
  expect(localStorage.getItem('rv-terms-accepted')).toBeNull();
});

it.each(['fresh', 'welcome=0', 'dismissed', 'viewer', 'hosted', 'deep link', 'CONNECT', 'recording'])(
  'renders the fallback exactly when the welcome is suppressed: %s', async reason => {
    if (reason === 'welcome=0') setSearch('?welcome=0');
    if (reason === 'dismissed') localStorage.setItem('rv-welcome-dismissed', '1');
    if (reason === 'viewer') activateContext('mode:viewer');
    if (reason === 'hosted') activateContext('hosted');
    if (reason === 'deep link') entry.deepLinked = true;
    if (reason === 'recording') setSearch('?recording=1');
    if (reason === 'CONNECT') applyConnectAgentApproval(location.origin, { licenseAccepted: true, alwaysAllow: false, version: '' });
    const expectedWelcome = welcomeWillShow();
    await mountNotice();
    expect(!!notice()).toBe(!expectedWelcome);
    expect(expectedWelcome).toBe(reason === 'fresh');
  },
);

it('updates after a late suppression decision, and never appears after a welcome was presented', async () => {
  await mountNotice();
  expect(notice()).toBeNull();
  act(() => activateContext('mode:viewer'));
  expect(notice()).not.toBeNull();
  act(() => setWelcomeModalOpen(true));
  act(() => setWelcomeModalOpen(false));
  expect(notice()).toBeNull();
  expect(localStorage.getItem(seenKey)).toBeNull();
  expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
});

it.each(['OK', 'Close'])('%s records noticeSeen and still requires explicit action consent', async buttonName => {
  setSearch('?welcome=0');
  const existingConsent = '{"developer":{"unrelated":"preserve this record"}}';
  localStorage.setItem(TERMS_CONSENT_KEY, existingConsent);
  reserveUsageGate();
  await configureUsageGate(true, 'demo');
  const button = await screen.findByRole('button', { name: buttonName });
  expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(button.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
  fireEvent.click(button);
  await waitFor(() => expect(notice()).toBeNull());
  expect(localStorage.getItem(seenKey)).toBe('1');
  expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBe(existingConsent);
  expect(localStorage.getItem('rv-terms-accepted')).toBeNull();
  expect(hasTermsConsent('demo')).toBe(false);
  expect(isUsageLocked()).toBe(true);
  await mountNotice();
  expect(notice()).toBeNull();
  const decision = requireTermsForAction('Save model');
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('Save model');
  fireEvent.click(within(dialog).getByTestId('rv-terms-gate-not-now'));
  expect(await decision).toBe(false);
  expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBe(existingConsent);
});

it('shows again for a new terms version while retaining the old seen record', async () => {
  setSearch('?welcome=0');
  localStorage.setItem(`${TERMS_NOTICE_SEEN_PREFIX}old-version`, '1');
  await mountNotice();
  expect(notice()).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  expect(localStorage.getItem(seenKey)).toBe('1');
  expect(localStorage.getItem(`${TERMS_NOTICE_SEEN_PREFIX}old-version`)).toBe('1');
});

it('blocked localStorage shows once per page session and never creates consent', async () => {
  setSearch('?welcome=0');
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('storage blocked'); });
  await mountNotice();
  expect(notice()).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(notice()).toBeNull());
  await mountNotice();
  expect(notice()).toBeNull();
  expect(hasTermsConsent('demo')).toBe(false);
  _resetTermsNoticeForTests();
  await mountNotice();
  expect(notice()).not.toBeNull();
  vi.restoreAllMocks();
  expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
  expect(localStorage.getItem(seenKey)).toBeNull();
});

it.each([[390, 844], [844, 390], [360, 640], [768, 1024]])('keeps the notice above the demo link and mobile bottom controls at %sx%s', async (width, height) => {
  await page.viewport(width, height);
  setSearch('?welcome=0');
  const fixture = document.createElement('div');
  fixture.id = 'demo-link-fixture';
  const start = indexHtml.indexOf('<a id="rv-demo-notice"');
  fixture.innerHTML = indexHtml.slice(start, indexHtml.indexOf('</style>', start) + '</style>'.length);
  document.body.append(fixture);
  await mountNotice();
  const bounds = notice()!.getBoundingClientRect();
  const link = document.getElementById('rv-demo-notice')!.getBoundingClientRect();
  expect(link.height).toBeGreaterThanOrEqual(44);
  expect(bounds.bottom).toBeLessThanOrEqual(link.top - 8);
  expect(bounds.top).toBeGreaterThanOrEqual(60);
  expect(link.bottom).toBeLessThanOrEqual(height - 104 - 8);
});
