// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 9.6: the frozen HKDF / AES-GCM vectors are identical on WebCrypto and the lazy noble
// fallback, and noble is only loaded when the page has no crypto.subtle (insecure LAN origin).
import { afterEach, describe, expect, it, vi } from 'vitest';
import vectors from './fixtures/mu-protocol-vectors.json';

const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map(b => parseInt(b, 16)));
const toHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const enc = new TextEncoder();
const realCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;

function withoutSubtle(): void {
  const c = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: c.getRandomValues.bind(c) } });
}
afterEach(() => { Object.defineProperty(globalThis, 'crypto', realCrypto); vi.resetModules(); });

describe('mu crypto backends (plan-2620 9.6)', () => {
  it.each(['webcrypto', 'js'] as const)('derives the frozen session and share keys on %s', async backend => {
    const m = await import('../src/core/multiuser/rv-mu-crypto');
    const k = hex(vectors.hkdf.ikmHex);
    expect(m.b64uEncode(await m.deriveSessionKey(k, vectors.hkdf.joinCode, { backend }))).toBe(vectors.hkdf.sessionKeyB64u);
    expect(m.b64uEncode(await m.deriveShareKey(k, vectors.hkdf.shareKeyId, { backend }))).toBe(vectors.hkdf.shareKeyB64u);
  });

  it.each(['webcrypto', 'js'] as const)('AES-256-GCM matches the frozen ciphertext and opens on %s', async backend => {
    const m = await import('../src/core/multiuser/rv-mu-crypto');
    const v = vectors.aesGcm;
    const key = m.b64uDecode(v.keyB64u);
    const sealed = await m.aesGcmEncrypt(key, hex(v.ivHex), enc.encode(v.aad), enc.encode(v.plaintext), { backend });
    expect(toHex(sealed)).toBe(v.ciphertextHex);
    const opened = await m.aesGcmDecrypt(key, hex(v.ivHex), enc.encode(v.aad), hex(v.ciphertextHex), { backend });
    expect(new TextDecoder().decode(opened)).toBe(v.plaintext);
    const tampered = hex(v.ciphertextHex); tampered[0] ^= 1;
    await expect(m.aesGcmDecrypt(key, hex(v.ivHex), enc.encode(v.aad), tampered, { backend })).rejects.toThrow();
  });

  it('never loads noble while crypto.subtle exists', async () => {
    vi.resetModules();
    const m = await import('../src/core/multiuser/rv-mu-crypto');
    await m.deriveSessionKey(hex(vectors.hkdf.ikmHex), 'ROOM01');
    await m.sha256(new Uint8Array([1, 2, 3]));
    expect(m.getBackend()).toBe('webcrypto');
    expect(m.isNobleLoaded()).toBe(false);
  });

  it('loads noble exactly when crypto.subtle is missing and still meets the vectors', async () => {
    vi.resetModules();
    const m = await import('../src/core/multiuser/rv-mu-crypto');
    withoutSubtle();
    expect(m.isNobleLoaded()).toBe(false);
    expect(m.getBackend()).toBe('js');
    expect(m.b64uEncode(await m.deriveSessionKey(hex(vectors.hkdf.ikmHex), vectors.hkdf.joinCode))).toBe(vectors.hkdf.sessionKeyB64u);
    expect(m.isNobleLoaded()).toBe(true);
    expect(toHex(await m.sha256(enc.encode('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
