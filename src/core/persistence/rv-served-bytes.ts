// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-served-bytes.ts — THE decrypt seam of a hosted deploy (plan-759 F6).
 *
 * A hosted deploy publishes every GLB of the served project as an RVE1
 * envelope under its own name. Whatever fetches document bytes — the served
 * project's backend, the model cache, a blob URL handed to a thumbnail — goes
 * through {@link fetchServedBytes} / {@link decryptServedBytes}, which turn an
 * envelope back into a GLB with the key the boot gate derived, and pass plain
 * bytes through untouched. One place, so no fetch path can hand ciphertext to
 * `GLTFLoader.parse` by omission.
 *
 * The key is held per SALT: every envelope of one publish shares the salt the
 * probe in settings.json carries, so a key derived from the probe opens all of
 * them, and an envelope with another salt (a second served project in the same
 * tab, `project-store` caches backends per base URL) is simply "no key yet"
 * rather than a wrong-key failure (F13).
 */

import { getAppConfig } from '../rv-app-config';
import {
  authenticatedBytes, byteOriginOf, carryByteOrigin, checkCodeBytes, hasAuthenticatedEnvelope,
  readTrackedBody, UNKNOWN_BYTE_ORIGIN,
} from '../engine/rv-script-trust';
import { isEncryptedEnvelope } from './rv-crypto-format';

/** An envelope reached a fetch path before the gate handed over a key for its salt. */
export class EncryptedWithoutKeyError extends Error {
  readonly code = 'encrypted-without-key' as const;
  constructor(readonly url: string) {
    super(`Encrypted document without a session key: ${url}`);
    this.name = 'EncryptedWithoutKeyError';
  }
}

/** Loading-overlay line shown while an encrypted model file is being decrypted. */
export const DECRYPTING_MODEL_LABEL = 'Decrypting model file…';

/**
 * The loading-overlay line for these downloaded bytes when they still need
 * decrypting (an RVE1 envelope), else null — so the message is shown only for
 * a step that really happens.
 */
export function decryptingStatusFor(bytes: ArrayBuffer | Uint8Array): string | null {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return isEncryptedEnvelope(view) ? DECRYPTING_MODEL_LABEL : null;
}

const _keys = new Map<string, CryptoKey>();
let deploySalt: string | undefined;

export function saltHex(salt: Uint8Array): string {
  let s = '';
  for (const b of salt) s += b.toString(16).padStart(2, '0');
  return s;
}

/** Remember the key the gate verified for this salt (one per publish). */
export function setSessionKey(salt: Uint8Array | string, key: CryptoKey): void {
  const id = typeof salt === 'string' ? salt : saltHex(salt);
  _keys.set(id, key);
  if (isEncryptedDeploy()) deploySalt = id;
}

/** The verified key for this salt, or null when the gate has not run for it. */
export function getSessionKey(salt: Uint8Array | string): CryptoKey | null {
  return _keys.get(typeof salt === 'string' ? salt : saltHex(salt)) ?? null;
}

/** Forget every key (tests; a future "lock" action). */
export function clearSessionKeys(): void {
  _keys.clear();
  deploySalt = undefined;
}

/** True when this deploy's settings.json declares encrypted documents. */
export function isEncryptedDeploy(): boolean {
  return getAppConfig().encryption?.enabled === true;
}

/** Names cannot identify plain glTF (plugins 5a, D-sec-f4-plain-by-content). */
function isGltfDocument(view: Uint8Array): boolean {
  if (view[0] === 0x67 && view[1] === 0x6c && view[2] === 0x54 && view[3] === 0x46) return true;
  let i = view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf ? 3 : 0;
  while (view[i] === 32 || view[i] === 9 || view[i] === 10 || view[i] === 13) i++;
  if (view[i] !== 0x7b) return false;
  try {
    const json = JSON.parse(new TextDecoder().decode(view));
    return typeof json.asset === 'object' && json.asset !== null;
  } catch { return false; }
}

/**
 * Plain glTF lacks authentication (plugins 5a, D-sec-f4-plain-by-content). RVE1 needs the
 * session key of its salt; without one this throws
 * {@link EncryptedWithoutKeyError} instead of returning ciphertext.
 */
export async function decryptServedBytes(bytes: ArrayBuffer | Uint8Array, url = ''): Promise<ArrayBuffer> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isEncryptedEnvelope(view)) {
    const plain = bytes instanceof Uint8Array
      ? (view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer)
      : bytes;
    const origin = byteOriginOf(view.buffer);
    // Only authenticated bytes retain trust on blob reread (plugins 5a, D-Beleg).
    if (isEncryptedDeploy() && origin.originClass !== 'local-input'
      && !hasAuthenticatedEnvelope(origin) && isGltfDocument(view)) {
      carryByteOrigin(plain, UNKNOWN_BYTE_ORIGIN);
      return plain;
    }
    await checkCodeBytes(origin, view.buffer as ArrayBuffer, url);
    if (plain !== view.buffer && view.byteLength === view.buffer.byteLength) carryByteOrigin(plain, origin);
    return plain;
  }
  const { parseEnvelopeHeader, decryptEnvelope } = await import('./rv-crypto-utils');
  const header = await parseEnvelopeHeader(view);
  if (isEncryptedDeploy() && deploySalt && saltHex(header.salt) !== deploySalt) throw new EncryptedWithoutKeyError(url);
  const key = getSessionKey(header.salt);
  if (!key) throw new EncryptedWithoutKeyError(url);
  const plain = await decryptEnvelope(view, key);
  // AES-GCM authenticates the plaintext derived from exactly this envelope.
  await authenticatedBytes(bytes, plain, url);
  return plain;
}

/**
 * `fetch` + {@link decryptServedBytes}. The one call every GLB byte path of a
 * served project makes. Throws on a non-2xx response like the callers it
 * replaced did.
 */
export async function fetchServedBytes(url: string, init?: RequestInit, fetchImpl: typeof fetch = fetch): Promise<ArrayBuffer> {
  const resp = await fetchImpl(url, init);
  if (!resp.ok) throw new Error(`GLB fetch failed (${resp.status}) for ${url}`);
  return decryptServedBytes(await readTrackedBody(resp, { stream: false }), url);
}
