// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ connectRestFetch: vi.fn() }));
vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: mocks.connectRestFetch,
}));

import {
  _setLicenseSnapshotForTests,
  activateCommercialLicense,
  clearLicenseAction,
  clearLicenseStatus,
  deactivateLicense,
  fetchLicenseStatus,
  getLicenseSnapshot,
  registerCommunityLicense,
  mapLicenseStatus,
  type LicenseState,
  type LicenseStatus,
} from '../src/core/hmi/license-store';
import { canUseStartMode, getStartModeDenial, selectCanUseStartMode } from '../src/core/hmi/license-start-mode';
import { activationErrorMessage, deactivationErrorMessage, deriveLicensePresentation, LICENSE_MOVE_DOCS_URL } from '../src/core/hmi/license-presentation';

function status(state: LicenseState, patch: Partial<LicenseStatus> = {}): LicenseStatus {
  return {
    state,
    gatewayAllowed: true,
    maxSignals: 20,
    admittedSignals: 17,
    effectiveNow: '2026-07-19T12:00:00Z',
    licenseType: null,
    licenseId: null,
    error: null,
    overLimitSignals: [],
    registration: null,
    ...patch,
  };
}

describe('license-store state derivation', () => {
  const restricted = { mcp: false, aiAssistant: false, historian: false, cadImport: false, webHmi: false };

  it('maps product permissions and warning alongside the existing status fields', () => {
    const mapped = mapLicenseStatus({ ...status('LicensedLifetime'), product: 'connect-interface', features: restricted });
    expect(mapped?.product).toBe('connect-interface');
    expect(mapped?.features).toEqual(restricted);
    expect(deriveLicensePresentation(mapped!).productLabel).toBe('Interface licence');
    expect(deriveLicensePresentation(status('LicensedAnnual', { product: 'web-commercial' })).productLabel)
      .toBe('WEB Commercial');
    const unknown = mapLicenseStatus({ ...status('LicensedAnnual'), product: 'unknown', features: restricted,
      warning: 'LICENSE_PRODUCT_UNKNOWN' });
    expect(unknown?.warning).toBe('LICENSE_PRODUCT_UNKNOWN');
    expect(deriveLicensePresentation(unknown!)).toMatchObject({ kind: 'warning', productLabel: 'Unknown licence product' });
  });

  it.each([undefined, null, '', 42, 'Connect-Interface', 'foo', {}])('ignores malformed product %s', product => {
    const mapped = mapLicenseStatus({ ...status('LicensedLifetime'), product, warning: 42 });
    expect(mapped?.product).toBeNull();
    expect(mapped?.warning).toBeNull();
  });

  it.each([null, {}, [], { ...restricted, mcp: 'false' }, { ...restricted, historian: null }])(
    'ignores malformed permissions %s', features => {
      expect(mapLicenseStatus({ ...status('LicensedLifetime'), features })?.features).toBeNull();
    },
  );

  it('keeps older gateways without product fields visually unchanged', () => {
    const legacy = mapLicenseStatus(status('LicensedLifetime'))!;
    expect(legacy.product).toBeNull();
    expect(legacy.features).toBeNull();
    expect(deriveLicensePresentation(legacy).productLabel).toBeUndefined();
    expect(deriveLicensePresentation(legacy).label).toBe('License: Lifetime - 20 signals');
  });

  it.each([
    ['Unlicensed', 'License required'],
    ['PendingRegistration', 'License: Waiting for confirmation'],
    ['LicensedCommunity', 'Free - 17 / 20 signals'],
    ['LicensedAnnual', 'License: Annual - 20 signals'],
    ['LicensedLifetime', 'License: Lifetime - 20 signals'],
    ['Degraded', 'License degraded - License registration is required'],
  ] satisfies Array<[LicenseState, string]>)('derives %s', (stateName, label) => {
    expect(deriveLicensePresentation(status(stateName)).label).toBe(label);
  });

  it('keeps annual expiry degradation separate from the unlicensed state', () => {
    const result = deriveLicensePresentation(status('Degraded', { error: 'LICENSE_TOKEN_EXPIRED' }));
    expect(result.label).toBe('License degraded - Token expired');
    expect(result.detail).toBeUndefined();
    expect(deriveLicensePresentation(status('Unlicensed'))).toMatchObject({
      label: 'License required',
      detail: 'Register free for 20 PLC signals - or activate a license key.',
      actionLabel: 'I have a license key...',
    });
  });

  it('offers the quiet activation entry point for the free license', () => {
    expect(deriveLicensePresentation(status('LicensedCommunity')).actionLabel)
      .toBe('Enter license key...');
  });

  it.each([
    'waitingForEmailConfirmation',
    'portalUnreachable',
    'expired',
  ] as const)('maps registration object state %s', (registrationState) => {
    const mapped = mapLicenseStatus({
      ...status('PendingRegistration'),
      registration: {
        status: registrationState,
        email: 't***@example.com',
        startedAt: '2026-07-19T12:00:00Z',
        error: registrationState === 'portalUnreachable' ? 'PORTAL_UNREACHABLE' : null,
      },
    });
    expect(mapped?.registration).toEqual({
      status: registrationState,
      email: 't***@example.com',
      startedAt: '2026-07-19T12:00:00Z',
      error: registrationState === 'portalUnreachable' ? 'PORTAL_UNREACHABLE' : null,
    });
  });
});

function jsonResponse(body: unknown, status = 400): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const URL_A = 'http://localhost:5100';
const PORTAL = 'https://portal.realvirtual.io/licenses';
const LIMIT_TEXT = 'The seat-change limit of this license is reached. Contact info@realvirtual.io.';
const COLLECTIVE_TEXT = 'All seats of this license are in use. Deactivate one computer or release it in the customer portal.';

const SEAT_IN_USE = {
  error: 'LICENSE_ACTIVATION_SEAT_IN_USE',
  code: 'LICENSE_ACTIVATION_SEAT_IN_USE',
  devices: [{ hostname: 'PC-HALLE3', activatedAt: '2026-09-14' }],
  portalUrl: PORTAL,
};

describe('license activation rejection messages', () => {
  beforeEach(() => {
    mocks.connectRestFetch.mockReset();
    _setLicenseSnapshotForTests({});
  });

  it('activationErrorMessage maps each code', () => {
    expect(activationErrorMessage('LICENSE_ACTIVATION_SEAT_IN_USE', {
      devices: [{ hostname: 'PC-HALLE3', activatedAt: '2026-09-14' }],
    })).toBe('This license is active on PC-HALLE3 (since 2026-09-14). Deactivate it there or release it in the customer portal.');
    expect(activationErrorMessage('LICENSE_ACTIVATION_SEAT_IN_USE', { devices: [] })).toBe(COLLECTIVE_TEXT);
    expect(activationErrorMessage('LICENSE_ACTIVATION_SEAT_IN_USE', {
      devices: [{ hostname: 'A' }, { hostname: 'B' }],
    })).toBe(COLLECTIVE_TEXT);
    expect(activationErrorMessage('LICENSE_ACTIVATION_SEAT_CHANGE_LIMIT')).toBe(LIMIT_TEXT);
    expect(activationErrorMessage('LICENSE_ACTIVATION_LICENSE_INACTIVE'))
      .toBe('This license is not active. Contact info@realvirtual.io.');
    expect(activationErrorMessage('LICENSE_ACTIVATION_REJECTED'))
      .toBe('The license key was not accepted. Check the key for typing errors.');
  });

  it('falls back to humanizeReason without detail', () => {
    expect(activationErrorMessage('LICENSE_SOMETHING_NEW')).toBe('Something new');
    expect(activationErrorMessage(undefined, { fallback: 'CONNECT returned HTTP 500' })).toBe('CONNECT returned HTTP 500');
    expect(deactivationErrorMessage('LICENSE_DEACTIVATION_REJECTED')).toBe('Deactivation rejected');
  });

  it('deactivation limit message', () => {
    expect(deactivationErrorMessage('LICENSE_DEACTIVATION_SEAT_CHANGE_LIMIT')).toBe(LIMIT_TEXT);
  });

  it('stores the seat-in-use message and both links', async () => {
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse(SEAT_IN_USE));
    expect(await activateCommercialLicense(URL_A, 'LIC-AAAA-BBBB-CCCC')).toBe(false);
    const snapshot = getLicenseSnapshot();
    expect(snapshot.action).toBe('error');
    expect(snapshot.actionMessage).toContain('PC-HALLE3 (since 2026-09-14)');
    expect(snapshot.actionLinks).toEqual([
      { label: 'Open customer portal', href: PORTAL },
      { label: 'How to move a license', href: LICENSE_MOVE_DOCS_URL },
    ]);
  });

  it('keeps hostnames as plain text and drops unsafe ones', async () => {
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({
      ...SEAT_IN_USE, devices: [{ hostname: '<b>PC</b>', activatedAt: '2026-09-14' }],
    }));
    await activateCommercialLicense(URL_A, 'k');
    expect(getLicenseSnapshot().actionMessage).toContain('<b>PC</b>');
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({
      ...SEAT_IN_USE, devices: [{ hostname: 'PC\u0007X', activatedAt: '2026-09-14' }],
    }));
    await activateCommercialLicense(URL_A, 'k');
    expect(getLicenseSnapshot().actionMessage).toBe(COLLECTIVE_TEXT);
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({
      ...SEAT_IN_USE, devices: [{ hostname: 'x'.repeat(64) }],
    }));
    await activateCommercialLicense(URL_A, 'k');
    expect(getLicenseSnapshot().actionMessage).toBe(COLLECTIVE_TEXT);
  });

  it('works against an older CONNECT without devices and portalUrl', async () => {
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({
      error: 'LICENSE_ACTIVATION_SEAT_IN_USE', code: 'LICENSE_ACTIVATION_SEAT_IN_USE',
    }));
    await activateCommercialLicense(URL_A, 'k');
    expect(getLicenseSnapshot().actionMessage).toBe(COLLECTIVE_TEXT);
    expect(getLicenseSnapshot().actionLinks).toEqual([{ label: 'How to move a license', href: LICENSE_MOVE_DOCS_URL }]);
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({ error: 'LICENSE_SOMETHING_NEW' }));
    await activateCommercialLicense(URL_A, 'k');
    expect(getLicenseSnapshot().actionMessage).toBe('Something new');
    expect(getLicenseSnapshot().actionLinks).toEqual([]);
  });

  it('ignores a non-https portalUrl', async () => {
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({ ...SEAT_IN_USE, portalUrl: 'javascript:alert(1)' }));
    await activateCommercialLicense(URL_A, 'k');
    expect(getLicenseSnapshot().actionLinks).toEqual([{ label: 'How to move a license', href: LICENSE_MOVE_DOCS_URL }]);
  });

  it('clears links on next action, success and reset', async () => {
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse(SEAT_IN_USE));
    await activateCommercialLicense(URL_A, 'k');
    expect(getLicenseSnapshot().actionLinks).toHaveLength(2);
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({
      error: 'LICENSE_ACTIVATION_REJECTED', code: 'LICENSE_ACTIVATION_REJECTED',
    }));
    await activateCommercialLicense(URL_A, 'k');
    expect(getLicenseSnapshot().actionLinks).toEqual([]);
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse(SEAT_IN_USE));
    await activateCommercialLicense(URL_A, 'k');
    mocks.connectRestFetch
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await activateCommercialLicense(URL_A, 'k')).toBe(true);
    expect(getLicenseSnapshot().actionLinks).toEqual([]);
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse(SEAT_IN_USE));
    await activateCommercialLicense(URL_A, 'k');
    clearLicenseAction();
    expect(getLicenseSnapshot().actionLinks).toEqual([]);
  });

  it('maps the deactivation limit to message and links', async () => {
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse({
      error: 'LICENSE_DEACTIVATION_SEAT_CHANGE_LIMIT',
      code: 'LICENSE_DEACTIVATION_SEAT_CHANGE_LIMIT',
      portalUrl: PORTAL,
    }));
    expect(await deactivateLicense(URL_A, 'k')).toBe(false);
    expect(getLicenseSnapshot().actionMessage).toBe(LIMIT_TEXT);
    expect(getLicenseSnapshot().actionLinks).toHaveLength(2);
  });

  it('late response after gateway switch is ignored', async () => {
    let resolve: (response: Response) => void = () => {};
    mocks.connectRestFetch.mockReturnValueOnce(new Promise<Response>((r) => { resolve = r; }));
    const pending = activateCommercialLicense('http://old-gateway:5100', 'k');
    clearLicenseStatus(); // gateway switch
    const afterSwitch = getLicenseSnapshot();
    resolve(jsonResponse(SEAT_IN_USE));
    expect(await pending).toBe(false);
    expect(getLicenseSnapshot()).toEqual(afterSwitch);
    expect(getLicenseSnapshot().actionMessage).toBe('');
    expect(getLicenseSnapshot().actionLinks).toEqual([]);
  });
});

function statusBody(licenseId: string): Record<string, unknown> {
  return {
    state: 'LicensedAnnual', gatewayAllowed: true, maxSignals: 100, admittedSignals: 3,
    effectiveNow: '2026-07-19T12:00:00Z', licenseId, overLimitSignals: [],
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('license-store stale answers', () => {
  beforeEach(() => {
    mocks.connectRestFetch.mockReset();
    _setLicenseSnapshotForTests({});
  });

  const actions: Array<[string, (url: string) => Promise<boolean>]> = [
    ['register', (url) => registerCommunityLicense(url, 'a@b.c')],
    ['activate', (url) => activateCommercialLicense(url, 'k')],
    ['deactivate', (url) => deactivateLicense(url, 'k')],
  ];

  it('a late status body after a gateway switch does not overwrite the store', async () => {
    const body = deferred<unknown>();
    mocks.connectRestFetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => body.promise });
    const pending = fetchLicenseStatus('http://old-gateway:5100');
    await Promise.resolve();
    clearLicenseStatus();
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse(statusBody('NEW'), 200));
    await fetchLicenseStatus('http://new-gateway:5100');
    body.resolve(statusBody('OLD'));
    await pending;
    expect(getLicenseSnapshot().status?.licenseId).toBe('NEW');
  });

  it.each(actions)('%s: the follow-up status fetch ignores a late body after a gateway switch', async (_n, run) => {
    const body = deferred<unknown>();
    mocks.connectRestFetch
      .mockResolvedValueOnce(jsonResponse({}, 200))
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => body.promise });
    const pending = run('http://old-gateway:5100');
    await vi.waitFor(() => expect(mocks.connectRestFetch).toHaveBeenCalledTimes(2));
    clearLicenseStatus();
    mocks.connectRestFetch.mockResolvedValueOnce(jsonResponse(statusBody('NEW'), 200));
    await fetchLicenseStatus('http://new-gateway:5100');
    body.resolve(statusBody('OLD'));
    await pending;
    expect(getLicenseSnapshot().status?.licenseId).toBe('NEW');
  });

  it('a dialog reset drops the late error answer including its links', async () => {
    const response = deferred<Response>();
    mocks.connectRestFetch.mockReturnValueOnce(response.promise);
    const pending = activateCommercialLicense(URL_A, 'k');
    clearLicenseAction();
    response.resolve(jsonResponse(SEAT_IN_USE));
    expect(await pending).toBe(false);
    const snapshot = getLicenseSnapshot();
    expect(snapshot.action).toBe('idle');
    expect(snapshot.actionMessage).toBe('');
    expect(snapshot.actionLinks).toEqual([]);
  });

  it.each(actions)('%s: after a dialog reset a late success writes no message but reloads the status', async (_n, run) => {
    const response = deferred<Response>();
    mocks.connectRestFetch
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(jsonResponse(statusBody('FRESH'), 200));
    const pending = run(URL_A);
    clearLicenseAction();
    response.resolve(jsonResponse({}, 200));
    expect(await pending).toBe(true);
    const snapshot = getLicenseSnapshot();
    expect(snapshot.action).toBe('idle');
    expect(snapshot.actionMessage).toBe('');
    expect(snapshot.actionLinks).toEqual([]);
    expect(mocks.connectRestFetch).toHaveBeenCalledTimes(2);
    expect(snapshot.status?.licenseId).toBe('FRESH');
  });
});

describe('CONNECT start-mode eligibility (plan-2558)', () => {
  it.each([
    [null, false],
    [status('LicensedCommunity'), false],
    [status('LicensedAnnual', { product: 'web-commercial' }), true],
    [status('LicensedLifetime', { product: 'web-commercial' }), true],
    [status('LicensedAnnual', { product: 'connect-interface' }), false],
    [status('Degraded', { product: 'web-commercial', gatewayAllowed: false }), false],
    [status('Unlicensed', { product: 'web-commercial', gatewayAllowed: false }), false],
    [status('LicensedAnnual', { product: 'unknown' }), false],
  ] as const)('evaluates license %j', (license, allowed) => {
    expect(canUseStartMode('gateway', license)).toBe(true);
    expect(canUseStartMode('user', license)).toBe(allowed);
    expect(canUseStartMode('developer', license)).toBe(false);
  });
  it('K6: an expired commercial license keeps an installed user build, nothing new', () => {
    const expired = status('Degraded', { product: 'web-commercial' });
    expect(getStartModeDenial('user', expired)).toBe('license-expired');
    expect(getStartModeDenial('developer', expired, { userBuildInstalled: true })).toBe('license-expired');
    expect(canUseStartMode('user', expired, { userBuildInstalled: true })).toBe(true);
    expect(canUseStartMode('gateway', expired)).toBe(true);
    expect(getStartModeDenial('user', status('LicensedAnnual', { product: 'connect-interface' }), { userBuildInstalled: true }))
      .toBe('no-web-hmi');
    expect(getStartModeDenial('user', status('LicensedCommunity'), { userBuildInstalled: true })).toBe('commercial-required');
  });
  it('explains Phase 4 and selects the store status', () => {
    const license = status('LicensedAnnual', { product: 'web-commercial' });
    expect(getStartModeDenial('developer', license)).toBe('phase-4-required');
    _setLicenseSnapshotForTests({ status: license });
    expect(selectCanUseStartMode('user')).toBe(true);
  });
});
