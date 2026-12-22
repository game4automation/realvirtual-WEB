// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The sender's share pipeline (plan-2327 Phase 2, F1/F9):
 * stamp once -> transport budget -> optional encryption -> upload -> links.
 *
 * Lives outside the dialog so the dialog stays a view of it and the E2E test
 * can drive the exact same pipeline. Only an explicit open link uploads plaintext. A
 * failed encryption ends the run before anything is uploaded, in every edition.
 *
 * The streaming path rebuilds only the stamp and keeps binary data in Blob parts.
 */

import { isReleased } from '../rv-release-gate';
import type { ShareInput } from './rv-share-blob';
import { stampGeneratorBlob, stampGeneratorGlb } from './rv-share-generator';
import { isShareBundleBytes } from './rv-share-bytes';
import { encryptShareBlob, encryptShareGlb, envelopeSizeFor, shareSizeBudget } from './rv-share-encrypt';
import { uploadSharedGlb, type ShareUploadPhase, type UploadSharedGlbOptions } from './rv-share-upload';
import { buildShareViewerLink, OPAQUE_PREFIX, withShareSecrets } from './rv-share-target';
import type { RvShareMeta } from './rv-share-meta';

export type ShareSecurity = 'password' | 'link-key' | 'open';

export type EncryptedShareStep = 'stamping' | 'encrypting' | ShareUploadPhase;

export interface EncryptedShareProgress {
  step: EncryptedShareStep;
  /** Encrypted plaintext bytes so far; only while `step === 'encrypting'`. */
  done?: number;
  total?: number;
}

/** What the result view shows. Lives only in the dialog's memory. */
export interface EncryptedShareResult {
  id: string;
  /** Optional combined password link, otherwise identical to link. */
  complete: string;
  /** Primary link. Contains a key only for encrypted transports. */
  link: string;
  password: string;
  expiresAt: string;
}

/** The envelope would exceed what the server stores or the receiver loads (F9). */
export class ShareBudgetError extends Error {
  constructor(readonly envelopeBytes: number, readonly limitBytes: number, open = false) {
    super(`The model is too large to share. ${open ? 'It' : 'Encrypted it'} is ${formatShareSize(envelopeBytes)}; `
      + `the limit is ${formatShareSize(limitBytes)}.`);
    this.name = 'ShareBudgetError';
  }
}

/** Encryption failed; nothing was uploaded (F1). The cause is not part of the message. */
export class ShareEncryptionError extends Error {
  constructor(cause: unknown) {
    super('The model could not be encrypted, so nothing was uploaded. Please try again.', { cause });
    this.name = 'ShareEncryptionError';
  }
}

export interface RunEncryptedShareOptions {
  security?: ShareSecurity;
  /** Produces the unstamped GLB and gives up its reference to it. */
  getBytes: () => ShareInput | Promise<ShareInput>;
  meta: RvShareMeta;
  /** `maxFileBytes` of the server's limits. */
  serverMaxBytes: number;
  upload: Omit<UploadSharedGlbOptions, 'onProgress' | 'signal'>;
  signal?: AbortSignal;
  onProgress?: (progress: EncryptedShareProgress) => void;
}

async function stampInput(raw: ShareInput, meta: RvShareMeta): Promise<ArrayBuffer | Blob> {
  const streaming = isReleased('share.largeEnvelope');
  if (raw instanceof ArrayBuffer && !isShareBundleBytes(raw)) {
    return streaming ? stampGeneratorBlob(raw, meta) : stampGeneratorGlb(raw, meta);
  }
  const bundle = await import('./rv-share-bundle');
  const generator = `realvirtual WEB ${__RV_VERSION__}`;
  if (!streaming && raw instanceof ArrayBuffer) return bundle.stampShareBundleMeta(raw, meta, generator);
  return bundle.stampShareBundleBlob(raw, meta, generator);
}

export async function runEncryptedShare(opts: RunEncryptedShareOptions): Promise<EncryptedShareResult> {
  const { signal, onProgress } = opts;
  throwIfAborted(signal);
  onProgress?.({ step: 'stamping' });
  // The ONE stamp of the whole flow (NFR memory): the source bytes are never stamped before.
  let plain: ArrayBuffer | Blob | null = await stampInput(await opts.getBytes(), opts.meta);
  const length = plain instanceof Blob ? plain.size : plain.byteLength;
  throwIfAborted(signal);

  const limit = shareSizeBudget(opts.serverMaxBytes);
  const security = isReleased('share.receiverChoice') ? opts.security ?? 'password' : 'password';
  const open = security === 'open';
  const size = open ? length : envelopeSizeFor(length);
  if (size > limit) throw new ShareBudgetError(size, limit, open);

  let bytes: ArrayBuffer | Blob, fragmentKey = '', password = '';
  if (open) {
    bytes = plain;
  } else {
    try {
      onProgress?.({ step: 'encrypting', done: 0, total: length });
      const encryption = {
        signal, linkKey: security === 'link-key',
        onProgress: (done: number, total: number) => onProgress?.({ step: 'encrypting', done, total }),
      };
      ({ envelope: bytes, fragmentKey, password } = plain instanceof Blob
        ? await encryptShareBlob(plain, encryption)
        : await encryptShareGlb(plain, encryption));
    } catch (e) {
      if (signal?.aborted || isAbortError(e)) throw abortError();
      throw new ShareEncryptionError(e);
    } finally {
      plain = null;
    }
  }
  throwIfAborted(signal);
  const uploaded = await uploadSharedGlb(bytes, opts.meta, {
    ...opts.upload,
    signal,
    onProgress: p => onProgress?.({ step: p.phase }),
  });
  throwIfAborted(signal);
  const viewerLink = publishedViewerLink(uploaded.id, uploaded.url);
  if (open) return { id: uploaded.id, complete: viewerLink, link: viewerLink, password: '', expiresAt: uploaded.expiresAt };
  const links = withShareSecrets(viewerLink, fragmentKey, password);
  return {
    id: uploaded.id,
    complete: links.complete,
    link: links.separate.link,
    password: links.separate.password,
    expiresAt: uploaded.expiresAt,
  };
}

/** The server's https `?glb=s:<id>` URL without a fragment, else the public demo link. */
function publishedViewerLink(id: string, serverUrl: string): string {
  try {
    const url = new URL(serverUrl);
    if (url.protocol === 'https:' && !url.hash && !serverUrl.includes('#')
      && url.searchParams.get('glb') === `${OPAQUE_PREFIX}${id}`) return serverUrl;
  } catch { /* Keep the public demo fallback for an invalid server URL. */ }
  return buildShareViewerLink(id);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function abortError(): DOMException {
  return new DOMException('Sharing was cancelled.', 'AbortError');
}

export function isAbortError(e: unknown): boolean {
  return (e instanceof DOMException && e.name === 'AbortError')
    || (e instanceof Error && 'code' in e && (e as { code?: unknown }).code === 'aborted');
}

export function formatShareSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
