// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { BackupTab } from '../src/core/hmi/settings/ModelTab';
import { declineAnalyticsConsent, grantAnalyticsConsent, resetAnalyticsConsent } from '../src/core/consent-store';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';

vi.mock('../src/hooks/use-viewer', () => ({
  useViewer: () => ({ currentModelUrl: null }),
  useOptionalViewer: () => null,
}));

let saved: ReturnType<typeof getAppConfig>;
beforeEach(() => {
  saved = getAppConfig();
  setAppConfig({ ...saved, analytics: { googleAnalyticsId: 'G-TEST' } });
  resetAnalyticsConsent();
});
afterEach(() => {
  cleanup();
  resetAnalyticsConsent();
  setAppConfig(saved);
});

it('offers to ask again after a saved refusal', () => {
  declineAnalyticsConsent();
  render(<BackupTab />);
  expect(screen.getByText('Google Analytics is disabled — you declined.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Ask me again' })).toBeTruthy();
  expect(screen.queryByText('Withdraw analytics consent')).toBeNull();
});

it('keeps withdrawal available after an opt-in', () => {
  grantAnalyticsConsent();
  render(<BackupTab />);
  expect(screen.getByRole('button', { name: 'Withdraw analytics consent' })).toBeTruthy();
  expect(screen.queryByText('Ask me again')).toBeNull();
});
