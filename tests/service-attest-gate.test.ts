// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attestViewerService } from '../src/boot/boot-viewer-service';
import { viewerService, reserveUsageGate, settleUsageGate, isUsageLocked } from '../src/core/hmi/usage-gate';
import { requireTermsConsent, resetTermsGateForTests, TERMS_GATE_ROOT_ID } from '../src/core/hmi/terms-gate';
import { hasTermsConsent, revokeTermsConsent } from '../src/core/hmi/terms-consent-store';

beforeEach(() => {
  Object.assign(viewerService, { sessionId: '', trustProjectCode: false, attempted: false });
  Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
  revokeTermsConsent();
});
afterEach(() => {
  settleUsageGate();
  resetTermsGateForTests();
  Object.assign(viewerService, { sessionId: '', trustProjectCode: false, attempted: false });
  delete (navigator as unknown as Record<string, unknown>).webdriver;
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function url(search: string): URLSearchParams {
  window.history.replaceState({ deepLink: true }, '', `/?${search}#view`);
  return new URLSearchParams(window.location.search);
}

describe('viewer service attestation', () => {
  it('exchanges once on the same origin, scrubs the token and grants only in memory', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ sessionId: 'session-1' })));
    vi.stubGlobal('fetch', fetcher);
    const params = url('project=p&doc=Cell&service=one-time&trustProjectCode=1&consent=decline');
    const stored = JSON.stringify(localStorage);
    await attestViewerService(params);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/web/service/attest', expect.objectContaining({
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', body: '{"token":"one-time"}',
    }));
    expect(viewerService).toMatchObject({ sessionId: 'session-1', trustProjectCode: true });
    expect(params.has('service')).toBe(false);
    expect(window.location.search).toBe('?project=p&doc=Cell&trustProjectCode=1&consent=decline');
    expect(window.location.hash).toBe('#view');
    expect(window.history.state).toEqual({ deepLink: true });
    reserveUsageGate();
    expect(isUsageLocked()).toBe(false);
    await requireTermsConsent({ mode: 'developer' });
    expect(document.getElementById(TERMS_GATE_ROOT_ID)).toBeNull();
    expect(hasTermsConsent('developer')).toBe(false);
    expect(JSON.stringify(localStorage)).toBe(stored);
    await attestViewerService(params);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['invalid-token', 'license-required'])('403 %s keeps both terms gates and scrubs the token', async error => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error }), { status: 403 })));
    const params = url('service=rejected&trustProjectCode=1&doc=Cell');
    await attestViewerService(params);
    expect(viewerService).toMatchObject({ sessionId: '', trustProjectCode: false });
    expect(window.location.search).toBe('?trustProjectCode=1&doc=Cell');
    expect(params.has('service')).toBe(false);
    reserveUsageGate();
    expect(isUsageLocked()).toBe(true);
    void requireTermsConsent({ mode: 'developer' });
    expect(document.getElementById(TERMS_GATE_ROOT_ID)).not.toBeNull();
  });

  it('without a token performs no request and leaves the terms question active', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const params = url('trustProjectCode=1&doc=Cell');
    await attestViewerService(params);
    expect(fetcher).not.toHaveBeenCalled();
    expect(viewerService.trustProjectCode).toBe(false);
    reserveUsageGate();
    expect(isUsageLocked()).toBe(true);
    void requireTermsConsent({ mode: 'demo' });
    expect(document.getElementById(TERMS_GATE_ROOT_ID)).not.toBeNull();
  });

  it('the same profile asks again when the in-memory service session is gone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"sessionId":"session"}')));
    await attestViewerService(url('service=one-time'));
    await requireTermsConsent({ mode: 'developer' });
    viewerService.sessionId = '';
    reserveUsageGate();
    expect(isUsageLocked()).toBe(true);
    void requireTermsConsent({ mode: 'developer' });
    expect(document.getElementById(TERMS_GATE_ROOT_ID)).not.toBeNull();
  });

  it.each(['network', 'json', 'empty-session'])('fails closed after %s errors and still removes the token', async failure => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (failure === 'network') throw new Error('network');
      return new Response(failure === 'json' ? 'broken' : '{"sessionId":""}');
    }));
    await attestViewerService(url('service=secret&project=p'));
    expect(window.location.search).toBe('?project=p');
    expect(viewerService.sessionId).toBe('');
    reserveUsageGate();
    expect(isUsageLocked()).toBe(true);
  });
});
