// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
vi.mock('../src/plugins/kiosk-plugin', () => ({ useKioskHasTour: () => false, startKioskFromWelcome: () => {} }));
import { OpenSourceLicensesLink } from '../src/core/hmi/OpenSourceLicensesLink';
import { HelpDiagnosticsTab } from '../src/core/hmi/settings/HelpDiagnosticsTab';
import { WelcomeModal } from '../src/core/hmi/WelcomeModal';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { configureUsageGate } from '../src/core/hmi/usage-gate';
import { _resetConnectStore } from '../src/core/hmi/connect-state';
import { _resetWelcomeModalForTests } from '../src/core/hmi/welcome-modal-store';

beforeEach(async () => {
  await configureUsageGate(false, 'off');
  _resetConnectStore(); _resetWelcomeModalForTests();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).endsWith('third-party-notices.json')
    ? new Response(JSON.stringify({ components: [{ name: 'a' }, { name: 'b' }] }))
    : new Response('{}', { status: 403 })));
});
afterEach(() => { cleanup(); _resetConnectStore(); _resetWelcomeModalForTests(); vi.unstubAllGlobals(); });

function expectLink() {
  const link = screen.getByRole('link', { name: /Open-source licenses/ });
  expect(link.getAttribute('href')).toBe(`${import.meta.env.BASE_URL}THIRD-PARTY-NOTICES.txt`);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  return link;
}

describe('Open-source notices access (plan-2651, Community included)', () => {
  it('shows the link in Help & diagnostics with no private features or stages', async () => {
    render(<ThemeProvider theme={rvDarkTheme}><HelpDiagnosticsTab stages={{}} /></ThemeProvider>);
    expectLink();
    await screen.findByRole('link', { name: /Open-source licenses \(2 components\)/ });
  });

  it('shows the link in the Welcome dialog', async () => {
    render(<ThemeProvider theme={rvDarkTheme}><WelcomeModal open auto={false} onClose={() => {}} /></ThemeProvider>);
    expectLink();
    await screen.findByRole('link', { name: /Open-source licenses \(2 components\)/ });
  });

  it('loads the inventory only when open, and aborts when closed', async () => {
    const mounted = render(<OpenSourceLicensesLink open={false} />);
    expect(fetch).not.toHaveBeenCalled();
    mounted.rerender(<OpenSourceLicensesLink open />);
    await screen.findByRole('link', { name: /2 components/ });
    expect(fetch).toHaveBeenCalledWith(`${import.meta.env.BASE_URL}third-party-notices.json`, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const signal = vi.mocked(fetch).mock.calls[0][1]!.signal!;
    mounted.rerender(<OpenSourceLicensesLink open={false} />);
    expect(signal.aborted).toBe(true);
  });

  it.each(['missing', 'invalid', 'offline'])('keeps the plain text link when the inventory is %s', async failure => {
    const fetchMock = vi.fn(async () => {
      if (failure === 'offline') throw new Error('offline');
      return failure === 'missing' ? new Response('', { status: 404 }) : new Response('{invalid');
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<OpenSourceLicensesLink />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(expectLink().textContent).not.toContain('components');
  });
});
