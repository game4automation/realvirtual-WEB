// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
const mocks = vi.hoisted(() => ({ connectRestFetch: vi.fn() }));
vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: mocks.connectRestFetch,
}));

import { LicenseSection } from '../src/core/hmi/LicenseSection';
import { _setLicenseSnapshotForTests, getLicenseSnapshot, onGatewayLicensed, type LicenseState, type LicenseStatus } from '../src/core/hmi/license-store';
import { rvDarkTheme } from '../src/core/hmi/theme';

function status(state: LicenseState, patch: Partial<LicenseStatus> = {}): LicenseStatus {
  return {
    state,
    gatewayAllowed: true,
    maxSignals: 20,
    admittedSignals: 17,
    effectiveNow: new Date().toISOString(),
    licenseType: null,
    licenseId: null,
    error: null,
    overLimitSignals: [],
    registration: null,
    ...patch,
  };
}

function renderStatus(value: LicenseStatus) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <LicenseSection serverUrl="http://localhost:5100" statusOverride={value} />
    </ThemeProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  _setLicenseSnapshotForTests({});
});

it.each([
  ['register', status('Unlicensed', { gatewayAllowed: false })],
  ['waiting', status('PendingRegistration', { gatewayAllowed: false,
    registration: { status: 'waitingForEmailConfirmation', email: 'operator@example.com', startedAt: '2026-11-25T12:00:00Z' } })],
] as const)('renders exactly one license key button in phase %s', (_phase, value) => {
  renderStatus(value);
  const buttons = screen.getAllByRole('button', { name: 'I have a license key...' });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  expect(screen.getByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeTruthy();
});

describe('LicenseSection pending registration poll', () => {
  const server = 'http://localhost:5100';
  const pending = (registrationStatus: 'waitingForEmailConfirmation' | 'portalUnreachable' = 'waitingForEmailConfirmation') =>
    status('PendingRegistration', { gatewayAllowed: false,
      registration: { status: registrationStatus, email: '', startedAt: '2026-11-25T12:00:00Z' } });
  const section = (url = server) => <ThemeProvider theme={rvDarkTheme}><LicenseSection serverUrl={url} /></ThemeProvider>;
  const advance = async (ms = 3000) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.connectRestFetch.mockReset();
    _setLicenseSnapshotForTests({ status: pending(), supported: true });
  });

  it.each(['waitingForEmailConfirmation', 'portalUnreachable'] as const)('polls %s every three seconds after settlement, never overlapping', async registrationStatus => {
    _setLicenseSnapshotForTests({ status: pending(registrationStatus), supported: true });
    let resolve!: (response: Response) => void;
    mocks.connectRestFetch.mockReturnValueOnce(new Promise<Response>(r => { resolve = r; }))
      .mockImplementation(() => Promise.resolve(jsonResponse(pending(registrationStatus), 200)));
    render(section());
    await advance(2999);
    expect(mocks.connectRestFetch).not.toHaveBeenCalled();
    await advance(1);
    expect(mocks.connectRestFetch).toHaveBeenCalledExactlyOnceWith(`${server}/license/status`);
    await advance(9000);
    expect(mocks.connectRestFetch).toHaveBeenCalledTimes(1);
    await act(async () => { resolve(jsonResponse(pending(registrationStatus), 200)); });
    await advance(2999);
    expect(mocks.connectRestFetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.connectRestFetch).toHaveBeenCalledTimes(2);
    await advance();
    expect(mocks.connectRestFetch).toHaveBeenCalledTimes(3);
  });

  it('shows the licensed state, fires the reconnect edge once and stops', async () => {
    const reconnect = vi.fn();
    const unsubscribe = onGatewayLicensed(reconnect);
    try {
      mocks.connectRestFetch.mockResolvedValue(jsonResponse(status('LicensedCommunity'), 200));
      render(section());
      await advance();
      expect(screen.getByText('Free - 17 / 20 signals')).toBeTruthy();
      expect(reconnect).toHaveBeenCalledTimes(1);
      await advance(12000);
      expect(mocks.connectRestFetch).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }
  });

  it.each(['expired', 'gone'] as const)('stops when registration is %s', async end => {
    const value = pending();
    value.registration = end === 'gone' ? null : { ...value.registration!, status: 'expired' };
    mocks.connectRestFetch.mockResolvedValue(jsonResponse(value, 200));
    render(section());
    await advance();
    expect(getLicenseSnapshot().status?.registration?.status ?? null).toBe(end === 'gone' ? null : 'expired');
    await advance(12000);
    expect(mocks.connectRestFetch).toHaveBeenCalledTimes(1);
  });

  it('clears the timer on unmount', async () => {
    const view = render(section());
    view.unmount();
    await advance(12000);
    expect(mocks.connectRestFetch).not.toHaveBeenCalled();
  });

  it('clears loading without changing status when an in-flight poll resolves after unmount', async () => {
    let resolve!: (response: Response) => void;
    mocks.connectRestFetch.mockReturnValueOnce(new Promise<Response>(r => { resolve = r; }));
    const view = render(section());
    await advance();
    const snapshot = getLicenseSnapshot();
    expect(snapshot.loading).toBe(true);
    view.unmount();
    await act(async () => { resolve(jsonResponse(status('LicensedCommunity'), 200)); });
    expect(getLicenseSnapshot().loading).toBe(false);
    expect(getLicenseSnapshot().status).toBe(snapshot.status);
    expect(getLicenseSnapshot()).toEqual({ ...snapshot, loading: false });
  });

  it.each(['unmount', 'server change'] as const)('ignores an in-flight answer after %s', async end => {
    let resolve!: (response: Response) => void;
    mocks.connectRestFetch.mockReturnValueOnce(new Promise<Response>(r => { resolve = r; }))
      .mockImplementation(() => Promise.resolve(jsonResponse(pending(), 200)));
    const view = render(section());
    await advance();
    if (end === 'unmount') view.unmount();
    else view.rerender(section('http://new-server:5100'));
    const snapshot = getLicenseSnapshot();
    await act(async () => { resolve(jsonResponse(status('LicensedCommunity'), 200)); });
    expect(getLicenseSnapshot()).toEqual({ ...snapshot, loading: false });
    await advance(12000);
    const urls = mocks.connectRestFetch.mock.calls.map(call => call[0]);
    expect(urls.filter(url => url === `${server}/license/status`)).toHaveLength(1);
    if (end === 'server change') {
      expect(urls.slice(1).length).toBeGreaterThan(0);
      expect(urls.slice(1).every(url => url === 'http://new-server:5100/license/status')).toBe(true);
    } else expect(urls).toHaveLength(1);
  });

  it('never polls with statusOverride even while the store is pending', async () => {
    renderStatus(pending());
    await advance(12000);
    expect(mocks.connectRestFetch).not.toHaveBeenCalled();
  });

  it.each(['', 't***@example.com'])('shows confirmation instructions with email %s', email => {
    renderStatus({ ...pending(), registration: { ...pending().registration!, email } });
    expect(screen.getByText(`We sent you a link to confirm this computer. Click it, then come back here.${email ? ` (${email})` : ''}`)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe(`Check your inbox: ${email}`);
  });
});

describe('LicenseSection', () => {
  it('shows the interface product and every excluded feature', () => {
    renderStatus(status('LicensedLifetime', {
      product: 'connect-interface', maxSignals: 2_147_483_647,
      features: { mcp: false, aiAssistant: false, historian: false, cadImport: false, webHmi: false },
    }));
    expect(screen.getByText('Product: Interface licence')).toBeTruthy();
    for (const feature of ['MCP', 'AI assistant', 'Historian', 'CAD/JT import', 'WEB HMI']) {
      expect(screen.getByText(`${feature} - not included in the interface licence`)).toBeTruthy();
    }
    expect(screen.getByRole('button', { name: 'Deactivate...' })).toBeTruthy();
  });

  it('warns about unknown products while retaining commercial licence actions', () => {
    renderStatus(status('LicensedAnnual', { product: 'unknown', warning: 'LICENSE_PRODUCT_UNKNOWN' }));
    expect(screen.getByText('Product: Unknown licence product')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Product features are restricted');
    expect(document.querySelector('[aria-label="License warning"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate...' }));
    expect(screen.getByText('Deactivate this device')).toBeTruthy();
  });

  it('shows the WEB product without excluding permitted features', () => {
    renderStatus(status('LicensedAnnual', { product: 'web-commercial',
      features: { mcp: true, aiAssistant: true, historian: true, cadImport: true, webHmi: true } }));
    expect(screen.getByText('Product: WEB Commercial')).toBeTruthy();
    expect(screen.queryByText(/not included in the interface licence/)).toBeNull();
  });

  it('adds no product row for a legacy gateway', () => {
    renderStatus(status('LicensedLifetime'));
    expect(screen.queryByText(/Product:/)).toBeNull();
    expect(screen.queryByText(/not included in the interface licence/)).toBeNull();
  });

  it.each([
    ['LicensedAnnual', 'License: Annual - 500 signals', { maxSignals: 500 }],
    ['LicensedLifetime', 'License: Lifetime - Unlimited signals', { maxSignals: 2_147_483_647 }],
    ['LicensedCommunity', 'Free - 17 / 20 signals', {}],
    ['Unlicensed', 'Register free - 20 PLC signals and the AI window. Takes a minute; we send you a confirmation link.', {}],
    ['PendingRegistration', 'Check your inbox: t***@example.com', {
      registration: { status: 'waitingForEmailConfirmation', email: 't***@example.com', startedAt: new Date().toISOString() },
    }],
  ] as const)('renders %s with operator-facing status', (stateName, label, patch) => {
    const view = renderStatus(status(stateName, patch));
    expect(screen.getByText(label)).toBeTruthy();
    if (stateName === 'PendingRegistration') expect(screen.getByRole('status')).toBeTruthy();
    else if (stateName === 'Unlicensed') expect(screen.getByTestId('register-connect-card')).toBeTruthy();
    else expect(view.container.querySelector('svg')).toBeTruthy();
  });

  it('shows the masked license key and a deactivate action for commercial licenses', () => {
    renderStatus(status('LicensedLifetime', {
      maxSignals: 2_147_483_647,
      licenseKeyMasked: 'LIC-****-****-CCCC',
    }));
    expect(screen.getByText('LIC-****-****-CCCC')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate...' }));
    expect(screen.getByRole('dialog', { name: 'realvirtual CONNECT license' })).toBeTruthy();
    expect(screen.getByText('Deactivate this device')).toBeTruthy();
    const deactivate = screen.getByRole('button', { name: 'Deactivate license' }) as HTMLButtonElement;
    expect(deactivate.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('License key'), { target: { value: 'LIC-AAAA-BBBB-CCCC' } });
    expect((screen.getByRole('button', { name: 'Deactivate license' }) as HTMLButtonElement).disabled).toBe(false);
    // The registration/activation sections are replaced by the deactivate section when licensed.
    expect(screen.queryByText('Start free with 20 signals')).toBeNull();
  });

  it('colors the tier icon green for commercial and amber for free licenses', () => {
    const commercial = renderStatus(status('LicensedAnnual', { maxSignals: 500 }));
    const commercialIcon = commercial.container.querySelector('svg') as SVGElement;
    expect(getComputedStyle(commercialIcon).color).toBe('rgb(102, 187, 106)');
    cleanup();
    const free = renderStatus(status('LicensedCommunity'));
    const freeIcon = free.container.querySelector('svg') as SVGElement;
    expect(getComputedStyle(freeIcon).color).toBe('rgb(255, 167, 38)');
  });

  it('renders annual-expiry degradation without migration copy', () => {
    renderStatus(status('Degraded', {
      error: 'LICENSE_TOKEN_EXPIRED',
    }));
    expect(screen.getByText('License degraded - Token expired')).toBeTruthy();
    expect(screen.queryByText(/Migration grace/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Activate license...' })).toBeTruthy();
  });

  it('renders the inviting registration copy for an unlicensed gateway', () => {
    renderStatus(status('Unlicensed', { gatewayAllowed: false, maxSignals: 0 }));
    expect(screen.queryByText('License required')).toBeNull();
    expect(screen.getByTestId('register-connect-card')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Register free' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'I have a license key...' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Activate license...' })).toBeNull();
  });

  it('offers the activation dialog from the free license state', () => {
    renderStatus(status('LicensedCommunity'));
    expect(screen.getByText('Free - 17 / 20 signals')).toBeTruthy();
    expect(screen.queryByTestId('register-connect-card')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Enter license key...' }));
    expect(screen.getByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeTruthy();
  });

  it('shows the license terms notice with a link in the activation dialog', () => {
    renderStatus(status('Unlicensed'));
    fireEvent.click(screen.getByRole('button', { name: 'I have a license key...' }));
    const link = screen.getByRole('link', { name: 'realvirtual license terms' }) as HTMLAnchorElement;
    expect(link.href).toBe('https://realvirtual.io/en/terms/');
    expect(link.target).toBe('_blank');
  });

  it('shows an unchecked product-updates consent checkbox in the registration card', () => {
    renderStatus(status('Unlicensed'));
    const checkbox = screen.getByRole('checkbox', {
      name: /product updates and news/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
  });

  it('shows the privacy policy link in the activation dialog', () => {
    renderStatus(status('Unlicensed'));
    fireEvent.click(screen.getByRole('button', { name: 'I have a license key...' }));
    const link = screen.getByRole('link', { name: 'privacy policy' }) as HTMLAnchorElement;
    expect(link.href).toBe('https://realvirtual.io/en/privacy/');
    expect(link.target).toBe('_blank');
  });
});

function jsonResponse(body: unknown, status = 400): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const SEAT_IN_USE = {
  error: 'LICENSE_ACTIVATION_SEAT_IN_USE',
  code: 'LICENSE_ACTIVATION_SEAT_IN_USE',
  devices: [{ hostname: 'PC-HALLE3', activatedAt: '2026-09-14' }],
  portalUrl: 'https://portal.realvirtual.io/licenses',
};
const GENERIC = { error: 'LICENSE_ACTIVATION_REJECTED', code: 'LICENSE_ACTIVATION_REJECTED' };

function openActivation() {
  renderStatus(status('Unlicensed'));
  fireEvent.click(screen.getByRole('button', { name: 'I have a license key...' }));
  fireEvent.change(screen.getByLabelText('License key'), { target: { value: 'LIC-AAAA-BBBB-CCCC' } });
}

async function activate(response: Response) {
  mocks.connectRestFetch.mockResolvedValueOnce(response);
  fireEvent.click(screen.getByRole('button', { name: 'Activate license' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Activate license' }) as HTMLButtonElement).disabled).toBe(false));
}

describe('LicenseSection rejection links', () => {
  beforeEach(() => {
    mocks.connectRestFetch.mockReset();
    mocks.connectRestFetch.mockResolvedValue(new Response(null, { status: 404 }));
  });

  it('shows portal and docs links when the seat is in use', async () => {
    openActivation();
    await activate(jsonResponse(SEAT_IN_USE));
    expect(screen.getByText(/This license is active on PC-HALLE3 \(since 2026-09-14\)/)).toBeTruthy();
    const portal = screen.getByRole('link', { name: 'Open customer portal' }) as HTMLAnchorElement;
    expect(portal.href).toBe('https://portal.realvirtual.io/licenses');
    const docs = screen.getByRole('link', { name: 'How to move a license' }) as HTMLAnchorElement;
    expect(docs.href).toBe('https://realvirtual.io/doc/web/connect/getting-started/licensing/#moving-a-seat-to-another-machine');
    expect(screen.getByRole('link', { name: 'info@realvirtual.io' })).toBeTruthy();
  });

  it('renders the hostname as text, never as markup', async () => {
    openActivation();
    await activate(jsonResponse({ ...SEAT_IN_USE, devices: [{ hostname: '<img src=x onerror=alert(1)>' }] }));
    expect(screen.getByRole('dialog').querySelector('img')).toBeNull();
    expect(screen.getByText(/<img src=x onerror=alert\(1\)>/)).toBeTruthy();
  });

  it('shows no links for a generic rejection', async () => {
    openActivation();
    await activate(jsonResponse(GENERIC));
    expect(screen.getByText('The license key was not accepted. Check the key for typing errors.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open customer portal' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'How to move a license' })).toBeNull();
  });

  it('clears links on next action, success and reset', async () => {
    openActivation();
    await activate(jsonResponse(SEAT_IN_USE));
    expect(screen.getByRole('link', { name: 'How to move a license' })).toBeTruthy();

    await activate(jsonResponse(GENERIC));
    expect(screen.queryByRole('link', { name: 'How to move a license' })).toBeNull();

    await activate(jsonResponse(SEAT_IN_USE));
    expect(screen.getByRole('link', { name: 'How to move a license' })).toBeTruthy();
    await activate(new Response(null, { status: 200 }));
    expect(screen.queryByRole('link', { name: 'How to move a license' })).toBeNull();

    await activate(jsonResponse(SEAT_IN_USE));
    expect(screen.getByRole('link', { name: 'How to move a license' })).toBeTruthy();
    // plan-2578 W4: the dialog's text button, not the RvDialog X (also named "Close").
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).find(b => b.textContent === 'Close')!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'I have a license key...' }));
    expect(screen.queryByRole('link', { name: 'How to move a license' })).toBeNull();
  });

  it('shows the deactivation limit message with links', async () => {
    renderStatus(status('LicensedAnnual', { maxSignals: 500, licenseKeyMasked: 'LIC-****-****-CCCC' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate...' }));
    fireEvent.change(screen.getByLabelText('License key'), { target: { value: 'LIC-AAAA-BBBB-CCCC' } });
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({
      error: 'LICENSE_DEACTIVATION_SEAT_CHANGE_LIMIT',
      code: 'LICENSE_DEACTIVATION_SEAT_CHANGE_LIMIT',
      portalUrl: 'https://portal.realvirtual.io/licenses',
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate license' }));
    await waitFor(() => expect(screen.getByText(/seat-change limit of this license is reached/)).toBeTruthy());
    expect(screen.getByRole('link', { name: 'Open customer portal' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'How to move a license' })).toBeTruthy();
  });
});
