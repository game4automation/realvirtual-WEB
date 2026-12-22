// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { randomUuid } from '../engine/rv-random-uuid';
import { sha256 } from '../engine/rv-sha256';
import {
  ShareApiError,
  hasShareTerms,
  isValidShareEmail,
  shareApiRequest,
  shareApiErrorFrom,
  getShareApiConfig,
  type ShareTermsAcceptance,
} from './rv-share-session';
import { ShareFetchError, type ShareGoneReason } from './rv-share-fetch';
import { setShareIdResolver } from './rv-share-target';
import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import type { RvShareMeta } from './rv-share-meta';

export type { ShareTermsAcceptance };

/** Content type the server binds the signature to. */
export const SHARE_CONTENT_TYPE = 'model/gltf-binary';

/** Where the upload is, for a progress display that can say something true. */
export type ShareUploadPhase = 'creating' | 'uploading' | 'confirming' | 'done';

export interface ShareUploadProgress {
  phase: ShareUploadPhase;
  /** Bytes handed to the network so far. Coarse — see the note on `onProgress`. */
  sentBytes: number;
  totalBytes: number;
}

export interface UploadSharedGlbOptions {
  terms: ShareTermsAcceptance;
  email: string;
  /** Supplied proof, or a fresh challenge is solved lazily. */
  altcha?: string;
  /** Filename shown in "my shared links". */
  filename?: string;
  /**
   * Coarse phase progress.
   *
   * `fetch` cannot report bytes as they leave; byte-level progress needs an
   * `XMLHttpRequest` upload listener, which would add an untested second
   * transport for a progress bar. The dialog therefore shows an indeterminate
   * bar during `'uploading'` rather than a number that would be a guess.
   */
  onProgress?: (p: ShareUploadProgress) => void;
  signal?: AbortSignal;
  /** Supplied by tests; otherwise generated. Makes `confirm` retry-safe (F9a). */
  idempotencyKey?: string;
}

/** What `uploadSharedGlb` resolves to — the §2.6 client contract. */
export interface SharedUploadResult {
  /** The public viewer URL. */
  url: string;
  /** Opaque share id — the thing that goes into the link, and into deletion. */
  id: string;
  expiresAt: string;
  deleteKey: string;
}

interface CreateUploadResponse {
  id: string;
  deleteKey: string;
  uploadUrl: string;
  uploadHeaders?: Record<string, string>;
  uploadMethod?: string;
  uploadExpiresAt?: string;
}

interface ConfirmUploadResponse {
  id: string;
  url: string;
  expiresAt: string;
}

/** Upload bound bytes, publish them and remember the deletion capability locally. */
export async function uploadSharedGlb(
  bytes: ArrayBuffer | Blob,
  meta: RvShareMeta,
  opts: UploadSharedGlbOptions,
): Promise<SharedUploadResult> {
  if (!isValidShareEmail(opts.email ?? '')) throw new ShareApiError('email-required', 'Enter a valid e-mail address.');
  const terms = requireTerms(opts.terms);

  const allowDownload = false;
  const totalBytes = bytes instanceof Blob ? bytes.size : bytes.byteLength;
  const filename = normaliseFilename(opts.filename ?? meta.name ?? 'shared-model');

  opts.onProgress?.({ phase: 'creating', sentBytes: 0, totalBytes });

  const sha256 = bytes instanceof Blob
    ? await (await import('./rv-share-blob')).hashShareBytes(bytes, opts.signal)
    : await sha256Hex(bytes);
  const altcha = opts.altcha ?? await (await import('./rv-share-challenge')).solveChallenge(opts.signal);

  const created = await shareApiRequest<CreateUploadResponse>({
    method: 'POST',
    path: '/uploads',
    signal: opts.signal,
    body: {
      filename,
      email: opts.email.trim(),
      contentType: SHARE_CONTENT_TYPE,
      size: totalBytes,
      sha256,
      altcha,
      allowDownload,
      terms,
      // The metadata the receiver's card reads is also stamped into the GLB
      // itself (§2.4). It is sent here as well so "my shared links" can show a
      // name without downloading every file it lists.
      meta: { ...meta, allowDownload },
    },
  });

  if (!created?.id || !created?.uploadUrl || !created.deleteKey) {
    throw new ShareApiError('server', 'The share service did not return an upload target.');
  }

  let confirmStarted = false;
  try {
    opts.onProgress?.({ phase: 'uploading', sentBytes: 0, totalBytes });
    await putBytes(created, bytes, opts.signal);
    opts.onProgress?.({ phase: 'uploading', sentBytes: totalBytes, totalBytes });

    opts.onProgress?.({ phase: 'confirming', sentBytes: totalBytes, totalBytes });
    confirmStarted = true;
    const confirmed = await shareApiRequest<ConfirmUploadResponse>({
      method: 'POST',
      path: `/uploads/${encodeURIComponent(created.id)}/confirm`,
      signal: opts.signal,
      headers: { 'Idempotency-Key': opts.idempotencyKey ?? newIdempotencyKey() },
      body: { sha256, size: totalBytes },
    });

    const result = { ...confirmed, id: confirmed.id ?? created.id, deleteKey: created.deleteKey };
    if (!result.url || !result.expiresAt) {
      throw new ShareApiError('server', 'The share service did not return a published link.');
    }
    rememberShare({ id: result.id, url: result.url, deleteKey: result.deleteKey,
      name: meta.name ?? filename, expiresAt: result.expiresAt });
    opts.onProgress?.({ phase: 'done', sentBytes: totalBytes, totalBytes });
    return result;
  } catch (e) {
    // Best-effort removal of a failed reservation. The server's orphan sweep
    // handles requests that never reach it.
    const removed = await abandonUpload(created.id, created.deleteKey);
    if (!removed && confirmStarted) {
      // The server may have published although its answer was lost, and the
      // cleanup failed too: keep the deletion capability so the owner can still
      // remove the share from "My shared links".
      rememberShare({ id: created.id, url: '', deleteKey: created.deleteKey,
        name: `${meta.name ?? filename} (upload not confirmed)`,
        expiresAt: created.uploadExpiresAt ?? new Date(Date.now() + 30 * 86_400_000).toISOString() });
    }
    throw e;
  }
}

/** PUT the bytes at the signed URL — our API never sees them. */
async function putBytes(
  created: CreateUploadResponse,
  bytes: ArrayBuffer | Blob,
  signal?: AbortSignal,
): Promise<void> {
  const doFetch = getShareApiConfig().fetchImpl ?? globalThis.fetch.bind(globalThis);
  // Only the signed storage headers; the deletion key stays at the API.
  const headers: Record<string, string> = created.uploadHeaders
    ? { ...created.uploadHeaders }
    : { 'Content-Type': SHARE_CONTENT_TYPE };

  let resp: Response;
  try {
    resp = await doFetch(created.uploadUrl, {
      method: created.uploadMethod ?? 'PUT',
      headers,
      body: bytes,
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw new ShareApiError('aborted', 'The upload was cancelled.', { cause: e });
    throw new ShareApiError('network', 'The file could not be uploaded to storage.', { cause: e });
  }

  if (!resp.ok) throw await shareApiErrorFrom(resp);
}

async function abandonUpload(id: string, deleteKey: string): Promise<boolean> {
  try {
    await shareApiRequest<void>({
      method: 'DELETE',
      path: `/shares/${encodeURIComponent(id)}`,
      headers: { 'X-Rv-Delete-Key': deleteKey },
    });
    return true;
  } catch {
    // The sweep will get it. Never let cleanup mask the original failure.
    return false;
  }
}

function requireTerms(terms: ShareTermsAcceptance | undefined): ShareTermsAcceptance {
  if (!hasShareTerms(terms)) {
    throw new ShareApiError(
      'terms-required',
      'Accept the terms of use before sharing.',
    );
  }
  return { demoNoWarranty: true, publicLink: true, rightsAndTerms: true,
    version: terms!.version, acceptedAt: terms!.acceptedAt };
}

function normaliseFilename(name: string): string {
  const trimmed = name.trim() || 'shared-model';
  return /\.glb$/i.test(trimmed) ? trimmed : `${trimmed}.glb`;
}

export function newIdempotencyKey(): string {
  return randomUuid();
}

/** Lowercase hex SHA-256 of the payload — the binding the server verifies (F9a). */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await sha256(bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// ─── "My shared links" (F11) ───────────────────────────────────────────────

export const MY_SHARES_KEY = 'rv-share/mine';
export interface MyShareEntry {
  id: string;
  url: string;
  deleteKey: string;
  name: string;
  expiresAt: string;
}

/** Storage can be disabled, full or corrupt without breaking sharing/rendering. */
export function loadMyShares(): MyShareEntry[] {
  try {
    const parsed: unknown = JSON.parse(readLocalStorage(MY_SHARES_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is MyShareEntry => entry &&
      ['id', 'url', 'deleteKey', 'name', 'expiresAt'].every(key => typeof entry[key] === 'string'));
  } catch { return []; }
}

function saveMyShares(entries: MyShareEntry[]): void {
  try { writeLocalStorage(MY_SHARES_KEY, JSON.stringify(entries)); } catch { /* Optional storage. */ }
}

function rememberShare(entry: MyShareEntry): void {
  // Opening secrets (`#k=`, `&pw=`) never reach app storage (plan-2327 F5). The
  // server URL carries none; dropping any fragment keeps it that way.
  const url = entry.url.split('#', 1)[0]!;
  saveMyShares([...loadMyShares().filter(item => item.id !== entry.id), { ...entry, url }]);
}

/** Delete a reservation or live share; never send this capability to storage. */
export async function deleteShare(id: string, deleteKey: string): Promise<void> {
  await shareApiRequest<void>({ method: 'DELETE', path: `/shares/${encodeURIComponent(id)}`,
    headers: { 'X-Rv-Delete-Key': deleteKey } });
  saveMyShares(loadMyShares().filter(entry => entry.id !== id));
}

export interface ResolvedShare {
  id: string;
  url: string;
  tokenExpiresAt: string;
  shareExpiresAt: string;
  allowDownload: boolean;
  tier: string;
  meta: RvShareMeta;
}

/**
 * Turn an opaque share id into a short-lived download URL.
 *
 * No session: a shared link works for anyone who has it, which is the whole
 * point (F3). A `410` is translated into the fetch layer's `ShareFetchError`
 * so the receiver's card shows the same sentence whether the link died at the
 * resolver or at the file (F10a) — including the distinction between expired
 * and deleted when the server volunteers it, and the neutral "no longer
 * available" when it does not.
 */
export async function resolveShare(id: string): Promise<ResolvedShare> {
  const doFetch = getShareApiConfig().fetchImpl ?? globalThis.fetch.bind(globalThis);
  const base = getShareApiConfig().baseUrl.replace(/\/+$/, '');
  const url = `${base}/shares/${encodeURIComponent(id)}/resolve`;

  let resp: Response;
  try {
    resp = await doFetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  } catch (e) {
    throw new ShareFetchError('network', 'The shared link could not be resolved.', { cause: e });
  }

  if (resp.status === 410) {
    const reason = await goneReasonOf(resp);
    throw new ShareFetchError('gone', goneMessage(reason), { status: 410, reason });
  }
  if (resp.status === 404) {
    throw new ShareFetchError('not-found', 'This share does not exist (or was never published).', { status: 404 });
  }
  if (!resp.ok) {
    throw new ShareFetchError('http', `The share service answered ${resp.status}.`, { status: resp.status });
  }

  const body = await resp.json().catch(() => null) as ResolvedShare | null;
  if (!body?.url) {
    throw new ShareFetchError('network', 'The share service returned no download address.');
  }
  return body;
}

/** Compatibility seam used by the existing GLB loader. */
export async function resolveShareDownloadUrl(id: string): Promise<string> {
  return (await resolveShare(id)).url;
}

async function goneReasonOf(resp: Response): Promise<ShareGoneReason> {
  const header = resp.headers.get('x-rv-share-reason')?.trim().toLowerCase();
  if (header === 'expired' || header === 'deleted' || header === 'blocked') return header;
  try {
    const body = await resp.clone().json() as { reason?: unknown; error?: { reason?: unknown } };
    const raw = body?.reason ?? body?.error?.reason;
    if (raw === 'expired' || raw === 'deleted' || raw === 'blocked') return raw;
  } catch { /* no reason available */ }
  return undefined;
}

function goneMessage(reason: ShareGoneReason): string {
  if (reason === 'expired') return 'This shared link has expired.';
  if (reason === 'blocked') return 'This shared link has been blocked.';
  if (reason === 'deleted') return 'This shared link was deleted by its owner.';
  return 'This shared link is no longer available.';
}

/**
 * Connect `?glb=s:<id>` to the backend contract.
 *
 * Phase 1 shipped the seam with nothing registered, so an opaque link failed
 * with a sentence rather than a riddle. This is the single call that fills it,
 * and it returns the un-register so a test can put the module back.
 */
export function installShareIdResolver(): () => void {
  return setShareIdResolver(resolveShare);
}
