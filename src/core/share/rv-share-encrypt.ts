// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  bytesToBase64Url, encryptGlb, encryptGlbLinkKey, encryptedEnvelopeSize, FRAGMENT_BYTES, randomBytes,
  DEFAULT_ITERATIONS, deriveLinkKey, deriveMasterKey,
} from '../persistence/rv-crypto-utils';
import { encryptBlobToEnvelope } from '../persistence/rv-crypto-stream';
import { shareByteBudget } from './rv-share-budget';

export const SHARE_CHUNK_SIZE = 4 * 1024 * 1024;
export interface ShareEncryption { envelope: ArrayBuffer; fragmentKey: string; password: string }

// The binding regex has 31 symbols, not 32: 16 * log2(31) = 79.267140966 bits.
const PASSWORD_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Uniform independent symbols, using rejection sampling to avoid modulo bias. */
export function generateSharePassword(): string {
  const limit = Math.floor(256 / PASSWORD_ALPHABET.length) * PASSWORD_ALPHABET.length;
  const pool = new Uint8Array(32);
  let result = '';
  let count = 0;
  while (count < 16) {
    crypto.getRandomValues(pool);
    for (const value of pool) {
      if (value >= limit) continue;
      if (count > 0 && count % 4 === 0) result += '-';
      result += PASSWORD_ALPHABET[value % PASSWORD_ALPHABET.length];
      if (++count === 16) break;
    }
  }
  return result;
}

export function envelopeSizeFor(plainBytes: number): number {
  return encryptedEnvelopeSize(plainBytes, { chunkSize: SHARE_CHUNK_SIZE });
}

/** Budget measures ENVELOPE bytes, including all header/framing/authentication overhead. */
export function shareSizeBudget(serverMaxBytes: number): number {
  if (!Number.isSafeInteger(serverMaxBytes) || serverMaxBytes < 0) throw new RangeError('Invalid server byte budget');
  return Math.min(serverMaxBytes, shareByteBudget());
}

export function fitsShareSizeBudget(plainBytes: number, serverMaxBytes: number): boolean {
  return envelopeSizeFor(plainBytes) <= shareSizeBudget(serverMaxBytes);
}

export async function encryptShareBlob(plain: Blob, opts: {
  linkKey: boolean; signal?: AbortSignal; onProgress?: (done: number, total: number) => void;
}) {
  opts.signal?.throwIfAborted();
  const secret = randomBytes(FRAGMENT_BYTES);
  const salt = randomBytes(16);
  const password = opts.linkKey ? '' : generateSharePassword();
  const key = opts.linkKey ? await deriveLinkKey(secret, salt) : await deriveMasterKey(password, secret, salt, DEFAULT_ITERATIONS);
  const envelope = await encryptBlobToEnvelope(plain, key, {
    ...opts, kdf: opts.linkKey ? 1 : 0, salt, chunkSize: SHARE_CHUNK_SIZE,
  });
  return { envelope, fragmentKey: bytesToBase64Url(secret), password };
}

export async function encryptShareGlb(plain: ArrayBuffer, opts?: {
  linkKey?: boolean; onProgress?: (done: number, total: number) => void; signal?: AbortSignal;
}): Promise<ShareEncryption> {
  if (opts?.signal?.aborted) throw new DOMException('Encryption aborted', 'AbortError');
  const secret = randomBytes(FRAGMENT_BYTES);
  if (opts?.linkKey) {
    const envelope = await encryptGlbLinkKey(plain, secret, { ...opts, chunkSize: SHARE_CHUNK_SIZE });
    return { envelope, fragmentKey: bytesToBase64Url(secret), password: '' };
  }
  const password = generateSharePassword();
  // Keep the receiver's existing derivation and default (600,000) KDF iterations.
  const envelope = await encryptGlb(plain, password, secret, { ...opts, chunkSize: SHARE_CHUNK_SIZE });
  return { envelope, fragmentKey: bytesToBase64Url(secret), password };
}
