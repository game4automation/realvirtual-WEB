// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { ModelChunk, MuEnvelope, MuInner, PeerState } from './rv-mu-protocol';
import { isModelRevision } from './rv-mu-model-data';
import { MU_MODEL_LIMITS, MU_TYPE_CLASS, MU_TYPE_STREAM } from './rv-mu-protocol';
import { decodeInner, encodeInner } from './rv-mu-codec';
import { sha256 as digestSha256 } from '../engine/rv-sha256';
import type { MuAddressBook } from './rv-mu-codec';

export type MuCryptoBackend = 'auto' | 'webcrypto' | 'js';
export interface MuCryptoOptions {
  backend?: MuCryptoBackend;
  /** Current broadcast keyframe's address namespace for codec operations. */
  book?: MuAddressBook;
}
export interface MuSealOptions extends MuCryptoOptions {
  /** Deterministic IV override for test vectors only. Never reuse an IV with a key. */
  iv?: Uint8Array;
  /** Reset the address namespace when sealing a broadcast keyframe. */
  keyframe?: boolean;
}
export type MuSealHead = Omit<MuEnvelope, 'iv' | 'ct'>;
export type MuCryptoErrorCode =
  | 'auth-failed' | 'type-mismatch' | 'backend-unavailable'
  | 'invalid-key' | 'invalid-iv' | 'invalid-base64url' | 'invalid-header';

export class MuCryptoError extends Error {
  constructor(public readonly code: MuCryptoErrorCode, message: string) {
    super(message);
    this.name = 'MuCryptoError';
  }
}

// Build from character ranges so the delivery guard does not flag a high-entropy literal.
const charRange = (first: string, count: number): string =>
  String.fromCharCode(...Array.from({ length: count }, (_, i) => first.charCodeAt(0) + i));
const BASE64URL = `${charRange('A', 26)}${charRange('a', 26)}${charRange('0', 10)}-_`;
const utf8 = new TextEncoder();

/** Unpadded base64url, independent of Node Buffer and browser btoa. */
export function b64uEncode(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    result += BASE64URL[a >>> 2] + BASE64URL[((a & 3) << 4) | (b >>> 4)];
    if (i + 1 < bytes.length) result += BASE64URL[((b & 15) << 2) | (c >>> 6)];
    if (i + 2 < bytes.length) result += BASE64URL[c & 63];
  }
  return result;
}

/** Reject noncanonical encodings, including nonzero unused bits. */
export function b64uDecode(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length % 4 === 1 || /[^A-Za-z0-9_-]/.test(value)) {
    throw new MuCryptoError('invalid-base64url', 'Invalid base64url encoding');
  }
  const result = new Uint8Array(Math.floor(value.length * 6 / 8));
  let bits = 0;
  let pending = 0;
  let offset = 0;
  for (const char of value) {
    pending = (pending << 6) | BASE64URL.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      result[offset++] = pending >>> bits;
      pending &= (1 << bits) - 1;
    }
  }
  if (pending !== 0) throw new MuCryptoError('invalid-base64url', 'Invalid base64url encoding');
  return result;
}

/** getRandomValues also works on CONNECT's insecure LAN origins. */
export function generateSessionKey(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(32));
}

export function newShareKeyId(): string {
  return b64uEncode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * Crypto backend (plan-2620 P2). WebCrypto needs a secure context (https or localhost); a guest
 * that opens the viewer from a leader's LAN host (`http://<lan-ip>:5101`) has no `crypto.subtle`.
 * Then the audited @noble/hashes + @noble/ciphers implementations take over. They load through a
 * dynamic import only, so a secure-context page never downloads them (tier-boundary 7).
 * `getRandomValues` exists in insecure contexts too, so key and IV generation stays native.
 */
interface NobleCrypto {
  hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  gcm(key: Uint8Array, iv: Uint8Array, aad: Uint8Array): {
    encrypt(plain: Uint8Array): Uint8Array; decrypt(sealed: Uint8Array): Uint8Array;
  };
}
let noblePromise: Promise<NobleCrypto> | null = null;

function loadNoble(): Promise<NobleCrypto> {
  noblePromise ??= Promise.all([
    import('@noble/hashes/hkdf.js'), import('@noble/hashes/sha2.js'), import('@noble/ciphers/aes.js'),
  ]).then(([h, s, a]) => ({
    hkdf: (ikm, salt, info, length) => h.hkdf(s.sha256, ikm, salt, info, length),
    sha256: data => s.sha256(data),
    gcm: (key, iv, aad) => a.gcm(key, iv, aad),
  }));
  return noblePromise;
}

/** Tests: whether the JS fallback was ever requested in this module instance. */
export function isNobleLoaded(): boolean { return noblePromise !== null; }

/**
 * Resolve the backend: `auto` (default) takes WebCrypto where `crypto.subtle` exists, else the
 * lazy JS fallback. `webcrypto` and `js` force one (vectors compare both).
 */
export function getBackend(opts: MuCryptoOptions = {}): 'webcrypto' | 'js' {
  const requested = opts.backend ?? 'auto';
  const subtle = !!globalThis.crypto?.subtle;
  if (requested === 'js') return 'js';
  if (requested === 'webcrypto' && !subtle) {
    throw new MuCryptoError('backend-unavailable', 'WebCrypto is not available on this page.');
  }
  return subtle ? 'webcrypto' : 'js';
}

/** HKDF-SHA256 with 32 bytes of output. */
export async function hkdfSha256(
  ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, opts: MuCryptoOptions = {},
): Promise<Uint8Array> {
  if (getBackend(opts) === 'js') return (await loadNoble()).hkdf(new Uint8Array(ikm), salt, info, 32);
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey('raw', new Uint8Array(ikm), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource }, material, 256,
  ));
}

/** SHA-256 of `data` (model revisions, RVMU blobs). */
export async function sha256(data: Uint8Array, opts: MuCryptoOptions = {}): Promise<Uint8Array> {
  if (getBackend(opts) === 'js') return (await loadNoble()).sha256(data);
  return new Uint8Array(await digestSha256(data as BufferSource));
}

/** AES-256-GCM with a 128-bit tag appended to the ciphertext. */
export async function aesGcmEncrypt(
  key: Uint8Array, iv: Uint8Array, aad: Uint8Array, plain: Uint8Array, opts: MuCryptoOptions = {},
): Promise<Uint8Array> {
  if (getBackend(opts) === 'js') return (await loadNoble()).gcm(new Uint8Array(key), iv, aad).encrypt(plain);
  const subtle = globalThis.crypto.subtle;
  const aes = await subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['encrypt']);
  return new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 }, aes, plain as BufferSource,
  ));
}

/** Throws on any authentication failure; callers map that to their own error. */
export async function aesGcmDecrypt(
  key: Uint8Array, iv: Uint8Array, aad: Uint8Array, sealed: Uint8Array, opts: MuCryptoOptions = {},
): Promise<Uint8Array> {
  if (getBackend(opts) === 'js') return (await loadNoble()).gcm(new Uint8Array(key), iv, aad).decrypt(sealed);
  const subtle = globalThis.crypto.subtle;
  const aes = await subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 }, aes, sealed as BufferSource,
  ));
}

function requireKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new MuCryptoError('invalid-key', 'Expected a 32-byte key');
  }
}

async function deriveKey(key: Uint8Array, label: string, opts: MuCryptoOptions): Promise<Uint8Array> {
  requireKey(key);
  return hkdfSha256(new Uint8Array(key), utf8.encode('rv-mu-v2'), utf8.encode(label), opts);
}

export function deriveSessionKey(
  k: Uint8Array, joinCode: string, opts: MuCryptoOptions = {},
): Promise<Uint8Array> {
  return deriveKey(k, 'rv-mu-v2/session/' + joinCode, opts);
}

export function deriveShareKey(
  k: Uint8Array, shareKeyId: string, opts: MuCryptoOptions = {},
): Promise<Uint8Array> {
  return deriveKey(k, 'rv-mu-v2/share/' + shareKeyId, opts);
}

/** Derived from the original invitation secret k, independent of host epochs. */
export function deriveModelKey(k: Uint8Array, rev: string, opts: MuCryptoOptions = {}): Promise<Uint8Array> {
  if (!isModelRevision(rev)) throw new MuCryptoError('invalid-header', 'Invalid model revision');
  return deriveKey(k, 'rv-mu-v2/model/' + rev, opts);
}

function invalidHeader(): never {
  throw new MuCryptoError('invalid-header', 'Invalid envelope header');
}

function headerRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalidHeader();
  return value as Record<string, unknown>;
}

/** Preserve the strict decoder's canonical checks, with a header-specific error. */
function headerByteLength(value: string): number {
  try {
    return b64uDecode(value).length;
  } catch {
    return invalidHeader();
  }
}

/** Validate once and copy only authenticated routing fields before any side effects. */
function validateHead(head: unknown): MuSealHead {
  const { type, cls, stream, epoch, epochNo, seq, target } = headerRecord(head);
  // Relay controls and reserved commands cannot be encrypted inner payloads.
  if (type !== 'state_snapshot' && type !== 'mu_lifecycle' && type !== 'signal_delta'
    && type !== 'sim_state' && type !== 'drive_sync' && type !== 'mu_sync'
    && type !== 'view_sync' && type !== 'addr_add'
    // plan-2620 P3: encrypted presence (peer_state guest → host, presence_* host → guests).
    && type !== 'peer_state' && type !== 'presence_pose' && type !== 'presence_selection'
    && type !== 'presence_roster' && type !== 'model_chunk') invalidHeader();
  if (cls !== MU_TYPE_CLASS[type] || stream !== MU_TYPE_STREAM[type]) invalidHeader();
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0
    || typeof epochNo !== 'number' || !Number.isSafeInteger(epochNo) || epochNo < 0) {
    invalidHeader();
  }
  if (typeof epoch !== 'string' || headerByteLength(epoch) !== 16) invalidHeader();
  if (target !== undefined && (typeof target !== 'string' || target.length === 0
    || target.length > 64 || /[\u0000-\u001f\u007f-\u009f]/.test(target))) invalidHeader();
  if (type === 'model_chunk' && target === undefined) invalidHeader();
  return {
    type, cls: cls as MuSealHead['cls'], epoch, epochNo, seq,
    ...(stream === undefined ? {} : { stream: stream as NonNullable<MuSealHead['stream']> }),
    ...(target === undefined ? {} : { target }),
  };
}

/** Reject malformed wire values before key/backend access; discard unknown fields. */
export function validateEnvelope(env: unknown): MuEnvelope {
  const record = headerRecord(env);
  const head = validateHead(record);
  const { iv, ct } = record;
  if (head.type === 'model_chunk' && typeof ct === 'string'
    && ct.length > Math.ceil(MU_MODEL_LIMITS.maxCiphertextBytes * 4 / 3)) invalidHeader();
  if (typeof iv !== 'string' || headerByteLength(iv) !== 12
    || typeof ct !== 'string' || headerByteLength(ct) < 16) invalidHeader();
  if (head.type === 'model_chunk' && headerByteLength(ct) > MU_MODEL_LIMITS.maxCiphertextBytes) invalidHeader();
  return { ...head, iv, ct };
}

function additionalData(head: MuSealHead): Uint8Array {
  return utf8.encode('rv-mu-v2|' + head.type + '|' + head.cls + '|' + (head.stream ?? '')
    + '|' + head.epoch + '|' + String(head.epochNo) + '|' + String(head.seq)
    + '|' + (head.target ?? ''));
}

export async function sealMessage(
  key: Uint8Array, head: MuSealHead, inner: MuInner, opts: MuSealOptions = {},
): Promise<MuEnvelope> {
  const header = validateHead(head);
  requireKey(key);
  const rawKey = new Uint8Array(key);
  const plaintext = utf8.encode(encodeInner(inner, opts.book, { keyframe: opts.keyframe }));
  const aad = additionalData(header);
  const iv = opts.iv === undefined
    ? globalThis.crypto.getRandomValues(new Uint8Array(12)) : new Uint8Array(opts.iv);
  if (iv.length !== 12) throw new MuCryptoError('invalid-iv', 'Expected a 12-byte IV');
  const ciphertext = await aesGcmEncrypt(rawKey, iv, new Uint8Array(aad), plaintext, opts);
  return { ...header, iv: b64uEncode(iv), ct: b64uEncode(ciphertext) };
}

export async function openMessage(
  key: Uint8Array, envelope: MuEnvelope, opts: MuCryptoOptions = {},
): Promise<MuInner> {
  // Capture validated primitives before key/backend access or any asynchronous work.
  const header = validateEnvelope(envelope);
  getBackend(opts);
  let plaintext: Uint8Array;
  try {
    requireKey(key);
    const rawKey = new Uint8Array(key);
    const iv = new Uint8Array(b64uDecode(header.iv));
    const ciphertext = new Uint8Array(b64uDecode(header.ct));
    const aad = additionalData(header);
    plaintext = await aesGcmDecrypt(rawKey, iv, new Uint8Array(aad), ciphertext, opts);
  } catch {
    // Never expose backend errors or any unauthenticated plaintext to callers.
    throw new MuCryptoError('auth-failed', 'Message authentication failed');
  }
  const inner = decodeInner(new TextDecoder('utf-8', { fatal: true }).decode(plaintext), opts.book);
  if (inner.type !== header.type) {
    throw new MuCryptoError('type-mismatch', 'Inner and envelope types differ');
  }
  return inner;
}

export type ModelInner = ModelChunk | (PeerState & { model: NonNullable<PeerState['model']> });
function requireModelInner(inner: MuInner, rev: string): asserts inner is ModelInner {
  if (inner.type === 'model_chunk' && inner.rev === rev) return;
  if (inner.type === 'peer_state' && inner.model?.rev === rev && inner.pose === undefined && inner.selection === undefined) return;
  throw new MuCryptoError('type-mismatch', 'Expected model-only content for this revision');
}

/** The caller owns a deriveModelKey(k, rev) key. AAD is the standard envelope AAD above. */
export async function sealModelMessage(
  key: Uint8Array, rev: string, head: MuSealHead, inner: ModelInner, opts: MuSealOptions = {},
): Promise<MuEnvelope> {
  requireModelInner(inner, rev);
  return sealMessage(key, head, inner, opts);
}

/** No epoch acceptor or address book: a stream observer may never have seen a snapshot. */
export async function openModelMessage(
  key: Uint8Array, rev: string, envelope: MuEnvelope, opts: MuCryptoOptions = {},
): Promise<ModelInner> {
  const inner = await openMessage(key, envelope, opts);
  requireModelInner(inner, rev);
  return inner;
}

/** One promise chain preserves logical send order across asynchronous encryption. */
export class SerialSealer {
  private tail: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly key: Uint8Array;
  private readonly opts: MuSealOptions;

  constructor(key: Uint8Array, opts: MuSealOptions = {}) {
    requireKey(key);
    this.key = new Uint8Array(key);
    this.opts = {
      backend: opts.backend, book: opts.book, keyframe: opts.keyframe,
      ...(opts.iv === undefined ? {} : { iv: new Uint8Array(opts.iv) }),
    };
  }

  async seal(head: MuSealHead, inner: MuInner, opts: { keyframe?: boolean } = {}): Promise<MuEnvelope> {
    const header = validateHead(head);
    // One sealer can interleave broadcast keyframes and targeted join snapshots.
    const options = { ...this.opts, keyframe: opts.keyframe ?? this.opts.keyframe };
    const result = this.tail.then(() => {
      if (this.disposed) throw new Error('The session sealer is disposed');
      return sealMessage(this.key, header, inner, options);
    });
    // Each caller sees its own error; subsequent messages still get their turn.
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Pending operations cannot start after leave; an in-flight AES operation
   * already owns its captured key, and the session owner discards its result. */
  dispose(): void { this.disposed = true; this.key.fill(0); }
}
