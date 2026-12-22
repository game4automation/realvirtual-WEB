// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>


/** Anonymous share transport, terms and optional dialog draft (contract v2). */
import { readLocalStorage, removeLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { SHARE_REPORT_REASONS, type ShareReportReason } from './rv-share-links';

export const SHARE_API_BASE = 'https://share-api.realvirtual.io/v2';
export const SHARE_TERMS_VERSION = '2026-11-09b';
export const SHARE_DRAFT_KEY = 'rv-share-draft';
export const SHARE_EMAIL_KEY = 'rv-share-email';

export function isValidShareEmail(value: string): boolean {
  const email = value.trim();
  if (email.length < 3 || email.length > 254 || /[\s\x00-\x1f\x7f-\x9f]/.test(email)) return false;
  const parts = email.split('@');
  if (parts.length !== 2 || !parts[0]) return false;
  const labels = parts[1]!.split('.');
  return labels.length > 1 && labels.every(label => label.length > 0);
}

export function loadShareEmail(): string {
  try { return readLocalStorage(SHARE_EMAIL_KEY) ?? ''; } catch { return ''; }
}

export function saveShareEmail(value: string): void {
  try { if (isValidShareEmail(value)) writeLocalStorage(SHARE_EMAIL_KEY, value.trim()); } catch { /* Optional prefill. */ }
}

export interface ShareTermsAcceptance {
  demoNoWarranty: boolean;
  publicLink: boolean;
  rightsAndTerms: boolean;
  version: string;
  acceptedAt: string;
}

export function hasShareTerms(terms: ShareTermsAcceptance | undefined): boolean {
  return terms?.demoNoWarranty === true && terms.publicLink === true
    && terms.rightsAndTerms === true && typeof terms.version === 'string' && Boolean(terms.version.trim())
    && typeof terms.acceptedAt === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(terms.acceptedAt)
    && Number.isFinite(Date.parse(terms.acceptedAt))
    && Date.parse(terms.acceptedAt) <= Date.now() + 5 * 60 * 1000;
}

export type ShareApiErrorCode =
  | 'invalid-altcha'
  | 'invalid-content'
  | 'rate-limited'
  | 'uploads-disabled'
  | 'downloads-disabled'
  | 'terms-required'
  | 'email-required'
  | 'forbidden'
  | 'not-found'
  | 'gone'
  | 'too-large'
  | 'quota-exceeded'
  | 'not-uploaded'
  | 'hash-mismatch'
  | 'conflict'
  | 'bad-request'
  | 'aborted'
  | 'network'
  | 'server';

export class ShareApiError extends Error {
  readonly code: ShareApiErrorCode;
  readonly status?: number;

  constructor(code: ShareApiErrorCode, message: string, opts?: { status?: number; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ShareApiError';
    this.code = code;
    if (opts?.status !== undefined) this.status = opts.status;
  }
}

/** User-facing sentence for any failure of the share API. */
export function describeShareApiError(e: unknown): string {
  if (e instanceof ShareApiError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

// ─── Transport ─────────────────────────────────────────────────────────────

export interface ShareApiConfig {
  /** Base URL without a trailing slash, e.g. `https://share.example.org/v2`. */
  baseUrl: string;
  /** Injectable for tests and for hosts that wrap fetch. */
  fetchImpl?: typeof fetch;
}

let config: ShareApiConfig = { baseUrl: import.meta.env?.VITE_RV_SHARE_API || SHARE_API_BASE };

/** Point the client at a backend. Returns a restore function (tests, hot reload). */
export function configureShareApi(next: Partial<ShareApiConfig>): () => void {
  const previous = config;
  config = { ...config, ...next };
  return () => { config = previous; };
}

export function getShareApiConfig(): Readonly<ShareApiConfig> {
  return config;
}

function apiUrl(path: string): string {
  const base = config.baseUrl.replace(/\/+$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

function currentFetch(): typeof fetch {
  return config.fetchImpl ?? globalThis.fetch.bind(globalThis);
}

const STATUS_CODES: Readonly<Record<number, ShareApiErrorCode>> = {
  400: 'bad-request',
  403: 'forbidden',
  404: 'not-found',
  409: 'conflict',
  410: 'gone',
  413: 'too-large',
  422: 'bad-request',
  429: 'rate-limited',
  507: 'quota-exceeded',
};

const KNOWN_CODES = new Set<string>([
  'invalid-altcha', 'invalid-content', 'rate-limited', 'uploads-disabled', 'downloads-disabled', 'terms-required', 'forbidden', 'not-found', 'gone',
  'too-large', 'quota-exceeded', 'not-uploaded', 'hash-mismatch', 'conflict',
  'bad-request', 'server', 'email-required',
]);

/** Turn a non-2xx response into a `ShareApiError`, preferring the server's own code. */
export async function shareApiErrorFrom(resp: Response): Promise<ShareApiError> {
  let code: ShareApiErrorCode | undefined;
  let message: string | undefined;
  try {
    const body = await resp.clone().json() as { error?: { code?: unknown; message?: unknown } };
    const raw = body?.error?.code;
    if (typeof raw === 'string' && KNOWN_CODES.has(raw)) code = raw as ShareApiErrorCode;
    if (typeof body?.error?.message === 'string') message = body.error.message;
  } catch {
    // Not a JSON error envelope (gateway page, empty body) — status it is.
  }
  const resolved = code ?? STATUS_CODES[resp.status] ?? (resp.status >= 500 ? 'server' : 'network');
  return new ShareApiError(resolved, message ?? defaultMessage(resolved, resp.status), {
    status: resp.status,
  });
}

function defaultMessage(code: ShareApiErrorCode, status: number): string {
  switch (code) {
    case 'invalid-altcha': return 'Bot verification failed. Please try again.';
    case 'invalid-content': return 'The uploaded file is not a supported realvirtual model.';
    case 'rate-limited': return 'The share service limit was reached. Please try again later.';
    case 'uploads-disabled': return 'Uploads are temporarily disabled.';
    case 'downloads-disabled': return 'Downloads are temporarily disabled.';
    case 'terms-required': return 'The terms have to be accepted before sharing.';
    case 'email-required': return 'Enter a valid e-mail address.';
    case 'forbidden': return 'The deletion key is missing or invalid.';
    case 'not-found': return 'This share does not exist (or was never published).';
    case 'gone': return 'This shared link is no longer available.';
    case 'too-large': return 'The file is larger than the upload limit.';
    case 'quota-exceeded': return 'The share service quota is used up. Please try again later.';
    case 'not-uploaded': return 'The file was not fully uploaded, so it was not published.';
    case 'hash-mismatch': return 'The uploaded file did not match what was announced and was rejected.';
    case 'conflict': return 'The upload was already completed.';
    case 'bad-request': return 'The upload request was rejected as invalid.';
    case 'server': return 'The share service is unavailable right now. Please try again later.';
    default: return `The share service answered ${status}.`;
  }
}

export interface ShareApiRequest {
  method?: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Some endpoints acknowledge requests without a JSON response body. */
  responseType?: 'json' | 'void';
}

/** One anonymous request against the share API. */
export async function shareApiRequest<T>(req: ShareApiRequest): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...req.headers };
  if (req.body !== undefined) headers['Content-Type'] = 'application/json';

  let resp: Response;
  try {
    resp = await currentFetch()(apiUrl(req.path), {
      method: req.method ?? 'GET',
      headers,
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      signal: req.signal,
      cache: 'no-store',
    });
  } catch (e) {
    if (req.signal?.aborted) throw new ShareApiError('aborted', 'Sharing was cancelled.', { cause: e });
    throw new ShareApiError('network', 'The share service could not be reached.', { cause: e });
  }

  if (!resp.ok) throw await shareApiErrorFrom(resp);
  if (resp.status === 204 || req.responseType === 'void') return undefined as T;

  try {
    return await resp.json() as T;
  } catch (e) {
    throw new ShareApiError('server', 'The share service returned an unreadable answer.', { cause: e });
  }
}

export interface ShareReport {
  reason: ShareReportReason;
  message?: string;
}

/** Report a hosted share anonymously, without a deletion key. */
export async function reportShare(id: string, report: ShareReport): Promise<void> {
  if (!id.trim() || !SHARE_REPORT_REASONS.includes(report.reason)
    || (report.message !== undefined && (typeof report.message !== 'string' || report.message.length > 500))) {
    throw new ShareApiError('bad-request', 'Choose a report reason and keep the message to 500 characters.');
  }
  try {
    await shareApiRequest<void>({
      method: 'POST',
      path: `/shares/${encodeURIComponent(id)}/report`,
      body: report,
      responseType: 'void',
    });
  } catch (e) {
    if (e instanceof ShareApiError && e.status === 429) {
      throw new ShareApiError('rate-limited', 'Too many reports, try later', { status: 429, cause: e });
    }
    throw e;
  }
}

export interface ShareDialogDraft {
  name?: string;
  savedAt: string;
}

/** How long an abandoned draft is still offered back. */
const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function saveShareDraft(draft: Omit<ShareDialogDraft, 'savedAt'>): void {
  try {
    const { name } = draft;
    writeLocalStorage(SHARE_DRAFT_KEY, JSON.stringify({ name, savedAt: new Date().toISOString() }));
  } catch {
    // Without storage the draft is unavailable — annoying, never fatal.
  }
}

/** The form the sender left behind, or `null`. Consent is stored separately. */
export function loadShareDraft(): ShareDialogDraft | null {
  try {
    const raw = readLocalStorage(SHARE_DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<ShareDialogDraft>;
    if (!d || typeof d !== 'object') return null;

    const savedAt = typeof d.savedAt === 'string' ? d.savedAt : '';
    const age = Date.now() - Date.parse(savedAt);
    if (!Number.isFinite(age) || age > DRAFT_MAX_AGE_MS) return null;

    return {
      name: typeof d.name === 'string' ? d.name : undefined,
      savedAt,
    };
  } catch {
    return null;
  }
}

export function clearShareDraft(): void {
  removeLocalStorage(SHARE_DRAFT_KEY);
}

/** Limits are supplied by the API; unavailable limits keep uploads disabled. */
export interface ShareLimits {
  maxFileBytes: number;
  expiryDays: number;
  uploadsEnabled: boolean;
  downloadsEnabled: boolean;
  mailEnabled?: boolean;
  tier: string;
  termsVersion: string;
}

export async function fetchShareLimits(): Promise<ShareLimits | null> {
  try {
    const limits = await shareApiRequest<ShareLimits>({ path: '/limits' });
    if (!limits || !Number.isFinite(limits.maxFileBytes) || limits.maxFileBytes <= 0
      || !Number.isFinite(limits.expiryDays) || limits.expiryDays <= 0
      || typeof limits.uploadsEnabled !== 'boolean' || typeof limits.downloadsEnabled !== 'boolean'
      || typeof limits.tier !== 'string' || !limits.termsVersion?.trim()) return null;
    return { ...limits, mailEnabled: typeof limits.mailEnabled === 'boolean' ? limits.mailEnabled : false };
  } catch { return null; }
}
