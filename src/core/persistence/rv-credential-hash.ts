// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Credential operations used by on-demand document locks. */
import { MAX_SHARE_KDF_ITERATIONS } from './rv-crypto-utils';

function bs(bytes: Uint8Array): BufferSource { return bytes as unknown as BufferSource; }

/** Generic credential digest; callers store only salt, work factor and digest. */
export async function deriveCredentialHash(secret: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > MAX_SHARE_KDF_ITERATIONS || salt.length < 16) {
    throw new Error('Invalid credential derivation parameters');
  }
  const key = await crypto.subtle.importKey('raw', bs(new TextEncoder().encode(secret.normalize('NFC'))), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: bs(salt), iterations }, key, 256));
}

/** Compare every byte without an early exit on a differing byte. */
export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) difference |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return difference === 0;
}

