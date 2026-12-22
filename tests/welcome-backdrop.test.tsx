// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.2b (R2-5) — the Welcome overlay keeps the modal convention
 * (ui-surfaces W4, W9, W12; Thomas 01.12.2026):
 *
 *  - without the terms gate: an X labelled "Close" top right, the backdrop and
 *    the Start toggle's close request all cancel;
 *  - in the forced terms state (`mustAccept`): no X, the backdrop does nothing
 *    and the close request is refused — the dialog asks for an answer.
 *
 * Harness follows tests/welcome-modal-connect-license.test.tsx.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/plugins/kiosk-plugin', () => ({ useKioskHasTour: () => false, startKioskFromWelcome: () => {} }));
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { LogoBadge } from '../src/core/hmi/ButtonPanel';
import { WelcomeModal } from '../src/core/hmi/WelcomeModal';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetConnectStore, setServerUrl } from '../src/core/hmi/connect-state';
import { refreshConnectAgentApproval } from '../src/core/hmi/ai-consent-store';
import { revokeTermsConsent } from '../src/core/hmi/terms-consent-store';
import {
  _resetWelcomeModalForTests, isWelcomeModalOpen, requestWelcomeModal, requestWelcomeModalClose,
} from '../src/core/hmi/welcome-modal-store';
import { configureUsageGate } from '../src/core/hmi/usage-gate';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import type { RVViewer } from '../src/core/rv-viewer';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

// X, Escape and backdrop are views of `ui.panel.close {panelId:'welcome'}` with no
// direct path (plan-2578 P4): the real `welcome` opener is registered here.
const viewer = {
  leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined,
  whenDocumentOpened: () => Promise.resolve({ openId: 1 }), whenSceneReady: () => Promise.resolve(),
} as unknown as RVViewer;
let releaseWindows = () => {};
beforeAll(async () => {
  await preloadWindowCommandsForTests();
  releaseWindows = registerCoreWindows(viewer, { subscribe: () => () => {} } as never);
});
afterAll(() => releaseWindows());

function stubNoConnectLicense() {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    alwaysAllowLocalAgents: false, version: '2026-08', licenseAccepted: false,
  }), { status: 403 })));
}

function mount(onClose = vi.fn()) {
  render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><WelcomeModal open auto={false} onClose={onClose} /></RVViewerProvider></ThemeProvider>);
  return onClose;
}

const backdrop = () => document.querySelector<HTMLElement>('.MuiBackdrop-root');
const closeButton = () => screen.queryByRole('button', { name: 'Close' });

beforeEach(async () => {
  await configureUsageGate(false, 'off');
  localStorage.clear(); revokeTermsConsent(); _resetConnectStore(); setServerUrl(location.origin); _resetWelcomeModalForTests();
  stubNoConnectLicense(); await refreshConnectAgentApproval();
});

afterEach(async () => {
  cleanup();
  _resetWelcomeModalForTests();
  await configureUsageGate(false, 'off');
  revokeTermsConsent(); _resetConnectStore(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('Welcome requests across activity bar mounts', () => {
  beforeEach(() => {
    localStorage.setItem('rv-welcome-dismissed', '1');
    localStorage.setItem('rv-terms-accepted', '1');
  });

  function mountBadge(hidden = false) {
    return render(
      <ThemeProvider theme={rvDarkTheme}>
        <RVViewerProvider value={viewer}><LogoBadge hidden={hidden} /></RVViewerProvider>
      </ThemeProvider>,
    );
  }
  const findWelcome = () => screen.findByRole('dialog', {}, { timeout: 5000 });

  it('shows a request made before the first host subscribes', async () => {
    requestWelcomeModal();
    expect(isWelcomeModalOpen()).toBe(false);
    mountBadge(true);
    await findWelcome();
    expect(isWelcomeModalOpen()).toBe(true);
  });

  it('keeps Welcome open when the desktop badge is replaced by the mobile host', async () => {
    const desktop = mountBadge();
    act(() => requestWelcomeModal());
    await findWelcome();
    desktop.unmount();
    expect(isWelcomeModalOpen()).toBe(false);
    mountBadge(true);
    await findWelcome();
    expect(isWelcomeModalOpen()).toBe(true);
  });

  it('does not replay the request after closing with the X', async () => {
    const desktop = mountBadge();
    act(() => requestWelcomeModal());
    await findWelcome();
    fireEvent.click(screen.getByTestId('welcome-close'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    desktop.unmount();
    await act(async () => { mountBadge(true); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(isWelcomeModalOpen()).toBe(false);
  });

  it('coalesces two requests into one dialog and one close', async () => {
    mountBadge();
    act(() => requestWelcomeModal());
    const dialog = await findWelcome();
    act(() => requestWelcomeModal());
    expect(screen.getByRole('dialog')).toBe(dialog);
    act(() => requestWelcomeModalClose());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Welcome overlay — terms already accepted (closable)', () => {
  beforeEach(() => { localStorage.setItem('rv-terms-accepted', '1'); });

  it('shows an X labelled "Close" that closes', async () => {
    const onClose = mount();
    await screen.findByRole('dialog');
    const x = closeButton();
    expect(x).not.toBeNull();
    expect(x).toHaveAttribute('aria-label', 'Close');
    fireEvent.click(x!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a backdrop click is Cancel', async () => {
    const onClose = mount();
    await screen.findByRole('dialog');
    expect(backdrop()).not.toBeNull();
    fireEvent.mouseDown(backdrop()!);
    fireEvent.click(backdrop()!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the Start toggle closes it', async () => {
    const onClose = mount();
    await screen.findByRole('dialog');
    act(() => { requestWelcomeModalClose(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Welcome overlay — forced terms state (mustAccept)', () => {
  it('has no X', async () => {
    mount();
    await screen.findByRole('button', { name: /Accept & continue/i });
    expect(closeButton()).toBeNull();
  });

  it('a backdrop click does nothing', async () => {
    const onClose = mount();
    await screen.findByRole('button', { name: /Accept & continue/i });
    const b = backdrop();
    if (b) {
      fireEvent.mouseDown(b);
      fireEvent.click(b);
    }
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('the Start toggle cannot close it', async () => {
    const onClose = mount();
    await screen.findByRole('button', { name: /Accept & continue/i });
    act(() => { requestWelcomeModalClose(); });
    expect(onClose).not.toHaveBeenCalled();
  });
});
