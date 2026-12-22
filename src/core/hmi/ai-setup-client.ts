// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * CONNECT's AI setup routes (plan-2499): `GET /ai/setup-status`, `POST /ai/setup/recheck` and (Phase 2)
 * `POST /ai/setup`, the "Enable AI" request that makes CONNECT show its native consent dialog.
 * Reached only through `import()` from the AI window and the settings tab, i.e. after a user action: a hosted
 * page never calls a local gateway on load (the rule of `mayProbeAiPromptHealthSilently`). An older CONNECT
 * answers 404 and the checklist then works from `/health` alone. The 404 is never remembered: CONNECT can be
 * updated while the page stays open, and every call here follows a user action, so asking again costs nothing.
 */

import { connectRestFetch } from './connect-rest';
import { FALLBACK_GATEWAY_URL, getConnectSnapshot } from './connect-state';
import { alignLoopbackUrl, parseAiSetupStatus, type AiSetupLicenceRefusal, type AiSetupStatus } from './ai-setup-model';

export type AiSetupFetchResult =
  | { kind: 'ok'; status: AiSetupStatus }
  /** An older CONNECT without the route: use `/health` alone. */
  | { kind: 'not-found' }
  | { kind: 'licence'; licence: AiSetupLicenceRefusal }
  /** `AiPrompt:Enabled` is false in CONNECT (the kill switch). */
  | { kind: 'disabled' }
  /** Refused by the access rule (origin, peer): the token is CONNECT's `error`. */
  | { kind: 'refused'; error: string }
  /** A re-check inside CONNECT's 5 s window. */
  | { kind: 'busy'; retryAfterSeconds: number; error?: string }
  | { kind: 'error'; status: number }
  | { kind: 'unreachable' };

/** One item of `POST /ai/setup` (CONNECT plan-2499 section 2.2). */
export type AiSetupItem = 'promptWindow' | 'localAgents' | 'mcp' | 'aiControl' | 'claudeCode' | 'claudeTools' | 'codex';

/** Per-item answer of `POST /ai/setup`. */
export type AiSetupItemResult = 'done' | 'declined' | 'failed' | 'needs-restart' | 'unchanged';

export type AiSetupRequestResult =
  | {
    kind: 'answered';
    results: Partial<Record<AiSetupItem, AiSetupItemResult>>;
    details?: Partial<Record<AiSetupItem, string>>;
    consentVersion: string;
    requestId: string | null;
    hints?: string[];
  }
  /** 409: `no-dialog` (no tray) or `busy` (another dialog is open). */
  | { kind: 'conflict'; error: string }
  | Exclude<AiSetupFetchResult, { kind: 'ok' }>;

/** The gateway the AI window talks to, without a trailing slash. */
export function aiSetupGatewayUrl(): string {
  return (getConnectSnapshot().serverUrl.trim() || FALLBACK_GATEWAY_URL).replace(/\/+$/, '');
}

/** The own-page proof CONNECT asks for on a same-origin request (`LocalPageRequest.IsOwnPage`). */
function ownPageHeaders(baseUrl: string): Record<string, string> {
  try {
    return new URL(baseUrl).origin === window.location.origin ? { 'X-RV-Local-Page': '1' } : {};
  } catch {
    return {};
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    return null;
  }
}

async function send(path: string, method: 'GET' | 'POST', baseUrl: string, json?: unknown, signal?: AbortSignal):
  Promise<Response | null> {
  try {
    return await connectRestFetch(`${baseUrl}${path}`, {
      method,
      ...(signal ? { signal } : {}),
      headers: {
        Accept: 'application/json',
        // CONNECT requires a JSON body for POST /ai/setup: it forces a CORS preflight for a foreign origin.
        ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...ownPageHeaders(baseUrl),
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      cache: 'no-store',
    });
  } catch {
    return null;
  }
}

async function call(path: string, method: 'GET' | 'POST', baseUrl: string, signal?: AbortSignal):
  Promise<AiSetupFetchResult> {
  // An aborted read (the restart wait's per-poll timeout) reads as "not reachable yet".
  const response = await send(path, method, baseUrl, undefined, signal);
  if (!response) return { kind: 'unreachable' };
  if (response.ok) {
    const status = parseAiSetupStatus(await readJson(response));
    return status ? { kind: 'ok', status } : { kind: 'error', status: response.status };
  }
  if (response.status === 404) return { kind: 'not-found' };
  return refusal(response, baseUrl);
}

/** The refusals every setup route shares: licence, access rule, kill switch, rate limit. */
async function refusal(response: Response, baseUrl: string): Promise<Exclude<AiSetupFetchResult, { kind: 'ok' }>> {
  const body = await readJson(response);
  const record = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {};
  const code = typeof record.code === 'string' ? record.code : typeof record.error === 'string' ? record.error : '';
  if (response.status === 403 && (code === 'LICENSE_REQUIRED' || code === 'LICENSE_FEATURE_NOT_INCLUDED')) {
    // The registration page opens on the host this page already reaches CONNECT on (localhost vs 127.0.0.1).
    const url = typeof record.url === 'string' ? alignLoopbackUrl(record.url, baseUrl) : null;
    // The way to the licence section inside that page (CONNECT 1.12.1+), bounded: shown as text.
    const hint = typeof record.hint === 'string' && record.hint.trim() ? record.hint.trim().slice(0, 300) : null;
    return { kind: 'licence', licence: hint ? { code, url, hint } : { code, url } };
  }
  if (response.status === 403) return { kind: 'refused', error: code || 'forbidden' };
  if (response.status === 503 && code === 'disabled') return { kind: 'disabled' };
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    const bodySeconds = typeof record.retryAfterSeconds === 'number' ? record.retryAfterSeconds : 5;
    return { kind: 'busy', error: code,
      retryAfterSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds
        : Number.isFinite(bodySeconds) && bodySeconds > 0 ? bodySeconds : 5 };
  }
  return { kind: 'error', status: response.status };
}

/** Reads the setup checklist. Never starts a login step in CONNECT. */
export function fetchAiSetupStatus(baseUrl = aiSetupGatewayUrl(), signal?: AbortSignal): Promise<AiSetupFetchResult> {
  return call('/ai/setup-status', 'GET', baseUrl, signal);
}

/** "Check again": CONNECT drops its CLI probe caches, probes again and answers the fresh checklist. */
export function recheckAiSetup(baseUrl = aiSetupGatewayUrl()): Promise<AiSetupFetchResult> {
  return call('/ai/setup/recheck', 'POST', baseUrl);
}

const RESULT_TOKENS: readonly string[] = ['done', 'declined', 'failed', 'needs-restart', 'unchanged'];
const ITEMS: readonly AiSetupItem[] = ['promptWindow', 'localAgents', 'mcp', 'aiControl', 'claudeCode', 'claudeTools', 'codex'];

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/**
 * "Enable AI": CONNECT shows ONE native dialog for the named items and answers per item. `requestId` is chosen by
 * the browser and echoed, so the caller can drop an answer that is no longer current. Never latches a 404: an
 * older CONNECT has the status route but not this one.
 */
export async function requestAiSetup(items: readonly AiSetupItem[], requestId: string,
  baseUrl = aiSetupGatewayUrl()): Promise<AiSetupRequestResult> {
  const response = await send('/ai/setup', 'POST', baseUrl, { items, requestId });
  if (!response) return { kind: 'unreachable' };
  if (response.ok) {
    const body = record(await readJson(response));
    const raw = record(body.results);
    const rawDetails = record(body.details);
    const results: Partial<Record<AiSetupItem, AiSetupItemResult>> = {};
    const details: Partial<Record<AiSetupItem, string>> = {};
    for (const item of ITEMS) {
      const value = raw[item];
      if (typeof value === 'string' && RESULT_TOKENS.includes(value)) results[item] = value as AiSetupItemResult;
      if (typeof rawDetails[item] === 'string') details[item] = rawDetails[item];
    }
    return {
      kind: 'answered',
      results,
      details,
      consentVersion: typeof body.consentVersion === 'string' ? body.consentVersion : '',
      requestId: typeof body.requestId === 'string' ? body.requestId : null,
      hints: Array.isArray(body.hints) ? body.hints.filter((hint): hint is string => typeof hint === 'string') : [],
    };
  }
  if (response.status === 404 || response.status === 405) return { kind: 'not-found' };
  if (response.status === 409) {
    const error = record(await readJson(response)).error;
    return { kind: 'conflict', error: typeof error === 'string' ? error : 'conflict' };
  }
  return refusal(response, baseUrl);
}
