// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import {
  buildHeaderBytes, computeAad, DEFAULT_ITERATIONS, encryptedEnvelopeSize, hkdfInfoBytes, KDF_LINK_KEY,
  MAX_SHARE_KDF_ITERATIONS, parseEnvelopeHeader, randomBytes, type EncryptOptions,
} from './rv-crypto-utils';
import { sha256 } from '../engine/rv-sha256';

const IV = 12, PREFIX = 1 + IV + 4, TAG = 16;
const source = (bytes: Uint8Array) => bytes as BufferSource;

/** The header, AAD and key derivation are shared with the full-buffer RVE1 codec. */
export async function encryptBlobToEnvelope(plain: Blob, key: CryptoKey, opts: EncryptOptions): Promise<Blob> {
  const { signal, chunkSize = 0, kdf = 0, salt = randomBytes(16) } = opts;
  signal?.throwIfAborted();
  const expected = encryptedEnvelopeSize(plain.size, opts);
  const iterations = opts.iterations ?? (kdf === KDF_LINK_KEY ? 0 : DEFAULT_ITERATIONS);
  if (salt.length > 255 || !Number.isSafeInteger(iterations) || iterations > MAX_SHARE_KDF_ITERATIONS || (kdf === KDF_LINK_KEY ? iterations !== 0 : kdf !== 0 || iterations < 1)) {
    throw new Error('Invalid RVE1 parameters');
  }
  const step = chunkSize || Math.max(plain.size, 1);
  const count = Math.max(1, Math.ceil(plain.size / step));
  const header = buildHeaderBytes(chunkSize ? 1 : 0, iterations, salt, chunkSize, count, hkdfInfoBytes(opts.hkdfInfo), kdf);
  const hash = new Uint8Array(await sha256(source(header)));
  const parts: BlobPart[] = [header as BlobPart];
  for (let i = 0; i < count; i++) {
    signal?.throwIfAborted();
    const iv = opts.ivs?.[i] ?? randomBytes(IV);
    if (iv.length !== IV) throw new Error('Invalid IV length');
    const end = Math.min(plain.size, (i + 1) * step);
    let input: ArrayBuffer | null = await plain.slice(i * step, end).arrayBuffer();
    signal?.throwIfAborted();
    const pending = crypto.subtle.encrypt({
      name: 'AES-GCM', iv: source(iv), additionalData: source(computeAad(i, count, hash)),
    }, key, input);
    // WebCrypto has captured the input. Release our slice before awaiting the tagged result.
    input = null;
    const ct = await pending;
    const prefix = new Uint8Array(PREFIX);
    prefix[0] = IV;
    prefix.set(iv, 1);
    new DataView(prefix.buffer).setUint32(1 + IV, ct.byteLength, true);
    // Seal each frame immediately. No array of ciphertext buffers survives the loop.
    parts.push(new Blob([prefix, ct]));
    opts.onProgress?.(end, plain.size);
    signal?.throwIfAborted();
  }
  const envelope = new Blob(parts);
  if (envelope.size !== expected) throw new Error('Unexpected RVE1 size');
  return envelope;
}

export interface EnvelopeInput {
  prefix: Uint8Array;
  length: number;
  signal?: AbortSignal;
  readInto(target: Uint8Array): Promise<void>;
  finish(): Promise<void>;
}

function malformed(): never { throw new Error('Malformed RVE1 envelope'); }

/** Retain just frame zero while the password prompt retries. Only a verified key consumes the rest. */
export async function openEnvelopeStream(input: EnvelopeInput) {
  const { prefix, readInto, signal } = input;
  const bytes = new Uint8Array(20 + 255 + 255);
  bytes.set(prefix);
  await readInto(bytes.subarray(prefix.length, 11));
  const infoAt = 11 + bytes[10];
  await readInto(bytes.subarray(11, infoAt + 1));
  const end = infoAt + 1 + bytes[infoAt] + 8;
  await readInto(bytes.subarray(infoAt + 1, end));
  const header = await parseEnvelopeHeader(bytes.subarray(0, end));
  const { flags, chunkCount, chunkSize, headerHash } = header;
  const total = input.length - end - chunkCount * (PREFIX + TAG);
  if (total < 0 || header.iterations > MAX_SHARE_KDF_ITERATIONS) malformed();
  if (flags === 0) {
    if (chunkSize !== 0 || chunkCount !== 1) malformed();
  } else if (flags !== 1 || !chunkSize || chunkSize > 0xffffffff - TAG
    || Math.max(1, Math.ceil(total / chunkSize)) !== chunkCount) malformed();

  const step = chunkSize || total;
  const frame = new Uint8Array(Math.min(step, total) + TAG);
  const fields = new Uint8Array(PREFIX);
  async function readFrame(i: number) {
    await readInto(fields);
    const size = new DataView(fields.buffer).getUint32(1 + IV, true);
    if (fields[0] !== IV || size !== Math.min(step, total - i * step) + TAG) malformed();
    const body = frame.subarray(0, size);
    await readInto(body);
    const algorithm = {
      name: 'AES-GCM', iv: fields.subarray(1, 1 + IV), additionalData: source(computeAad(i, chunkCount, headerHash)),
    };
    return (key: CryptoKey) => crypto.subtle.decrypt(algorithm, key, body);
  }

  const first = await readFrame(0);
  let consumed = false;
  async function decrypt(key: CryptoKey): Promise<ArrayBuffer | null> {
    signal?.throwIfAborted();
    if (consumed) malformed();
    let initial: ArrayBuffer | null;
    try { initial = await first(key); }
    catch (e) {
      signal?.throwIfAborted();
      if (e instanceof Error && e.name === 'OperationError') return null;
      throw e;
    }
    signal?.throwIfAborted();
    consumed = true;
    // For an old single frame WebCrypto already returned the exact output buffer.
    const out = chunkCount === 1 ? new Uint8Array(initial) : new Uint8Array(total);
    if (chunkCount > 1) out.set(new Uint8Array(initial));
    initial = null;
    for (let i = 1; i < chunkCount; i++) {
      const open = await readFrame(i);
      out.set(new Uint8Array(await open(key)), i * step);
      signal?.throwIfAborted();
    }
    await input.finish();
    signal?.throwIfAborted();
    return out.buffer;
  }
  return { header, decrypt, signal };
}

export type StreamEnvelope = Awaited<ReturnType<typeof openEnvelopeStream>>;
