// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const key = 'rv-analytics-consent';
let boot = 0;
function reloadStore(): Promise<typeof import('../src/core/consent-store')> {
  // Chromium caches native ES modules by URL, independently of Vitest's module registry.
  const path = `../src/core/consent-store.ts?consent-boot=${++boot}`;
  return import(/* @vite-ignore */ path);
}

beforeEach(() => {
  localStorage.removeItem(key);
  sessionStorage.removeItem('rv-analytics-declined-session');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem(key);
  sessionStorage.removeItem('rv-analytics-declined-session');
});

it.each(['granted', 'declined'] as const)('remembers %s and clears both keys before the next boot', async answer => {
  const store = await reloadStore();
  if (answer === 'granted') store.grantAnalyticsConsent();
  else store.declineAnalyticsConsent();
  const saved = await reloadStore();
  expect(saved).not.toBe(store);
  expect(saved.getAnalyticsConsentState()).toBe(answer);
  expect(saved.hasAnalyticsConsent()).toBe(answer === 'granted');
  saved.declineAnalyticsForSession();
  expect(sessionStorage.getItem(saved.SESSION_DECLINE_KEY)).toBe('1');
  saved.resetAnalyticsConsent();
  expect(saved.hasAnalyticsSessionDecline()).toBe(false);
  expect(sessionStorage.getItem(saved.SESSION_DECLINE_KEY)).toBeNull();
  expect(localStorage.getItem(key)).toBeNull();

  const fresh = await reloadStore();
  expect(fresh.getAnalyticsConsentState()).toBe('undecided');
  expect(fresh.hasAnalyticsSessionDecline()).toBe(false);
  const config = await import('../src/core/rv-app-config');
  const original = config.getAppConfig();
  const gate = await import('../src/core/hmi/consent-gate');
  try {
    config.setAppConfig({ ...original, analytics: { googleAnalyticsId: 'G-TEST' } });
    void gate.requireAnalyticsConsent('');
    expect(document.getElementById('rv-consent-gate-root')).not.toBeNull();
  } finally {
    gate.resetAnalyticsGateForTests();
    config.setAppConfig(original);
  }
});

it('treats unknown saved values as undecided', async () => {
  localStorage.setItem(key, 'true');
  const store = await reloadStore();
  expect(store.getAnalyticsConsentState()).toBe('undecided');
  expect(store.hasAnalyticsConsent()).toBe(false);
});

it('keeps decisions in memory when storage is disabled', async () => {
  vi.stubGlobal('localStorage', undefined);
  vi.stubGlobal('sessionStorage', undefined);
  const store = await reloadStore();
  store.declineAnalyticsConsent();
  expect(store.getAnalyticsConsentState()).toBe('declined');
  expect(store.hasAnalyticsConsent()).toBe(false);
  store.declineAnalyticsForSession();
  expect(store.hasAnalyticsSessionDecline()).toBe(true);
  store.resetAnalyticsConsent();
  expect(store.hasAnalyticsSessionDecline()).toBe(false);
  expect(store.getAnalyticsConsentState()).toBe('undecided');
});
