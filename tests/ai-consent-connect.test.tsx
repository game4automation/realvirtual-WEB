// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { AiBridgeGate } from '../src/core/hmi/AiBridgeGate';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { AI_BRIDGE_CONSENT_KEY } from '../src/core/hmi/rv-storage-keys';
import { _resetConnectStore, setServerUrl } from '../src/core/hmi/connect-state';
import { AI_BRIDGE_CONSENT_VERSION, getConnectAgentApproval, hasAiBridgeConsent,
  refreshConnectAgentApproval, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';

const approval = (patch = {}) => ({ alwaysAllowLocalAgents: true, version: AI_BRIDGE_CONSENT_VERSION, licenseAccepted: false, ...patch });
function stub(body: unknown, status = 200) {
  const fetcher = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetcher); return fetcher;
}
function mount() {
  return render(<ThemeProvider theme={rvDarkTheme}><AiBridgeGate><div data-testid="ai-panel" /></AiBridgeGate></ThemeProvider>);
}
beforeEach(async () => {
  localStorage.clear(); _resetConnectStore(); setServerUrl(location.origin);
  revokeAiBridgeConsent(); stub(null, 403); await refreshConnectAgentApproval();
});
afterEach(async () => {
  cleanup(); stub(null, 403); await refreshConnectAgentApproval(); revokeAiBridgeConsent();
  _resetConnectStore(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
});

describe('CONNECT agent approval', () => {
  it('current approval bypasses the dialog without writing browser consent', async () => {
    const fetcher = stub(approval()); mount();
    await screen.findByTestId('ai-panel');
    expect(screen.queryByTestId('ai-consent-dialog')).toBeNull();
    expect(hasAiBridgeConsent()).toBe(true);
    expect(localStorage.getItem(AI_BRIDGE_CONSENT_KEY)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(`${location.origin}/agent-approval`, {
      headers: { 'X-RV-Local-Page': '1' }, cache: 'no-store', signal: expect.any(AbortSignal),
    });
  });
  it.each([
    approval({ version: '2026-08' }), approval({ alwaysAllowLocalAgents: false }),
    { alwaysAllowLocalAgents: 'true', version: AI_BRIDGE_CONSENT_VERSION, licenseAccepted: true },
    { alwaysAllowLocalAgents: true, version: AI_BRIDGE_CONSENT_VERSION }, null, [],
  ])('keeps the dialog for stale, disabled or malformed approval: %j', async body => {
    stub(body); mount(); await screen.findByTestId('ai-consent-dialog');
    expect(screen.queryByTestId('ai-panel')).toBeNull(); expect(hasAiBridgeConsent()).toBe(false);
  });
  it.each([403, 404, 500, 201])('HTTP %s leaves approval null and asks in the browser', async status => {
    stub(approval(), status); mount(); await screen.findByTestId('ai-consent-dialog');
    expect(getConnectAgentApproval()).toBeNull();
  });
  it('network and JSON failures fail closed', async () => {
    for (const fail of [() => Promise.reject(new TypeError('offline')), async () => new Response('invalid JSON')]) {
      vi.stubGlobal('fetch', vi.fn(fail));
      const view = mount(); await screen.findByTestId('ai-consent-dialog');
      expect(getConnectAgentApproval()).toBeNull(); view.unmount();
    }
  });
  it('a different origin never fetches and still asks for browser consent', async () => {
    setServerUrl('http://another-origin.invalid:5100'); const fetcher = stub(approval());
    mount(); await screen.findByTestId('ai-consent-dialog');
    expect(fetcher).not.toHaveBeenCalled(); expect(getConnectAgentApproval()).toBeNull();
  });
  it('times out an unresponsive local gateway and asks for browser consent', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('Timed out', 'AbortError')), { once: true });
    })));
    vi.useFakeTimers(); mount();
    // The query is a lazy module (plan-2400): let it load and start the fetch before the clock runs.
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(getConnectAgentApproval()).toBeNull();
    expect(screen.queryByTestId('ai-consent-dialog')).toBeTruthy();
  });
  it('clears previous CONNECT approval after an unsuccessful refresh', async () => {
    stub(approval()); await refreshConnectAgentApproval(); expect(hasAiBridgeConsent()).toBe(true);
    stub(null, 403); await refreshConnectAgentApproval();
    expect(hasAiBridgeConsent()).toBe(false); expect(getConnectAgentApproval()).toBeNull();
  });
  it('ignores an older response arriving after a newer rejection', async () => {
    let respond!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { respond = resolve; })));
    const old = refreshConnectAgentApproval();
    await vi.waitFor(() => expect(respond).toBeTypeOf('function')); // the lazy query has started its fetch
    stub(null, 403); await refreshConnectAgentApproval();
    respond(new Response(JSON.stringify(approval()))); await old;
    expect(getConnectAgentApproval()).toBeNull();
  });
  it('notifies a mounted gate when refreshed approval is withdrawn', async () => {
    stub(approval()); mount(); await screen.findByTestId('ai-panel');
    stub(null, 403); await act(async () => { await refreshConnectAgentApproval(); });
    await waitFor(() => expect(screen.queryByTestId('ai-panel')).toBeNull());
    expect(screen.getByTestId('ai-consent-dialog')).toBeTruthy();
  });
});
