// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// Without a registered KioskPlugin `useKioskHasTour()` hands useSyncExternalStore a fresh object on every read.
vi.mock('../src/plugins/kiosk-plugin', () => ({ useKioskHasTour: () => false, startKioskFromWelcome: () => {} }));
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { WelcomeModal, hasAcceptedTerms } from '../src/core/hmi/WelcomeModal';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetConnectStore, setServerUrl } from '../src/core/hmi/connect-state';
import { getConnectAgentApproval, refreshConnectAgentApproval } from '../src/core/hmi/ai-consent-store';
import { TERMS_CONSENT_KEY } from '../src/core/hmi/rv-storage-keys';
import { revokeTermsConsent } from '../src/core/hmi/terms-consent-store';
import { LogoBadge } from '../src/core/hmi/ButtonPanel';
import { _resetWelcomeModalForTests, isWelcomeModalOpen } from '../src/core/hmi/welcome-modal-store';
import { configureUsageGate, reserveUsageGate, settleUsageGate, isUsageLocked } from '../src/core/hmi/usage-gate';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import type { RVViewer } from '../src/core/rv-viewer';
import { preloadWindowCommandsForTests } from './helpers/window-commands';
const viewer = { whenDocumentOpened: () => Promise.resolve({ openId: 1 }), whenSceneReady: () => Promise.resolve() };
vi.mock('../src/hooks/use-viewer', () => ({ useViewer: () => viewer, useOptionalViewer: () => viewer }));
// Escape and the X are views of `ui.panel.close {panelId:'welcome'}` with no direct
// path (plan-2578 P4): the real `welcome` opener is registered here.
let releaseWindows = () => {};
beforeAll(async () => {
  await preloadWindowCommandsForTests();
  releaseWindows = registerCoreWindows({ leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined } as unknown as RVViewer,
    { subscribe: () => () => {} } as never);
});
afterAll(() => releaseWindows());

function stub(licenseAccepted: boolean, status = 200) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    alwaysAllowLocalAgents: false, version: '2026-08', licenseAccepted,
  }), { status })));
}
function mount() {
  return render(<ThemeProvider theme={rvDarkTheme}><WelcomeModal open onClose={vi.fn()} /></ThemeProvider>);
}
beforeEach(async () => {
  await configureUsageGate(false, 'off');
  localStorage.clear(); revokeTermsConsent(); _resetConnectStore(); setServerUrl(location.origin); _resetWelcomeModalForTests();
  stub(false, 403); await refreshConnectAgentApproval();
});
afterEach(async () => {
  settleUsageGate();
  await configureUsageGate(false, 'off');
  delete (navigator as unknown as Record<string, unknown>).webdriver;
  cleanup(); stub(false, 403); await refreshConnectAgentApproval();
  revokeTermsConsent(); _resetConnectStore(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('CONNECT license acceptance in WelcomeModal', () => {
  it.each(['button', 'escape'])('deferred demo chooser says Got it and closing via %s grants nothing', async closeVia => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    reserveUsageGate();
    await configureUsageGate(true, 'demo');
    const onClose = vi.fn();
    render(<ThemeProvider theme={rvDarkTheme}><WelcomeModal open auto={false} onClose={onClose} /></ThemeProvider>);
    expect(screen.queryByRole('button', { name: /Accept & continue/i })).toBeNull();
    if (closeVia === 'button') fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    else fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(isUsageLocked()).toBe(true);
    expect(localStorage.getItem('rv-terms-accepted')).toBeNull();
    expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
    delete (navigator as unknown as Record<string, unknown>).webdriver;
  });
  it('inherits license acceptance independently of AI approval or its version, without writing consent', async () => {
    stub(true);
    // The modal also refreshes on open, so a first visit works before CONNECT connects.
    await act(async () => { mount(); });
    await waitFor(() => expect(getConnectAgentApproval()?.licenseAccepted).toBe(true));
    expect(hasAcceptedTerms()).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(isWelcomeModalOpen()).toBe(false);
    expect(localStorage.getItem('rv-terms-accepted')).toBeNull();
    expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
  });
  it.each([200, 403])('without CONNECT license acceptance (HTTP %s) shows the acceptance dialog', async status => {
    stub(false, status); mount();
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(hasAcceptedTerms()).toBe(false);
    expect(screen.getByRole('button', { name: /Accept & continue/i })).toBeTruthy();
  });
  it('reacts to license acceptance arriving while the modal is already open', async () => {
    stub(false); mount(); await screen.findByRole('dialog');
    stub(true); await act(async () => { await refreshConnectAgentApproval(); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(localStorage.getItem('rv-terms-accepted')).toBeNull();
  });
});

describe('About dialog behind the logo (deliberate opening vs. automatic opening)', () => {
  function mountBadge() {
    return render(<ThemeProvider theme={rvDarkTheme}><LogoBadge /></ThemeProvider>);
  }
  /** The first visit is over: only a click on the logo can open the dialog. */
  function dismissAutoOpen() { localStorage.setItem('rv-welcome-dismissed', '1'); }

  it('opens on a click with a registered CONNECT, closable, and the automatic opening stays off', async () => {
    stub(true);
    mountBadge();
    await waitFor(() => expect(getConnectAgentApproval()?.licenseAccepted).toBe(true));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(isWelcomeModalOpen()).toBe(false);
    fireEvent.click(screen.getByTestId('rv-logo-badge'));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(isWelcomeModalOpen()).toBe(true);
    expect(screen.queryByRole('button', { name: /Accept & continue/i })).toBeNull();
    // Escape, not "Got it": that button records the acceptance for the whole module session.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(isWelcomeModalOpen()).toBe(false);
  });
  it('opens at once on a click while the approval query never answers', async () => {
    dismissAutoOpen();
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    mountBadge();
    fireEvent.click(screen.getByTestId('rv-logo-badge'));
    // The query's own limit is 2 s; the default findBy budget (1 s) proves the dialog does not wait for it.
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(isWelcomeModalOpen()).toBe(true);
  });
  it('is still the acceptance gate on a click without licence in a browser that has not accepted', async () => {
    dismissAutoOpen();
    mountBadge();
    fireEvent.click(screen.getByTestId('rv-logo-badge'));
    expect(await screen.findByRole('button', { name: /Accept & continue/i })).toBeTruthy();
    expect(hasAcceptedTerms()).toBe(false);
  });
  it('stays open and turns closable when the licence acceptance arrives after a click', async () => {
    dismissAutoOpen();
    stub(false);
    mountBadge();
    fireEvent.click(screen.getByTestId('rv-logo-badge'));
    await screen.findByRole('button', { name: /Accept & continue/i });
    stub(true); await act(async () => { await refreshConnectAgentApproval(); });
    expect(await screen.findByRole('button', { name: /Got it/i })).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(isWelcomeModalOpen()).toBe(true);
    expect(screen.queryByRole('button', { name: /Accept & continue/i })).toBeNull();
  });
  it('does not open by itself when CONNECT delivers the licence acceptance', async () => {
    stub(true);
    mountBadge();
    await waitFor(() => expect(getConnectAgentApproval()?.licenseAccepted).toBe(true));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(isWelcomeModalOpen()).toBe(false);
  });
});
