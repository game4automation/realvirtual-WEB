// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * RVMU blob v1 (plan-2620 §2.3): the container a multiuser leader uploads to CONNECT so a LAN
 * guest without the project can load the model. The leader's browser encrypts; CONNECT only ever
 * stores ciphertext. All integers little-endian.
 *
 * Header, 64 bytes:
 *   0 magic "RVMU" · 4 version (1) · 5 reserved 3 × 0 · 8 chunkSize u32 · 12 count u32
 *   16 plainSize u64 · 24 revision (sha256 of the plaintext GLB, 32 bytes) · 56 reserved 8 × 0
 * Chunk i: AES-256-GCM(plain_i) ‖ tag(16); the last chunk carries the rest (1..chunkSize).
 *   iv  = 0x00000000 ‖ u64 big-endian(i)      (counter; the key is new for every upload)
 *   aad = header(64) ‖ "rvmu1|" ‖ shareId ‖ "|" ‖ i
 * Total length must equal 64 + plainSize + 16·count, checked before any buffer allocation.
 */

import { aesGcmDecrypt, aesGcmEncrypt, sha256, type MuCryptoOptions } from './rv-mu-crypto';

export const RVMU_HEADER_BYTES = 64;
export const RVMU_TAG_BYTES = 16;
export const RVMU_MIN_CHUNK = 65_536;
export const RVMU_MAX_CHUNK = 16_777_216;
export const RVMU_DEFAULT_CHUNK = 4_194_304;
/** 255 MiB: the container then always stays under CONNECT's MaxBlobBytes (256 MiB). */
export const RVMU_MAX_PLAIN = 267_386_880;
export const RVMU_MAX_CONTAINER = 268_435_456;
const MAGIC = [0x52, 0x56, 0x4d, 0x55]; // "RVMU"
const utf8 = new TextEncoder();

export type RvmuErrorCode = 'invalid-header' | 'length-mismatch' | 'auth-failed' | 'revision-mismatch' | 'too-large';
export class RvmuError extends Error {
  constructor(public readonly code: RvmuErrorCode, message: string) {
    super(message);
    this.name = 'RvmuError';
  }
}

export interface RvmuHeader {
  chunkSize: number;
  count: number;
  plainSize: number;
  /** sha256 of the plaintext GLB. */
  revision: Uint8Array;
}

/** Container length for a plaintext size; the formula every check compares against. */
export function rvmuContainerLength(plainSize: number, chunkSize: number): number {
  return RVMU_HEADER_BYTES + plainSize + RVMU_TAG_BYTES * Math.ceil(plainSize / chunkSize);
}

export function isRvmuBlob(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && MAGIC.every((b, i) => bytes[i] === b);
}

export function encodeRvmuHeader(h: Omit<RvmuHeader, 'count'>): Uint8Array {
  const out = new Uint8Array(RVMU_HEADER_BYTES);
  const view = new DataView(out.buffer);
  out.set(MAGIC, 0);
  out[4] = 1;
  view.setUint32(8, h.chunkSize, true);
  view.setUint32(12, Math.ceil(h.plainSize / h.chunkSize), true);
  view.setBigUint64(16, BigInt(h.plainSize), true);
  out.set(h.revision, 24);
  return out;
}

/**
 * Parse and validate a header. With `totalLength` it also checks the length formula, so a
 * caller can refuse a container before allocating anything for it.
 */
export function parseRvmuHeader(bytes: Uint8Array, totalLength?: number): RvmuHeader {
  const bad = (what: string): never => { throw new RvmuError('invalid-header', `Invalid model container: ${what}`); };
  if (bytes.length < RVMU_HEADER_BYTES) bad('header too short');
  if (!isRvmuBlob(bytes)) bad('magic');
  if (bytes[4] !== 1) bad('version');
  if (bytes[5] !== 0 || bytes[6] !== 0 || bytes[7] !== 0) bad('reserved bytes');
  for (let i = 56; i < 64; i++) if (bytes[i] !== 0) bad('reserved bytes');
  const view = new DataView(bytes.buffer, bytes.byteOffset, RVMU_HEADER_BYTES);
  const chunkSize = view.getUint32(8, true);
  const count = view.getUint32(12, true);
  const plain64 = view.getBigUint64(16, true);
  if (chunkSize < RVMU_MIN_CHUNK || chunkSize > RVMU_MAX_CHUNK) bad('chunk size');
  // Compare as bigint first: a u64 above 2^53 must not wrap into a plausible number.
  if (plain64 < 1n || plain64 > BigInt(RVMU_MAX_PLAIN)) {
    throw new RvmuError('too-large', 'The shared model is empty or larger than 255 MiB.');
  }
  const plainSize = Number(plain64);
  if (count !== Math.ceil(plainSize / chunkSize)) bad('chunk count');
  if (totalLength !== undefined && totalLength !== rvmuContainerLength(plainSize, chunkSize)) {
    throw new RvmuError('length-mismatch', 'The shared model is incomplete or damaged.');
  }
  return { chunkSize, count, plainSize, revision: bytes.slice(24, 56) };
}

export function rvmuChunkIv(index: number): Uint8Array {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(index), false);
  return iv;
}

export function rvmuChunkAad(header: Uint8Array, shareId: string, index: number): Uint8Array {
  const tail = utf8.encode(`rvmu1|${shareId}|${index}`);
  const aad = new Uint8Array(RVMU_HEADER_BYTES + tail.length);
  aad.set(header.subarray(0, RVMU_HEADER_BYTES), 0);
  aad.set(tail, RVMU_HEADER_BYTES);
  return aad;
}

/** Byte range [start, end) of chunk `index` inside the container. */
export function rvmuChunkRange(h: RvmuHeader, index: number): [number, number] {
  const start = RVMU_HEADER_BYTES + index * (h.chunkSize + RVMU_TAG_BYTES);
  const plain = index === h.count - 1 ? h.plainSize - index * h.chunkSize : h.chunkSize;
  return [start, start + plain + RVMU_TAG_BYTES];
}

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export interface RvmuEncryptOptions extends MuCryptoOptions {
  chunkSize?: number;
}

/** Encrypt a plaintext GLB into an RVMU container. `key` is the derived 32-byte share key. */
export async function encryptRvmuBlob(
  plain: Uint8Array, key: Uint8Array, shareId: string, opts: RvmuEncryptOptions = {},
): Promise<{ container: Uint8Array; revision: Uint8Array }> {
  const chunkSize = opts.chunkSize ?? RVMU_DEFAULT_CHUNK;
  if (chunkSize < RVMU_MIN_CHUNK || chunkSize > RVMU_MAX_CHUNK) throw new RvmuError('invalid-header', 'Invalid chunk size');
  if (plain.length < 1 || plain.length > RVMU_MAX_PLAIN) {
    throw new RvmuError('too-large', 'The model is empty or larger than 255 MiB and cannot be shared.');
  }
  const revision = await sha256(plain, opts);
  const header = encodeRvmuHeader({ chunkSize, plainSize: plain.length, revision });
  const h = parseRvmuHeader(header);
  const container = new Uint8Array(rvmuContainerLength(plain.length, chunkSize));
  container.set(header, 0);
  for (let i = 0; i < h.count; i++) {
    const from = i * chunkSize;
    const sealed = await aesGcmEncrypt(key, rvmuChunkIv(i), rvmuChunkAad(header, shareId, i),
      plain.subarray(from, Math.min(from + chunkSize, plain.length)), opts);
    container.set(sealed, rvmuChunkRange(h, i)[0]);
  }
  return { container, revision };
}

export interface RvmuDecryptOptions extends MuCryptoOptions {
  /** Expected plaintext revision (hex) from the invite link; checked against header and content. */
  expectedRevision?: string;
  onChunk?(done: number, count: number): void;
}

/**
 * Decrypt an RVMU container into a fresh plaintext buffer. The header and the length formula
 * are validated before the plaintext buffer is allocated; every chunk is authenticated with the
 * header and its index in the AAD (no reorder, no truncation), and the sha256 of the result
 * must equal the header revision.
 */
export async function decryptRvmuBlob(
  container: Uint8Array, key: Uint8Array, shareId: string, opts: RvmuDecryptOptions = {},
): Promise<{ plain: ArrayBuffer; revision: string }> {
  const h = parseRvmuHeader(container, container.length);
  const revisionHex = toHex(h.revision);
  if (opts.expectedRevision !== undefined && opts.expectedRevision.toLowerCase() !== revisionHex) {
    throw new RvmuError('revision-mismatch', 'The leader shared a different model version. Ask for a new link.');
  }
  const header = container.subarray(0, RVMU_HEADER_BYTES);
  const plain = new Uint8Array(h.plainSize);
  for (let i = 0; i < h.count; i++) {
    const [start, end] = rvmuChunkRange(h, i);
    let chunk: Uint8Array;
    try {
      chunk = await aesGcmDecrypt(key, rvmuChunkIv(i), rvmuChunkAad(header, shareId, i), container.subarray(start, end), opts);
    } catch {
      throw new RvmuError('auth-failed', 'The shared model could not be decrypted (wrong link or damaged data).');
    }
    plain.set(chunk, i * h.chunkSize);
    opts.onChunk?.(i + 1, h.count);
  }
  if (toHex(await sha256(plain, opts)) !== revisionHex) {
    throw new RvmuError('revision-mismatch', 'The shared model does not match its fingerprint.');
  }
  return { plain: plain.buffer, revision: revisionHex };
}
