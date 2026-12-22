// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { waitFor, fireEvent } from '@testing-library/react';
import { requireAnalyticsConsent, resetAnalyticsGateForTests } from '../src/core/hmi/consent-gate';
import { resetAnalyticsConsent, SESSION_DECLINE_KEY, hasAnalyticsSessionDecline, hasAnalyticsConsent, isAnalyticsQuestionOpen } from '../src/core/consent-store';
import { setAppConfig, getAppConfig } from '../src/core/rv-app-config';
let saved: ReturnType<typeof getAppConfig>;
beforeEach(() => {
  saved = getAppConfig(); resetAnalyticsConsent();
  setAppConfig({ analytics: { googleAnalyticsId: 'G-TEST' } });
});
afterEach(() => { resetAnalyticsGateForTests(); resetAnalyticsConsent(); setAppConfig(saved); });
it.each(['Accept', 'Decline'])('analytics stays off until %s; the bar never captures interaction', async label => {
  const init = vi.fn();
  void requireAnalyticsConsent('').then(outcome => { if (outcome === 'granted') init(); });
  const button = await waitFor(() => {
    const b = Array.from(document.querySelectorAll('button')).find(b => b.textContent === label);
    expect(b).toBeTruthy(); return b!;
  });
  expect(init).not.toHaveBeenCalled();
  expect(isAnalyticsQuestionOpen()).toBe(true); // LOP #971: first-run hints wait
  const bar = document.querySelector('[role="region"][aria-label="Analytics & cookies"]');
  expect(bar?.textContent).toContain('We use Google Analytics to understand how the demo is used. It loads only after you accept.');
  expect(bar?.querySelectorAll('p')).toHaveLength(1);
  expect(button.classList.contains('MuiButton-fullWidth')).toBe(false);
  expect(document.querySelector('[data-rv-usage-gate], [aria-modal="true"]')).toBeNull();
  expect(document.getElementById('rv-consent-gate-root')?.hasAttribute('inert')).toBe(false);
  fireEvent.click(button);
  await waitFor(() => expect(document.getElementById('rv-consent-gate-root')).toBeNull());
  expect(init).toHaveBeenCalledTimes(label === 'Accept' ? 1 : 0);
  expect(isAnalyticsQuestionOpen()).toBe(false);
  expect(hasAnalyticsConsent()).toBe(label === 'Accept');
  expect(localStorage.getItem('rv-analytics-consent')).toBe(label === 'Accept' ? 'granted' : 'declined');
  expect(hasAnalyticsSessionDecline()).toBe(false);
  expect(sessionStorage.getItem(SESSION_DECLINE_KEY)).toBeNull();
});
