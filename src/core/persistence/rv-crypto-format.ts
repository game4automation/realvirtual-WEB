// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Synchronous link-secret capture and envelope recognition; no cryptographic operations. */

/** Envelope magic "RVE1" (realvirtual encrypted, v1). */
export const ENVELOPE_MAGIC = new Uint8Array([0x52, 0x56, 0x45, 0x31]);
const MAGIC = ENVELOPE_MAGIC;
/** Fragment secret length in bytes (256-bit URL factor). */
export const FRAGMENT_BYTES = 32;
/** Hosted-only HKDF-SHA256 over the 32-byte fragment (no password). */
export const KDF_LINK_KEY = 1;

// ─── base64url ─────────────────────────────────────────────────────────────

/** Encode bytes as URL-safe base64 without padding (for the `#k=` fragment). */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decode URL-safe base64 (padding optional). Throws on invalid input. */
export function base64UrlToBytes(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ─── Fragment secret ─────────────────────────────────────────────────────

/**
 * Extract the `k=` fragment secret from a `location.hash` value. Returns null
 * when absent, non-decodable, or not exactly {@link FRAGMENT_BYTES} bytes — all
 * of which the caller must treat as "incomplete link", never as an exception.
 * Read this FIRST, before any network request, then clear the hash (plan-267 F6).
 */
export function parseFragmentSecret(hash: string): Uint8Array | null {
  if (!hash) return null;
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!body) return null;
  let token: string | null = null;
  for (const part of body.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq) === 'k') {
      token = part.slice(eq + 1);
      break;
    }
  }
  if (token === null || token === '') return null;
  try {
    const bytes = base64UrlToBytes(token);
    return bytes.length === FRAGMENT_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

/** True when `data` begins with the RVE1 magic. */
export function isEncryptedEnvelope(data: ArrayBuffer | Uint8Array): boolean {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data);
  return b.length >= 4 && b[0] === MAGIC[0] && b[1] === MAGIC[1] && b[2] === MAGIC[2] && b[3] === MAGIC[3];
}

