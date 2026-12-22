// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { needsTermsForAction, requireTermsForAction } from './usage-gate';
import type { ConnectWriteSeats } from './connect-write-seat';
import { createStore } from './create-store';
import { connectRestFetch } from './connect-rest';

export type LicenseState =
  | 'Unlicensed'
  | 'PendingRegistration'
  | 'LicensedCommunity'
  | 'LicensedAnnual'
  | 'LicensedLifetime'
  | 'Degraded';

export type LicenseRegistrationState =
  | 'waitingForEmailConfirmation'
  | 'portalUnreachable'
  | 'expired';

export interface LicenseRegistrationStatus {
  status: LicenseRegistrationState;
  email: string;
  startedAt: string;
  error?: string | null;
}

export interface LicenseStatus {
  writeSeats?: ConnectWriteSeats;
  state: LicenseState;
  gatewayAllowed: boolean;
  maxSignals: number;
  admittedSignals: number;
  effectiveNow: string;
  licenseType?: string | null;
  licenseId?: string | null;
  error?: string | null;
  overLimitSignals: string[];
  registration?: LicenseRegistrationStatus | null;
  /** Masked commercial key (e.g. LIC-****-****-CCCC); the gateway never exposes the full key. */
  licenseKeyMasked?: string | null;
  product?: 'web-commercial' | 'connect-interface' | 'unknown' | null;
  features?: LicenseFeatures | null;
  warning?: 'LICENSE_PRODUCT_UNKNOWN' | null;
}

export interface LicenseFeatures {
  mcp: boolean;
  aiAssistant: boolean;
  historian: boolean;
  cadImport: boolean;
  webHmi: boolean;
}

export interface LicenseSnapshot {
  status: LicenseStatus | null;
  /** null = not checked, false = older gateway without /license/status. */
  supported: boolean | null;
  loading: boolean;
  action: 'idle' | 'registering' | 'activating' | 'deactivating' | 'success' | 'error';
  actionMessage: string;
  /** Help links shown under `actionMessage`; cleared at every action start, success, linkless error, reset and gateway switch. */
  actionLinks: LicenseActionLink[];
}

export interface LicenseActionLink {
  label: string;
  href: string;
}

/** A computer that holds a seat, as reported by CONNECT for a rejected activation. */
export interface LicenseSeatHolder {
  hostname: string;
  activatedAt?: string;
}

const EMPTY_SNAPSHOT: LicenseSnapshot = {
  status: null,
  supported: null,
  loading: false,
  action: 'idle',
  actionMessage: '',
  actionLinks: [],
};

const store = createStore<LicenseSnapshot>(EMPTY_SNAPSHOT);
let requestGeneration = 0;
/** Counts up at every license action start, gateway switch and reset; a stale answer writes nothing. */
let actionGeneration = 0;

export const subscribeLicenseStore = store.subscribe;
export const getLicenseSnapshot = store.getSnapshot;

export function hasPendingLicenseRegistration(status: LicenseStatus | null): boolean {
  return status?.gatewayAllowed === false && (status.registration?.status === 'waitingForEmailConfirmation'
    || status.registration?.status === 'portalUnreachable');
}

function connectRegistrationPhase(status: LicenseStatus | null): 'unknown' | 'register' | 'waiting' | 'done' | 'unavailable' {
  if (!status) return 'unknown';
  if (status.state === 'LicensedCommunity' || status.state === 'LicensedAnnual' || status.state === 'LicensedLifetime') return 'done';
  if (status.state === 'Degraded') return 'unavailable';
  if (status.registration?.status === 'expired') return 'register';
  return status.state === 'PendingRegistration' || hasPendingLicenseRegistration(status) ? 'waiting' : 'register';
}

/** Shared presentation flag for eager chrome; registration UI and messages remain lazy. */
export function deriveConnectRegistrationState(status: LicenseStatus | null) {
  const phase = connectRegistrationPhase(status);
  return { phase, showCard: phase === 'register' || phase === 'waiting' };
}

/**
 * Calls `onLicensed` once per local `unlicensed -> licensed` edge (plan-2044): the license store
 * saw `gatewayAllowed: false` and now sees `gatewayAllowed: true`. A snapshot without a status
 * (not fetched yet, or cleared on a gateway switch) is no edge in either direction, so a page that
 * loads against an already licensed gateway never fires, and a gateway switch never fires either.
 * The baseline is the snapshot at subscription time. Returns the unsubscribe function.
 */
export function onGatewayLicensed(onLicensed: () => void): () => void {
  let allowed = store.getSnapshot().status?.gatewayAllowed ?? null;
  return store.subscribe(() => {
    const status = store.getSnapshot().status;
    if (!status) { allowed = null; return; }
    const before = allowed;
    allowed = status.gatewayAllowed;
    if (before === false && allowed) onLicensed();
  });
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function registrationStatus(value: unknown): LicenseRegistrationStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    record.status !== 'waitingForEmailConfirmation'
    && record.status !== 'portalUnreachable'
    && record.status !== 'expired'
  ) return null;
  if (typeof record.email !== 'string' || typeof record.startedAt !== 'string') return null;
  return {
    status: record.status,
    email: record.email,
    startedAt: record.startedAt,
    error: typeof record.error === 'string' ? record.error : null,
  };
}

/** Accept only a complete boolean permissions snapshot; older gateways have none. */
function mapLicenseFeatures(value: unknown): LicenseFeatures | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = ['mcp', 'aiAssistant', 'historian', 'cadImport', 'webHmi'] as const;
  if (!keys.every(key => typeof record[key] === 'boolean')) return null;
  return Object.fromEntries(keys.map(key => [key, record[key]])) as unknown as LicenseFeatures;
}

/** Parse the fail-closed CONNECT response into the UI contract. */
export function mapLicenseStatus(value: unknown): LicenseStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const states: readonly LicenseState[] = [
    'Unlicensed', 'PendingRegistration', 'LicensedCommunity',
    'LicensedAnnual', 'LicensedLifetime', 'Degraded',
  ];
  if (!states.includes(record.state as LicenseState)) return null;
  const maxSignals = finiteNumber(record.maxSignals);
  const admittedSignals = finiteNumber(record.admittedSignals);
  if (maxSignals === null || admittedSignals === null) return null;
  return {
    ...(record.writeSeats && typeof record.writeSeats === 'object'
      && typeof (record.writeSeats as ConnectWriteSeats).max === 'number'
      && typeof (record.writeSeats as ConnectWriteSeats).used === 'number'
      ? { writeSeats: record.writeSeats as ConnectWriteSeats } : {}),
    state: record.state as LicenseState,
    gatewayAllowed: record.gatewayAllowed === true,
    maxSignals,
    admittedSignals,
    effectiveNow: typeof record.effectiveNow === 'string' ? record.effectiveNow : '',
    licenseType: typeof record.licenseType === 'string' ? record.licenseType : null,
    licenseId: typeof record.licenseId === 'string' ? record.licenseId : null,
    error: typeof record.error === 'string' ? record.error : null,
    overLimitSignals: Array.isArray(record.overLimitSignals)
      ? record.overLimitSignals.filter((item): item is string => typeof item === 'string')
      : [],
    registration: registrationStatus(record.registration),
    licenseKeyMasked: typeof record.licenseKeyMasked === 'string' ? record.licenseKeyMasked : null,
    product: record.product === 'web-commercial' || record.product === 'connect-interface'
      || record.product === 'unknown' ? record.product : null,
    features: mapLicenseFeatures(record.features),
    warning: record.warning === 'LICENSE_PRODUCT_UNKNOWN' ? record.warning : null,
  };
}

export function humanizeReason(reason: string | null | undefined): string {
  if (!reason) return 'License registration is required';
  return reason
    .replace(/^LICENSE_/, '')
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/^./, (letter) => letter.toUpperCase());
}

export const OFFLINE_ACTIVATION_PORTAL_URL = 'https://portal.realvirtual.io/licenses';

export type OfflineActivationKind = 'commercial' | 'community';

async function offlineResponseError(response: Response): Promise<string> {
  const fallback = `CONNECT returned HTTP ${response.status}`;
  try {
    const body = await response.json() as { error?: unknown; message?: unknown; code?: unknown };
    const message = typeof body.error === 'string'
      ? body.error
      : typeof body.message === 'string' ? body.message : fallback;
    const { offlineActivationErrorMessage } = await import('./license-error-messages');
    return offlineActivationErrorMessage(typeof body.code === 'string' ? body.code : undefined, message);
  } catch {
    return fallback;
  }
}

export async function requestOfflineActivationCode(
  serverUrl: string,
  options: { kind: OfflineActivationKind; licenseKey?: string; email?: string },
): Promise<{ code: string; portalUrl: string }> {
  const params = new URLSearchParams({ kind: options.kind, termsVersion: LICENSE_TERMS_VERSION });
  if (options.licenseKey?.trim()) params.set('licenseKey', options.licenseKey.trim());
  if (options.email?.trim()) params.set('email', options.email.trim());
  const response = await connectRestFetch(`${serverUrl}/license/offline-request?${params.toString()}`);
  if (response.status === 404) {
    throw new Error('This CONNECT version does not support offline activation yet. Please update CONNECT.');
  }
  if (!response.ok) throw new Error(await offlineResponseError(response));
  const body = await response.json() as { code?: unknown; portalUrl?: unknown };
  if (typeof body.code !== 'string' || !body.code) {
    throw new Error('CONNECT returned an invalid offline activation response.');
  }
  return {
    code: body.code,
    portalUrl: typeof body.portalUrl === 'string' && body.portalUrl
      ? body.portalUrl
      : OFFLINE_ACTIVATION_PORTAL_URL,
  };
}

export async function importLicenseToken(
  serverUrl: string,
  tokenText: string,
  licenseKey?: string,
): Promise<void> {
  const token = tokenText.replace(/^\uFEFF/, '').trim();
  if (!token) throw new Error('Paste the activation token or choose the licence file.');
  const body: { token: string; licenseKey?: string } = { token };
  if (licenseKey?.trim()) body.licenseKey = licenseKey.trim();
  const response = await connectRestFetch(`${serverUrl}/license/token`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await offlineResponseError(response));
  await fetchLicenseStatus(serverUrl);
}

export async function fetchLicenseStatus(serverUrl: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const generation = ++requestGeneration;
  store.set({ loading: true });
  try {
    const response = await connectRestFetch(`${serverUrl}/license/status`);
    if (generation !== requestGeneration || signal?.aborted) return;
    if (response.status === 404) {
      store.set({ supported: false, status: null, loading: false });
      return;
    }
    if (!response.ok) {
      store.set({ supported: true, loading: false });
      return;
    }
    const body: unknown = await response.json();
    if (generation !== requestGeneration || signal?.aborted) return;
    const status = mapLicenseStatus(body);
    store.set({ supported: status !== null, status, loading: false });
  } catch {
    if (generation === requestGeneration && !signal?.aborted) store.set({ loading: false });
  } finally {
    if (signal?.aborted && generation === requestGeneration) store.set({ loading: false });
  }
}

interface ErrorBody {
  message: string;
  code?: string;
  devices: LicenseSeatHolder[];
  portalUrl?: string;
}

const MAX_HOSTNAME_LENGTH = 63;

/** The hostname comes from a remote machine: plain printable text of bounded length, or dropped. */
export function sanitizeSeatHolders(value: unknown): LicenseSeatHolder[] {
  if (!Array.isArray(value)) return [];
  const holders: LicenseSeatHolder[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const hostname = typeof record.hostname === 'string' ? record.hostname.trim() : '';
    // eslint-disable-next-line no-control-regex
    if (!hostname || hostname.length > MAX_HOSTNAME_LENGTH || /[\u0000-\u001f\u007f]/.test(hostname)) continue;
    const activatedAt = typeof record.activatedAt === 'string'
      ? /^\d{4}-\d{2}-\d{2}/.exec(record.activatedAt)?.[0]
      : undefined;
    holders.push(activatedAt ? { hostname, activatedAt } : { hostname });
  }
  return holders;
}

async function responseError(response: Response, preserveServerText = false): Promise<ErrorBody> {
  try {
    const body = await response.json() as {
      error?: unknown; message?: unknown; code?: unknown; devices?: unknown; portalUrl?: unknown;
    };
    const code = typeof body.code === 'string' && body.code ? body.code : undefined;
    const portalUrl = typeof body.portalUrl === 'string' && body.portalUrl.startsWith('https://')
      ? body.portalUrl : undefined;
    const devices = sanitizeSeatHolders(body.devices);
    if (typeof body.error === 'string') {
      const message = preserveServerText
        ? (typeof body.message === 'string' ? body.message : body.error) : humanizeReason(body.error);
      return { message, code: code ?? body.error, devices, portalUrl };
    }
    if (typeof body.message === 'string') return { message: body.message, code, devices, portalUrl };
  } catch {
    // Use the HTTP fallback below.
  }
  return { message: `CONNECT returned HTTP ${response.status}`, devices: [] };
}

interface ActionTicket { action: number; request: number }

function beginAction(action: LicenseSnapshot['action']): ActionTicket {
  const ticket = { action: ++actionGeneration, request: requestGeneration };
  store.set({ action, actionMessage: '', actionLinks: [] });
  return ticket;
}

/**
 * A successful action: the message is written only while the action is current (not reset since),
 * but the license status is reloaded unless the gateway was switched meanwhile - a dialog reset
 * must not hide that the license really changed.
 */
async function completeAction(serverUrl: string, ticket: ActionTicket, message: string): Promise<boolean> {
  const current = ticket.action === actionGeneration;
  if (current) store.set({ action: 'success', actionMessage: message, actionLinks: [] });
  if (current || ticket.request === requestGeneration) await fetchLicenseStatus(serverUrl);
  return true;
}

/** URL of the license terms the activation dialog links to and the user accepts on activation. */
export const LICENSE_TERMS_URL = 'https://realvirtual.io/en/terms/';
export const PRIVACY_POLICY_URL = 'https://realvirtual.io/en/privacy/';

/** Version stamp of the license terms; recorded server-side as proof of acceptance. Bump when the terms change. */
export const LICENSE_TERMS_VERSION = '2026-07';

export async function registerCommunityLicense(
  serverUrl: string,
  email: string,
  productUpdatesConsent = false,
): Promise<boolean> {
  if (needsTermsForAction() && !await requireTermsForAction('Register CONNECT')) return false;
  if (store.getSnapshot().action === 'registering') return false;
  const generation = beginAction('registering');
  try {
    const response = await connectRestFetch(`${serverUrl}/license/register`, {
      method: 'POST',
      body: JSON.stringify({
        email: email.trim(),
        termsVersion: LICENSE_TERMS_VERSION,
        productUpdatesConsent,
      }),
    });
    if (!response.ok) {
      if (generation.action !== actionGeneration) return false;
      const rejection = await responseError(response, true);
      throw new Error(rejection.message);
    }
    return await completeAction(serverUrl, generation, 'Registration requested. Check your inbox.');
  } catch (error) {
    if (generation.action !== actionGeneration) return false;
    store.set({
      action: 'error',
      actionMessage: error instanceof Error ? error.message : String(error),
      actionLinks: [],
    });
    return false;
  }
}

export async function activateCommercialLicense(serverUrl: string, licenseKey: string): Promise<boolean> {
  const generation = beginAction('activating');
  try {
    const response = await connectRestFetch(`${serverUrl}/license/activate`, {
      method: 'POST',
      body: JSON.stringify({ licenseKey: licenseKey.trim(), termsVersion: LICENSE_TERMS_VERSION }),
    });
    if (!response.ok) {
      if (generation.action !== actionGeneration) return false;
      const rejection = await responseError(response);
      const { activationErrorMessage, rejectionLinks } = await import('./license-error-messages');
      if (generation.action !== actionGeneration) return false;
      store.set({
        action: 'error',
        actionMessage: activationErrorMessage(rejection.code, {
          devices: rejection.devices,
          fallback: rejection.message,
        }),
        actionLinks: rejectionLinks(rejection.code, rejection.portalUrl),
      });
      return false;
    }
    return await completeAction(serverUrl, generation, 'License activated successfully.');
  } catch (error) {
    if (generation.action !== actionGeneration) return false;
    store.set({
      action: 'error',
      actionMessage: error instanceof Error ? error.message : String(error),
      actionLinks: [],
    });
    return false;
  }
}

export async function deactivateLicense(serverUrl: string, licenseKey: string): Promise<boolean> {
  const generation = beginAction('deactivating');
  try {
    const response = await connectRestFetch(`${serverUrl}/license/deactivate`, {
      method: 'POST',
      body: JSON.stringify({ licenseKey: licenseKey.trim() }),
    });
    if (!response.ok) {
      if (generation.action !== actionGeneration) return false;
      const rejection = await responseError(response);
      const { deactivationErrorMessage, rejectionLinks } = await import('./license-error-messages');
      if (generation.action !== actionGeneration) return false;
      store.set({
        action: 'error',
        actionMessage: deactivationErrorMessage(rejection.code, rejection.message),
        actionLinks: rejectionLinks(rejection.code, rejection.portalUrl),
      });
      return false;
    }
    return await completeAction(serverUrl, generation, 'License deactivated - this device seat was released.');
  } catch (error) {
    if (generation.action !== actionGeneration) return false;
    store.set({
      action: 'error',
      actionMessage: error instanceof Error ? error.message : String(error),
      actionLinks: [],
    });
    return false;
  }
}

/** Dialog reset: also invalidates a running action so its late answer writes no message or links. */
export function clearLicenseAction(): void {
  actionGeneration++;
  store.set({ action: 'idle', actionMessage: '', actionLinks: [] });
}

export function clearLicenseStatus(): void {
  requestGeneration++;
  actionGeneration++;
  store.set({ ...EMPTY_SNAPSHOT });
}

/** @internal Test-only snapshot injection. */
export function _setLicenseSnapshotForTests(patch: Partial<LicenseSnapshot>): void {
  store.set({ ...EMPTY_SNAPSHOT, ...patch });
}
