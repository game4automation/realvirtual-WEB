// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { MU_MODEL_LIMITS, type ModelChunk } from './rv-mu-protocol';

export const isModelRevision = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/** Padded RFC 4648 base64; deliberately distinct from the envelope's base64url. */
export function encodeModelBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

/** Validate length and canonical unused bits before allocating decoded bytes. */
export function validModelChunk(chunk: ModelChunk): boolean {
  const { chunkBytes, maxPlainBytes } = MU_MODEL_LIMITS;
  if (!isModelRevision(chunk.rev) || !Number.isSafeInteger(chunk.byteLength) || chunk.byteLength < 1
    || chunk.byteLength > maxPlainBytes || chunk.total !== Math.ceil(chunk.byteLength / chunkBytes)
    || !Number.isSafeInteger(chunk.index) || chunk.index < 0 || chunk.index >= chunk.total) return false;
  const size = Math.min(chunkBytes, chunk.byteLength - chunk.index * chunkBytes);
  if (typeof chunk.bytes !== 'string' || chunk.bytes.length !== 4 * Math.ceil(size / 3)
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(chunk.bytes)) return false;
  const pad = size % 3 === 1 ? 2 : size % 3 === 2 ? 1 : 0;
  if ((chunk.bytes.endsWith('==') ? 2 : chunk.bytes.endsWith('=') ? 1 : 0) !== pad) return false;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  return !pad || (alphabet.indexOf(chunk.bytes[chunk.bytes.length - pad - 1]) & (pad === 2 ? 15 : 3)) === 0;
}

/** Call only after strict model_chunk validation. */
export function decodeModelBytes(bytes: string): Uint8Array {
  return Uint8Array.from(atob(bytes), c => c.charCodeAt(0));
}
