// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-crypto-utils.ts — zero-knowledge AES-256-GCM encryption for password-
 * protected private WebViewer deploys (plan-267).
 *
 * GENERIC by design: lives in the PUBLIC repo so ONE implementation serves both
 * the browser runtime (`crypto.subtle`, password gate → decrypt) and the Node
 * publish pipeline (`node:crypto.webcrypto`, scripts/_bunny-lib.mjs → encrypt).
 * Because both sides call the identical WebCrypto API there is no C#↔TS interop
 * surface and the encrypt/decrypt halves can never drift. Uses only WebCrypto,
 * available identically in browsers and Node 16+. Must never import feature types.
 *
 * Key = HKDF-SHA256( PBKDF2-SHA256(NFC(password), salt, iters) ‖ fragmentSecret )
 * Two factors, BOTH mandatory: the 32-byte fragment secret travels only in the
 * URL (`#k=...`, never sent to the server), the password only in the user's head.
 * Neither factor alone derives the key. See plan-267 §2.4.
 *
 * Envelope integrity: every chunk is AES-GCM-sealed with Additional Authenticated
 * Data binding it to (magic, chunkIndex, chunkCount, SHA-256(header)). This blocks
 * header tampering, chunk reordering and truncation — a valid chunk cannot be
 * spliced to another position or file, and a shortened stream fails to verify.
 *
 * SOURCE: scripts/lib/rv-crypto.mjs — keep in sync (golden vectors).
 * Hosted link-key mode (plan-2310) uses HKDF over the fragment alone (KDF 1).
 */

// ─── Format constants ────────────────────────────────────────────────────

import { ENVELOPE_MAGIC as MAGIC, FRAGMENT_BYTES, KDF_LINK_KEY, isEncryptedEnvelope } from './rv-crypto-format';
export { FRAGMENT_BYTES, KDF_LINK_KEY, bytesToBase64Url, base64UrlToBytes, parseFragmentSecret, isEncryptedEnvelope } from './rv-crypto-format';
/** HKDF domain-separation label (also SHA-256 length invariant for AAD). */
const HKDF_INFO = new TextEncoder().encode('rv-webviewer-glb-v1');
/** PBKDF2 output length in bits (feeds the HKDF IKM alongside the fragment). */
const PBKDF2_BITS = 256;
/** OWASP-aligned default PBKDF2 iteration count (Dec-2022 guidance). */
export const DEFAULT_ITERATIONS = 600_000;
/** Default chunk size for large payloads (16 MiB). 0 in opts = single buffer. */
export const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024;
/** AES-GCM IV length in bytes (96 bit, the only size WebCrypto/.NET accept). */
const IV_BYTES = 12;
/** KDF identifier stored in the header (0 = PBKDF2-SHA256). */
const KDF_PBKDF2 = 0;
/** Header flag: payload is split into multiple chunks. */
const FLAG_CHUNKED = 0x01;
/** AES-GCM authentication tag length in bytes (WebCrypto default, 128 bit). */
const GCM_TAG_BYTES = 16;
/**
 * Upper bound on the PBKDF2 iterations a SHARED envelope may demand (plan-560).
 * The header of a `?glb=` file is written by whoever hosts it, and its
 * iteration count (up to 2^31-1) is work this tab would do before it can even
 * say "wrong password". The share CLI writes {@link DEFAULT_ITERATIONS}; above
 * this limit the share path refuses without deriving anything.
 */
export const MAX_SHARE_KDF_ITERATIONS = 1_000_000;

// ─── Small byte helpers ────────────────────────────────────────────────────

/** Cryptographically random bytes. Fills in 64 KiB slices (getRandomValues cap). */
export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  const MAX = 65536;
  for (let o = 0; o < n; o += MAX) {
    crypto.getRandomValues(b.subarray(o, Math.min(o + MAX, n)));
  }
  return b;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function asBytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

/**
 * WebCrypto's DOM types demand ArrayBuffer-backed views, but TS 5.7 widens most
 * `Uint8Array` producers (`subarray`, `slice`, `TextEncoder.encode`) to
 * `ArrayBufferLike`. Narrow at the call boundary — the runtime bytes are fine.
 */
function bs(b: Uint8Array): BufferSource {
  return b as unknown as BufferSource;
}

// ─── Key derivation (2-factor) ─────────────────────────────────────────────

/**
 * Derive the AES-256-GCM master key from password + fragment secret. The
 * password is NFC-normalized so the same passphrase typed on macOS (NFD) and
 * Windows (NFC) yields identical bytes. Expensive by design (PBKDF2); derive
 * once at the gate and reuse the returned key for probe + full decrypt.
 */
export async function deriveMasterKey(
  password: string,
  fragmentSecret: Uint8Array,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  if (fragmentSecret.length !== FRAGMENT_BYTES) {
    throw new Error(`fragment secret must be ${FRAGMENT_BYTES} bytes, got ${fragmentSecret.length}`);
  }
  const pwBytes = new TextEncoder().encode(password.normalize('NFC'));
  const pwKey = await crypto.subtle.importKey('raw', bs(pwBytes), 'PBKDF2', false, ['deriveBits']);
  const pwBits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: bs(salt), iterations }, pwKey, PBKDF2_BITS),
  );
  // IKM = fragmentSecret(32) ‖ pbkdf2Bits(32); fixed field widths => unambiguous.
  const ikm = concatBytes([fragmentSecret, pwBits]);
  const hkdfKey = await crypto.subtle.importKey('raw', bs(ikm), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: bs(salt), info: bs(HKDF_INFO) },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

// ─── Envelope header ───────────────────────────────────────────────────────

/** Parsed, validated envelope header plus offsets needed to read the chunks. */
export interface EnvelopeHeader {
  flags: number;
  kdf: number;
  iterations: number;
  salt: Uint8Array;
  hkdfInfo: Uint8Array;
  chunkSize: number;
  chunkCount: number;
  /** Byte length of the header (where the first chunk framing begins). */
  headerLength: number;
  /** SHA-256 of the exact header bytes — bound into every chunk's AAD. */
  headerHash: Uint8Array;
}

/** Fixed plaintext of the key probe a hosted deploy writes into settings.json (plan-759 F5). */
export const PROBE_PLAINTEXT = 'realvirtual-key-probe-v1';
/** `hkdfInfo` of the probe envelope — never a file path. */
export const PROBE_INFO = 'probe';

/**
 * The header's `hkdfInfo` field (plan-759 F6b). Key derivation ignores it —
 * Both derivations always use the constant `HKDF_INFO`, so one key
 * opens every file of a publish — but the field is part of the header hash and
 * therefore of every chunk's AAD. A hosted deploy writes each file's `p/`-
 * relative path here, which makes chunks of two files under the same key
 * structurally non-interchangeable. `undefined` keeps the plan-267 constant
 * (and the frozen golden vector). Max 255 bytes (one length byte).
 */
export function hkdfInfoBytes(info: string | Uint8Array | undefined | null): Uint8Array {
  if (info === undefined || info === null) return HKDF_INFO;
  const bytes = typeof info === 'string' ? new TextEncoder().encode(info) : info;
  if (bytes.length > 255) throw new Error(`hkdfInfo must be at most 255 bytes, got ${bytes.length}`);
  return bytes;
}

export function buildHeaderBytes(
  flags: number,
  iterations: number,
  salt: Uint8Array,
  chunkSize: number,
  chunkCount: number,
  info: Uint8Array = HKDF_INFO,
  kdf: number = KDF_PBKDF2,
): Uint8Array {
  const len = 4 + 1 + 1 + 4 + 1 + salt.length + 1 + info.length + 4 + 4;
  const out = new Uint8Array(len);
  const dv = new DataView(out.buffer);
  let o = 0;
  out.set(MAGIC, o); o += 4;
  out[o++] = flags;
  out[o++] = kdf;
  dv.setUint32(o, iterations, true); o += 4;
  out[o++] = salt.length;
  out.set(salt, o); o += salt.length;
  out[o++] = info.length;
  out.set(info, o); o += info.length;
  dv.setUint32(o, chunkSize, true); o += 4;
  dv.setUint32(o, chunkCount, true); o += 4;
  return out;
}

/** Parse and validate the header. Throws "malformed envelope" on any overrun. */
export async function parseEnvelopeHeader(data: ArrayBuffer | Uint8Array): Promise<EnvelopeHeader> {
  const b = asBytes(data);
  const fail = (): never => { throw new Error('malformed envelope'); };
  if (b.length < 4 || !isEncryptedEnvelope(b)) fail();
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 4;
  const need = (n: number) => { if (o + n > b.length) fail(); };
  need(2 + 4);
  const flags = b[o++];
  const kdf = b[o++];
  if (kdf !== KDF_PBKDF2 && kdf !== KDF_LINK_KEY) throw new Error('unsupported kdf');
  const iterations = dv.getUint32(o, true); o += 4;
  need(1);
  const saltLen = b[o++];
  need(saltLen);
  const salt = b.slice(o, o + saltLen); o += saltLen;
  need(1);
  const infoLen = b[o++];
  need(infoLen);
  const hkdfInfo = b.slice(o, o + infoLen); o += infoLen;
  need(8);
  const chunkSize = dv.getUint32(o, true); o += 4;
  const chunkCount = dv.getUint32(o, true); o += 4;
  if ((kdf === KDF_PBKDF2 ? iterations <= 0 : iterations !== 0) || chunkCount <= 0) fail();
  const headerLength = o;
  const headerHash = new Uint8Array(await crypto.subtle.digest('SHA-256', bs(b.slice(0, headerLength))));
  return { flags, kdf, iterations, salt, hkdfInfo, chunkSize, chunkCount, headerLength, headerHash };
}

// ─── AAD ─────────────────────────────────────────────────────────────────

export function computeAad(chunkIndex: number, chunkCount: number, headerHash: Uint8Array): Uint8Array {
  const aad = new Uint8Array(4 + 4 + 4 + headerHash.length);
  const dv = new DataView(aad.buffer);
  aad.set(MAGIC, 0);
  dv.setUint32(4, chunkIndex, true);
  dv.setUint32(8, chunkCount, true);
  aad.set(headerHash, 12);
  return aad;
}

// ─── Encrypt / decrypt ─────────────────────────────────────────────────────

export interface EncryptOptions {
  /** Envelope KDF. Prefer encryptGlbLinkKey for hosted link-key mode. */
  kdf?: 0 | 1;
  /** PBKDF2/HKDF salt (public). Random 16 bytes when omitted. */
  salt?: Uint8Array;
  /** Header iterations: KDF 0 defaults to DEFAULT_ITERATIONS; KDF 1 requires 0. */
  iterations?: number;
  /** Chunk size in bytes; 0/undefined = single buffer. Large GLBs use {@link DEFAULT_CHUNK_SIZE}. */
  chunkSize?: number;
  /** Test/deterministic use ONLY — explicit per-chunk IVs. Production omits (random IVs). */
  ivs?: Uint8Array[];
  /** Header `hkdfInfo` (plan-759 F6b): the file's deploy-relative path. Omitted = plan-267 constant. */
  hkdfInfo?: string | Uint8Array;
  /** Plaintext bytes completed, emitted after each chunk (including empty input). */
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/** Exact RVE1 size, including the authenticated empty chunk for empty input. */
export function encryptedEnvelopeSize(plainBytes: number, opts: EncryptOptions = {}): number {
  if (!Number.isSafeInteger(plainBytes) || plainBytes < 0) throw new RangeError('Invalid plaintext size');
  const chunkSize = opts.chunkSize ?? 0;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 0 || chunkSize > 0xffffffff) throw new RangeError('Invalid chunk size');
  const count = chunkSize > 0 ? Math.max(1, Math.ceil(plainBytes / chunkSize)) : 1;
  const size = 20 + (opts.salt?.length ?? 16) + hkdfInfoBytes(opts.hkdfInfo).length
    + plainBytes + count * (1 + IV_BYTES + 4 + GCM_TAG_BYTES);
  if (!Number.isSafeInteger(size) || count > 0xffffffff) throw new RangeError('Envelope is too large');
  return size;
}

function checkEncryptionAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Encryption aborted', 'AbortError');
}

/**
 * Encrypt a payload into an RVE1 envelope using a pre-derived key. `salt` and
 * `iterations` are embedded in the header so the reader can re-derive; they must
 * match the key. Prefer {@link encryptGlb} unless you already hold the key.
 */
export async function encryptToEnvelope(
  plain: ArrayBuffer | Uint8Array,
  key: CryptoKey,
  opts: EncryptOptions = {},
): Promise<ArrayBuffer> {
  checkEncryptionAbort(opts.signal);
  const outputSize = encryptedEnvelopeSize(asBytes(plain).length, opts);
  const data = asBytes(plain);
  const salt = opts.salt ?? randomBytes(16);
  const kdf = opts.kdf ?? KDF_PBKDF2;
  const iterations = opts.iterations ?? (kdf === KDF_LINK_KEY ? 0 : DEFAULT_ITERATIONS);
  if (kdf !== KDF_PBKDF2 && kdf !== KDF_LINK_KEY) throw new Error('unsupported kdf');
  if (kdf === KDF_LINK_KEY && iterations !== 0) throw new Error('malformed envelope');
  const chunked = opts.chunkSize !== undefined && opts.chunkSize > 0;
  const chunkSize = chunked ? (opts.chunkSize as number) : 0;
  const step = chunked ? chunkSize : Math.max(data.length, 1);
  const chunkCount = chunked ? Math.max(1, Math.ceil(data.length / step)) : 1;
  const flags = chunked ? FLAG_CHUNKED : 0x00;

  const header = buildHeaderBytes(flags, iterations, salt, chunkSize, chunkCount, hkdfInfoBytes(opts.hkdfInfo), kdf);
  const headerHash = new Uint8Array(await crypto.subtle.digest('SHA-256', bs(header)));

  checkEncryptionAbort(opts.signal);
  const out = new Uint8Array(outputSize);
  const view = new DataView(out.buffer);
  out.set(header);
  let offset = header.length;
  for (let i = 0; i < chunkCount; i++) {
    checkEncryptionAbort(opts.signal);
    const start = i * step;
    const slice = data.subarray(start, Math.min(start + step, data.length));
    const iv = opts.ivs?.[i] ?? randomBytes(IV_BYTES);
    if (iv.length !== IV_BYTES) throw new Error(`iv must be ${IV_BYTES} bytes`);
    const aad = computeAad(i, chunkCount, headerHash);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bs(iv), additionalData: bs(aad) }, key, bs(slice)),
    );
    checkEncryptionAbort(opts.signal);
    out[offset++] = IV_BYTES;
    out.set(iv, offset); offset += IV_BYTES;
    view.setUint32(offset, ct.length, true); offset += 4;
    out.set(ct, offset); offset += ct.length;
    opts.onProgress?.(Math.min(start + step, data.length), data.length);
    checkEncryptionAbort(opts.signal);
    if (i + 1 < chunkCount) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return out.buffer as ArrayBuffer;
}

/**
 * Decrypt an RVE1 envelope with a pre-derived key. Throws on wrong key, tampered
 * header/ciphertext, reordered or truncated chunks (all surface as GCM auth
 * failures) and on structural corruption ("malformed envelope").
 */
export async function decryptEnvelope(data: ArrayBuffer | Uint8Array, key: CryptoKey): Promise<ArrayBuffer> {
  const header = await parseEnvelopeHeader(data);
  const b = asBytes(data);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const fail = (): never => { throw new Error('malformed envelope'); };

  // Pass 1 — framing only: validate the structure and size the output, so the
  // plaintext is written into ONE pre-allocated buffer instead of a list of
  // chunks plus a concatenated copy (plan-560: peak ~2× + 1 chunk, was ~3×).
  const frames: { iv: number; ct: number; ctLen: number }[] = [];
  let total = 0;
  let o = header.headerLength;
  for (let i = 0; i < header.chunkCount; i++) {
    if (o + 1 > b.length) fail();
    const ivLen = b[o++];
    if (ivLen !== IV_BYTES || o + IV_BYTES + 4 > b.length) fail();
    const ivAt = o; o += IV_BYTES;
    const ctLen = dv.getUint32(o, true); o += 4;
    if (o + ctLen > b.length || ctLen < GCM_TAG_BYTES) fail();
    frames.push({ iv: ivAt, ct: o, ctLen });
    total += ctLen - GCM_TAG_BYTES;
    o += ctLen;
  }
  if (o !== b.length) fail(); // trailing bytes => tampering

  // Pass 2 — decrypt every chunk straight into its slot of the output.
  const out = new Uint8Array(total);
  let w = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const aad = computeAad(i, header.chunkCount, header.headerHash);
    const pt = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bs(b.subarray(f.iv, f.iv + IV_BYTES)), additionalData: bs(aad) },
      key,
      bs(b.subarray(f.ct, f.ct + f.ctLen)),
    ));
    out.set(pt, w);
    w += pt.length;
  }
  return out.buffer as ArrayBuffer;
}

/**
 * Cheap password/key check for the gate: decrypt ONLY the first chunk. Returns
 * true when the key is correct. Note a later chunk may still be corrupt — the
 * full {@link decryptEnvelope} must run before trusting the payload.
 */
export async function verifyKey(data: ArrayBuffer | Uint8Array, key: CryptoKey): Promise<boolean> {
  try {
    const header = await parseEnvelopeHeader(data);
    const b = asBytes(data);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let o = header.headerLength;
    if (b[o] !== IV_BYTES) return false;
    o += 1;
    const iv = b.slice(o, o + IV_BYTES); o += IV_BYTES;
    const ctLen = dv.getUint32(o, true); o += 4;
    if (o + ctLen > b.length) return false;
    const ct = b.slice(o, o + ctLen);
    const aad = computeAad(0, header.chunkCount, header.headerHash);
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bs(iv), additionalData: bs(aad) }, key, bs(ct));
    return true;
  } catch {
    return false;
  }
}

// ─── High-level convenience (password + fragment) ──────────────────────────

/** Derive the key and encrypt in one call (used by the Node publish pipeline). */
export async function encryptGlb(
  plain: ArrayBuffer | Uint8Array,
  password: string,
  fragmentSecret: Uint8Array,
  opts: EncryptOptions = {},
): Promise<ArrayBuffer> {
  checkEncryptionAbort(opts.signal);
  const salt = opts.salt ?? randomBytes(16);
  const iterations = opts.iterations ?? DEFAULT_ITERATIONS;
  const key = await deriveMasterKey(password, fragmentSecret, salt, iterations);
  return encryptToEnvelope(plain, key, { ...opts, salt, iterations, kdf: KDF_PBKDF2 });
}

/** Parse the header, derive the key from its salt/iterations, and decrypt. */
export async function decryptGlb(
  data: ArrayBuffer | Uint8Array,
  password: string,
  fragmentSecret: Uint8Array,
): Promise<ArrayBuffer> {
  const header = await parseEnvelopeHeader(data);
  if (header.kdf !== KDF_PBKDF2) throw new Error('unsupported kdf');
  const key = await deriveMasterKey(password, fragmentSecret, header.salt, header.iterations);
  return decryptEnvelope(data, key);
}

/** Hosted link-key mode: the fragment is the entire IKM; file info stays AAD-only. */
export async function deriveLinkKey(fragmentSecret: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  if (fragmentSecret.length !== FRAGMENT_BYTES) {
    throw new Error(`fragment secret must be ${FRAGMENT_BYTES} bytes, got ${fragmentSecret.length}`);
  }
  const hkdfKey = await crypto.subtle.importKey('raw', bs(fragmentSecret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: bs(salt), info: bs(HKDF_INFO) },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptGlbLinkKey(
  plain: ArrayBuffer | Uint8Array,
  fragmentSecret: Uint8Array,
  opts: EncryptOptions = {},
): Promise<ArrayBuffer> {
  checkEncryptionAbort(opts.signal);
  if (opts.iterations !== undefined && opts.iterations !== 0) throw new Error('malformed envelope');
  const salt = opts.salt ?? randomBytes(16);
  const key = await deriveLinkKey(fragmentSecret, salt);
  return encryptToEnvelope(plain, key, { ...opts, salt, kdf: KDF_LINK_KEY, iterations: 0 });
}

export async function decryptGlbLinkKey(
  data: ArrayBuffer | Uint8Array,
  fragmentSecret: Uint8Array,
): Promise<ArrayBuffer> {
  const header = await parseEnvelopeHeader(data);
  if (header.kdf !== KDF_LINK_KEY) throw new Error('unsupported kdf');
  const key = await deriveLinkKey(fragmentSecret, header.salt);
  return decryptEnvelope(data, key);
}
