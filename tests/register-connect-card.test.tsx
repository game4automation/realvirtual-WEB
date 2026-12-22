// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RegisterConnectCard } from '../src/core/hmi/RegisterConnectCard';
import { LicenseSection } from '../src/core/hmi/LicenseSection';
import { ConnectOptionsWindow } from '../src/core/hmi/ConnectOptionsWindow';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { _store } from '../src/core/hmi/connect-state';
import { AiSetupChecklist } from '../src/core/hmi/AiSetupChecklist';
import * as licenses from '../src/core/hmi/license-store';
import { deriveRegisterConnectPresentation } from '../src/core/hmi/license-presentation';

const rest = vi.hoisted(() => vi.fn());
vi.mock('../src/core/hmi/connect-rest', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-rest')>(), connectRestFetch: rest,
}));
const server = 'http://localhost:5100';
const status = (state: licenses.LicenseState, registration?: licenses.LicenseRegistrationStatus): licenses.LicenseStatus => ({
  state, gatewayAllowed: state === 'LicensedCommunity', maxSignals: 20, admittedSignals: 3,
  effectiveNow: '', overLimitSignals: [], registration,
});
const waiting = { status: 'waitingForEmailConfirmation', email: 'operator@example.com', startedAt: '' } as const;
const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });

function expectRegistrationRequest(productUpdatesConsent: boolean) {
  const requests = rest.mock.calls.filter(([url]) => url === `${server}/license/register`);
  expect(requests).toHaveLength(1);
  expect(requests[0][1]).toMatchObject({ method: 'POST' });
  expect(JSON.parse(String(requests[0][1].body))).toEqual({
    email: waiting.email, termsVersion: licenses.LICENSE_TERMS_VERSION, productUpdatesConsent,
  });
}
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); rest.mockReset(); licenses.clearLicenseStatus(); });

describe('one CONNECT registration presentation', () => {
  it.each([
    [status('Unlicensed'), 'register'],
    [status('PendingRegistration', waiting), 'waiting'],
    [status('Unlicensed', { ...waiting, status: 'portalUnreachable' }), 'waiting'],
    [status('PendingRegistration', { ...waiting, status: 'expired' }), 'register'],
    [status('LicensedCommunity', waiting), 'done'],
    [status('LicensedAnnual'), 'done'],
    [status('LicensedLifetime'), 'done'],
    [status('Degraded'), 'unavailable'],
    [null, 'unknown'],
  ] as const)('derives %j as %s', (value, phase) => {
    expect(deriveRegisterConnectPresentation(value).phase).toBe(phase);
    expect(deriveRegisterConnectPresentation(value)).toMatchObject(licenses.deriveConnectRegistrationState(value));
  });
});

describe('RegisterConnectCard', () => {
  it('opens the existing activation dialog inside LicenseSection', () => {
    render(<LicenseSection serverUrl={server} statusOverride={status('Unlicensed')} />);
    fireEvent.click(screen.getByRole('button', { name: 'I have a license key...' }));
    expect(screen.getByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeTruthy();
  });

  it('consumes activation once across rerender and options reopen', async () => {
    licenses._setLicenseSnapshotForTests({ status: status('Unlicensed'), supported: true });
    const previous = _store.getSnapshot().state;
    _store.set({ state: 'error' });
    const props = { section: 'license' as const, openRequest: 1, activate: true, onClose: vi.fn(), onProfileSwitched: vi.fn() };
    const view = render(<ConnectOptionsWindow {...props} open />);
    expect(screen.getByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeNull());
    view.rerender(<ConnectOptionsWindow {...props} open />);
    expect(screen.queryByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeNull();
    view.rerender(<ConnectOptionsWindow {...props} open={false} />);
    view.rerender(<ConnectOptionsWindow {...props} open />);
    expect(screen.queryByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeNull();
    view.rerender(<ConnectOptionsWindow {...props} open openRequest={2} />);
    expect(screen.getByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeTruthy();
    _store.set({ state: previous });
  });

  it('dispatches activation from the shared AI checklist host', () => {
    licenses._setLicenseSnapshotForTests({ status: status('Unlicensed'), supported: true });
    const viewer = {} as RVViewer;
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { opened: true } });
    render(<RVViewerProvider value={viewer}><AiSetupChecklist rows={[{ id: 'registration', group: 'tab',
      state: 'missing', title: 'CONNECT is not registered', registrationAction: 'register' }]} /></RVViewerProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'I have a license key...' }));
    expect(execute).toHaveBeenCalledWith('connect.openPanel', { section: 'license', activate: true }, { origin: 'ui', viewer });
  });

  it('shows the key link only in register, not waiting or done', () => {
    const view = render(<RegisterConnectCard serverUrl={server} statusOverride={status('Unlicensed')} />);
    expect(screen.getByRole('button', { name: 'I have a license key...' })).toBeTruthy();
    view.rerender(<RegisterConnectCard serverUrl={server} statusOverride={status('PendingRegistration', waiting)} />);
    expect(screen.queryByRole('button', { name: 'I have a license key...' })).toBeNull();
    view.rerender(<RegisterConnectCard serverUrl={server} statusOverride={status('LicensedCommunity')} />);
    expect(screen.queryByRole('button', { name: 'I have a license key...' })).toBeNull();
  });
  it.each([
    ['unknown', null],
    ['unlicensed', status('Unlicensed')],
    ['expired unlicensed', status('Unlicensed', { ...waiting, status: 'expired' })],
    ['expired', status('PendingRegistration', { ...waiting, status: 'expired' })],
  ] as const)('shows the legal notice for the %s registration form', (_name, value) => {
    render(<RegisterConnectCard serverUrl={server} statusOverride={value} />);
    expect(screen.getByRole('button', { name: 'Register free' })).toBeTruthy();
    const terms = screen.getByRole('link', { name: 'license terms' });
    const privacy = screen.getByRole('link', { name: 'privacy policy' });
    expect(terms).toHaveAttribute('href', 'https://realvirtual.io/en/terms/');
    expect(privacy).toHaveAttribute('href', 'https://realvirtual.io/en/privacy/');
    for (const link of [terms, privacy]) {
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(terms.parentElement).toHaveTextContent('By registering you agree to the realvirtual license terms. See our privacy policy for how we handle your email.');
    expect(Array.from(screen.getByTestId('register-connect-card').querySelectorAll('[target="_blank"]'),
      link => link.getAttribute('href'))).toEqual([licenses.LICENSE_TERMS_URL, licenses.PRIVACY_POLICY_URL]);
  });

  it.each(['registering', 'activating', 'deactivating'] as const)('keeps legal links visible while %s', action => {
    licenses._setLicenseSnapshotForTests({ status: status('Unlicensed'), supported: true, action });
    render(<RegisterConnectCard serverUrl={server} />);
    expect(screen.getByRole('button', { name: action === 'registering' ? 'Sending...' : 'Register free' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'license terms' })).toHaveAttribute('href', licenses.LICENSE_TERMS_URL);
    expect(screen.getByRole('link', { name: 'privacy policy' })).toHaveAttribute('href', licenses.PRIVACY_POLICY_URL);
  });

  it('keeps the AI row mounted for done, then folds it into the connected summary', async () => {
    vi.useFakeTimers();
    licenses._setLicenseSnapshotForTests({ status: status('PendingRegistration', waiting), supported: true });
    const connected = { mcpUrl: `${server}/mcp` };
    const view = render(<AiSetupChecklist connected={connected} rows={[{ id: 'registration', group: 'tab',
      state: 'missing', title: 'CONNECT is not registered', registrationAction: 'register' }]} />);
    await act(async () => {
      licenses._setLicenseSnapshotForTests({ status: status('LicensedCommunity'), supported: true });
      view.rerender(<AiSetupChecklist connected={connected} rows={[{ id: 'registration', group: 'tab',
        state: 'ok', title: 'CONNECT is registered' }]} />);
    });
    expect(screen.getByRole('status').textContent).toContain('CONNECT is registered');
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(view.container.querySelector('[data-rv-ai-setup-row="registration"]')).toBeNull();
    expect(view.container.querySelector('[data-rv-ai-setup="connected"]')).toBeTruthy();
  });

  it('registers once, displays the address, polls to done and dismisses the call to action', async () => {
    vi.useFakeTimers();
    licenses._setLicenseSnapshotForTests({ status: status('Unlicensed'), supported: true });
    const open = vi.spyOn(window, 'open');
    rest.mockResolvedValueOnce(json({})).mockResolvedValueOnce(json(status('PendingRegistration', waiting)))
      .mockResolvedValueOnce(json(status('LicensedCommunity')));
    const view = render(<RegisterConnectCard serverUrl={server} />);
    const button = screen.getByRole('button', { name: 'Register free' });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: 'invalid' } });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: waiting.email } });
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expectRegistrationRequest(false);
    expect(screen.getByText(`Check your inbox: ${waiting.email}`)).toBeTruthy();
    expect(screen.getByText(/We sent you a link to confirm this computer/)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByRole('status').textContent).toContain('CONNECT is registered');
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(view.container.querySelector('[data-testid="register-connect-card"]')).toBeNull();
    expect(view.container.querySelector('a[target="_blank"]')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expectRegistrationRequest(false);
  });

  it.each(['message', 'error', 'both'])('shows the server %s unchanged and allows retry', async field => {
    licenses._setLicenseSnapshotForTests({ status: status('Unlicensed'), supported: true });
    rest.mockResolvedValue(json(field === 'both'
      ? { error: 'LICENSE_REGISTRATION_REJECTED', message: 'Please use your WORK email.' }
      : { [field]: 'Please use your WORK email.' }, 400));
    render(<RegisterConnectCard serverUrl={server} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: waiting.email } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Register free' })); });
    expect(screen.getByRole('alert').textContent).toBe('Please use your WORK email.');
    expect(screen.getByRole('button', { name: 'Register free' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'license terms' })).toHaveAttribute('href', licenses.LICENSE_TERMS_URL);
    expect(screen.getByRole('link', { name: 'privacy policy' })).toHaveAttribute('href', licenses.PRIVACY_POLICY_URL);
  });

  it('shares one poll across open cards and keeps it while either host is mounted', async () => {
    vi.useFakeTimers();
    licenses._setLicenseSnapshotForTests({ status: status('PendingRegistration', waiting), supported: true });
    rest.mockImplementation(async () => json(status('PendingRegistration', waiting)));
    const first = render(<RegisterConnectCard serverUrl={server} />);
    const second = render(<RegisterConnectCard serverUrl={server} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(rest).toHaveBeenCalledExactlyOnceWith(`${server}/license/status`);
    first.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(rest).toHaveBeenCalledTimes(2);
    second.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    expect(rest).toHaveBeenCalledTimes(2);
  });

  it('keeps optional product updates off until the user opts in', async () => {
    licenses._setLicenseSnapshotForTests({ status: status('Unlicensed'), supported: true });
    rest.mockResolvedValueOnce(json({})).mockResolvedValueOnce(json(status('PendingRegistration', waiting)));
    render(<RegisterConnectCard serverUrl={server} />);
    const checkbox = screen.getByRole('checkbox', { name: /product updates and news/ });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), { target: { value: waiting.email } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Register free' })); });
    expectRegistrationRequest(true);
    expect(screen.getByText(`Check your inbox: ${waiting.email}`)).toBeTruthy();
  });
});
