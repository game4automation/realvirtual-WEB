// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-560 §9.7 — the trust banner for a link opened with its password: a
 * notice, no Activate/Revoke (there is no trust-store record, and a reload
 * would lose the scrubbed `#k=`).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

import { CommissioningTrustBanner } from '../src/core/hmi/CommissioningTrustBanner';
import { activateContext, RECEIVER_CONTEXT, _resetStore } from '../src/core/hmi/ui-context-store';
import { modeContext } from '../src/core/rv-mode-manager';
import { setModelProvenance, resetModelProvenance } from '../src/core/rv-model-provenance';
import {
  SHARE_TRUST_KEY, rememberShareTrust, shareTrustKeyForUrl,
} from '../src/core/share/rv-share-trust-store';

const URL_ = 'https://files.example.org/model.rve.glb';
const DIGEST = 'a'.repeat(64);

beforeEach(() => {
  localStorage.clear();
  resetModelProvenance();
  _resetStore();
});

afterEach(() => {
  cleanup();
  resetModelProvenance();
  _resetStore();
  localStorage.clear();
});

describe('CommissioningTrustBanner — share-encrypted (plan-560)', () => {
  it.each(['share', 'share-encrypted', 'share-open', 'share-link-key', 'own-url'] as const)('omits the receiver banner for %s', source => {
    setModelProvenance({ trusted: source === 'share-encrypted', source });
    activateContext(modeContext('commissioning'));
    activateContext(RECEIVER_CONTEXT);
    render(createElement(CommissioningTrustBanner));
    expect(screen.queryByTestId('commissioning-trust-banner')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the session notice without Revoke or Activate, and leaves the trust store alone', () => {
    const key = shareTrustKeyForUrl(URL_);
    rememberShareTrust(key, DIGEST);
    const stored = localStorage.getItem(SHARE_TRUST_KEY);
    expect(stored).not.toBeNull();

    setModelProvenance({
      trusted: true, source: 'share-encrypted', digest: DIGEST, sourceOrigin: 'files.example.org',
    });
    const onReload = vi.fn();
    activateContext(modeContext('commissioning'));
    render(createElement(CommissioningTrustBanner, { onReload }));

    expect(screen.getByTestId('commissioning-trust-encrypted-notice').textContent)
      .toBe('Opened with password — live connections enabled for this session.');
    expect(screen.queryByTestId('commissioning-trust-revoke')).toBeNull();
    expect(screen.queryByTestId('commissioning-trust-activate')).toBeNull();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(localStorage.getItem(SHARE_TRUST_KEY)).toBe(stored);
    expect(onReload).not.toHaveBeenCalled();
  });

  it.each(['share-open', 'share-link-key'] as const)('requires explicit consent for %s without persistence', async source => {
    setModelProvenance({ source, trusted: false, digest: DIGEST });
    const onAllowCurrent = vi.fn(async () => {});
    activateContext(modeContext('commissioning'));
    render(createElement(CommissioningTrustBanner, { onAllowCurrent }));
    expect(screen.getByText(/Live connections are switched off/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('commissioning-trust-activate'));
    expect(onAllowCurrent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Allow for this load' }));
    await waitFor(() => expect(onAllowCurrent).toHaveBeenCalledOnce());
    expect(localStorage.getItem(SHARE_TRUST_KEY)).toBeNull();
    expect(screen.queryByTestId('commissioning-trust-storage-warning')).toBeNull();
  });

  it('a trusted plain share still offers Revoke (unchanged)', () => {
    setModelProvenance({
      trusted: true, source: 'own-url', trustRecordKey: shareTrustKeyForUrl(URL_), digest: DIGEST,
    });
    activateContext(modeContext('commissioning'));
    render(createElement(CommissioningTrustBanner, { onReload: vi.fn() }));
    expect(screen.getByTestId('commissioning-trust-revoke')).toBeTruthy();
    expect(screen.queryByTestId('commissioning-trust-encrypted-notice')).toBeNull();
  });
});
