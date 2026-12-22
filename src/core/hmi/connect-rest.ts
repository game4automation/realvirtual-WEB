// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Shared authenticated REST transport for calls to realvirtual CONNECT. */

import { isUsageLocked, whenUsageGranted } from './usage-gate';
import { loadInterfaceSettings } from '../../interfaces/interface-settings-store';
import { connectDocumentContext, connectForeignConfigRefusal, connectMutationRefusal, connectMutationStarted, getConnectLease, usesDocumentLease } from './connect-document-lease';

/** Add the configured CONNECT API key without replacing caller headers. */
export function connectRestHeaders(init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  // A FormData body gets its multipart Content-Type, including the boundary, from the browser (plan-2479).
  const multipart = typeof FormData !== 'undefined' && init?.body instanceof FormData;
  if (!multipart && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  const apiKey = loadInterfaceSettings().wsAuthToken.trim();
  if (apiKey && !headers.has('X-API-Key')) headers.set('X-API-Key', apiKey);
  return headers;
}

/** `/config` routes that hold gateway-wide settings, not document configuration (keep in step with CONNECT's lease middleware). */
export const GATEWAY_WIDE_CONFIG_ROUTES: ReadonlySet<string> = new Set(['/config/performance']);

/** Execute an authenticated CONNECT request against an absolute URL. */
export async function connectRestFetch(url: string, init?: RequestInit): Promise<Response> {
  if (isUsageLocked()) await whenUsageGranted();
  if (init?.signal?.aborted) throw init.signal.reason;
  const managed = usesDocumentLease();
  const lease = getConnectLease().leaseId;
  const identity = connectDocumentContext();
  const mutation = !['GET', 'HEAD', 'OPTIONS'].includes((init?.method ?? 'GET').toUpperCase());
  const path = new URL(url).pathname;
  const codesysSource = path === '/api/codesys4/source';
  // Gateway-wide settings are no part of a configuration document: CONNECT does not lease-check them
  // (DocumentLeaseMiddleware.IsConfigurationWrite), so the document-lease write door must not either.
  const gatewayWide = GATEWAY_WIDE_CONFIG_ROUTES.has(path.replace(/\/+$/, ''));
  const documentRoute = !gatewayWide && (codesysSource || path.startsWith('/config') || path.startsWith('/signals') || path.startsWith('/discover'));
  const protectedWrite = mutation && !gatewayWide && (path.startsWith('/config') || path.startsWith('/signals')
    || codesysSource || /^\/discover\/[^/]+\/bind$/.test(path));
  if (managed && protectedWrite) {
    const replacesWholeConfig = path === '/config' && (init?.method ?? '').toUpperCase() === 'PUT';
    const reason = connectMutationRefusal() ?? (replacesWholeConfig ? null : connectForeignConfigRefusal());
    if (reason) throw Object.assign(new Error(reason), { name: 'ConnectConfigWriteRefusedError' });
  }
  const headers = connectRestHeaders(init);
  if (lease && protectedWrite) headers.set('X-Connect-Lease', lease);
  const done = protectedWrite ? connectMutationStarted() : () => {};
  try {
    const response = await fetch(url, { ...init, headers });
    if (managed && documentRoute && (lease !== getConnectLease().leaseId || (!mutation && identity !== connectDocumentContext()))) {
      throw Object.assign(new Error('The open CONNECT document changed.'), { name: 'ConnectConfigWriteRefusedError' });
    }
    return response;
  } finally { done(); }
}

/** Execute an authenticated CONNECT request and decode its JSON response. */
export async function connectRestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await connectRestFetch(url, init);
  if (!response.ok) throw new Error(await connectRestErrorMessage(response));
  return response.json() as Promise<T>;
}

export async function connectRestErrorMessage(response: Response, includeStatus = false): Promise<string> {
  const fallback = `HTTP ${response.status}: ${response.statusText}`;
  try {
    const body = await response.json() as { error?: unknown; message?: unknown };
    const code = typeof body.error === 'string' && body.error.trim() ? body.error : null;
    const detail = typeof body.message === 'string' && body.message.trim() ? body.message : null;
    const message = code && detail && code !== detail ? `${code}: ${detail}` : code ?? detail;
    if (message) return includeStatus ? `HTTP ${response.status}: ${message}` : message;
  } catch {
    // Non-JSON responses use the HTTP status fallback.
  }
  return fallback;
}

/** CONNECT rest (plan-2364). */

import type { ConfigWriteHook, ConnectErrorBody } from './connect-state';
import type { ConnectSnapshot } from './connect-types';
import type { Store } from './create-store';

interface ConnectRestHooks {
  connectRestFetch(url: string, init?: RequestInit): Promise<Response>;
  _store: Store<ConnectSnapshot>;
  _connectState: { readonly _configWriteHook: ConfigWriteHook | null };
  NonGatewayResponseError: new (baseUrl: string, contentType: string) => Error;
  humanizeConnectError(error: string, body?: ConnectErrorBody): string;
}
let _connectRestHooks: ConnectRestHooks;
/** Keep the existing REST transport a leaf, including for partial mocks of this module. */
export function setConnectRestHooks(hooks: ConnectRestHooks): void { _connectRestHooks = hooks; }


/**
 * Decode a gateway response, telling "not JSON" apart from "broken JSON".
 *
 * Detection is by payload, not by guessing: a JSON content-type takes the direct path, anything
 * else is read as text and only accepted when it actually parses. That covers every web server
 * that can end up on the configured port (bare Vite, a static host serving `dist/`, a reverse
 * proxy), which a probe of the dev-server-only `/__api/rv-devserver` identity endpoint would not.
 */
export async function _readGatewayJson<T>(resp: Response, baseUrl: string): Promise<T> {
  const contentType = resp.headers.get('content-type') ?? '';
  if (/\bjson\b/i.test(contentType)) return await resp.json() as T;
  const body = await resp.text();
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new _connectRestHooks.NonGatewayResponseError(baseUrl, contentType);
  }
}
export const _gatewayFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  const identity = connectDocumentContext();
  const resp = await (_connectRestHooks._connectState._configWriteHook
    ? _connectRestHooks._connectState._configWriteHook(url, init, url.slice(_connectRestHooks._store.getSnapshot().serverUrl.length)) : _connectRestHooks.connectRestFetch(url, init));
  if (usesDocumentLease() && identity !== connectDocumentContext()) {
    throw Object.assign(new Error('The open CONNECT document changed.'), { name: 'ConnectConfigWriteRefusedError' });
  }
  return resp;
};

export async function _fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const baseUrl = _connectRestHooks._store.getSnapshot().serverUrl;
  const identity = connectDocumentContext();
  const resp = await _gatewayFetch(`${baseUrl}${path}`, init);
  if (!resp.ok) throw new Error(await _errorMessage(resp));
  const body = await _readGatewayJson<T>(resp, baseUrl);
  if (usesDocumentLease() && identity !== connectDocumentContext()) throw new Error('The open CONNECT document changed.');
  return body;
}

/**
 * Build a readable error from a failed response. The gateway's structured error bodies
 * (notably the 409 signal-name collision from `SignalNameCollision.BuildErrorResponse`:
 * `{ error, collisions: [{ signal, existingInterfaceId }] }`) are flattened into one line
 * so dialogs can show WHICH name collides with WHICH interface instead of "HTTP 409".
 */
export async function _errorMessage(resp: Response): Promise<string> {
  const fallback = `HTTP ${resp.status}: ${resp.statusText}`;
  try {
    const body = (await resp.json()) as ConnectErrorBody;
    const message = typeof body?.message === 'string' && body.message.trim() ? body.message : null;
    // Preserve code translations and structured details; persistence failures carry actionable server copy.
    if (body?.code === 'persist-failed' && message) return message;
    if (!body?.error) return message ?? fallback;
    const mapped = _connectRestHooks.humanizeConnectError(body.error, body);
    if (mapped !== body.error) return mapped;
    const details = (body.collisions ?? [])
      .map(c => `'${c.signal}' (already bound to interface '${c.existingInterfaceId}')`)
      .concat(body.details ?? [])
      .join(', ');
    return details ? `${body.error}: ${details}` : body.error;
  } catch {
    return fallback;
  }
}
