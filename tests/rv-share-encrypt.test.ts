// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { base64UrlToBytes, decryptGlb, encryptToEnvelope, parseEnvelopeHeader, DEFAULT_ITERATIONS, MAX_SHARE_KDF_ITERATIONS } from '../src/core/persistence/rv-crypto-utils';
import { encryptShareGlb, envelopeSizeFor, fitsShareSizeBudget, generateSharePassword, SHARE_CHUNK_SIZE, shareSizeBudget } from '../src/core/share/rv-share-encrypt';
import { buildEncryptedShareLinks, SHARE_PUBLIC_VIEWER_BASE } from '../src/core/share/rv-share-target';
import { DEFAULT_SHARE_BYTE_BUDGET } from '../src/core/share/rv-share-fetch';

describe('share encryption', () => {
  // 30 s (about 3x the slowest isolated run), not the 15 s default: real PBKDF key derivation at DEFAULT_ITERATIONS: ~9.7 s isolated; a loaded browser shard (4 workers) ran it past 15 s (2729 Z16 / nightly 15.12.).
  it('round trips through the receiver derivation with monotonic progress', { timeout: 30_000 }, async () => {
    const plain = new Uint8Array(SHARE_CHUNK_SIZE + 1);
    plain[0] = 42; plain[plain.length - 1] = 73;
    const progress: number[] = [];
    const result = await encryptShareGlb(plain.buffer, { onProgress(done, total) {
      expect(total).toBe(plain.length); progress.push(done);
    } });
    expect(result.password).toMatch(/^[A-HJKMNP-Z2-9]{4}(-[A-HJKMNP-Z2-9]{4}){3}$/);
    const key = base64UrlToBytes(result.fragmentKey);
    expect(key.length).toBe(32);
    expect(new Uint8Array(await decryptGlb(result.envelope, result.password, key))).toEqual(plain);
    expect(progress).toEqual([SHARE_CHUNK_SIZE, plain.length]);
    const header = await parseEnvelopeHeader(result.envelope);
    expect(header.iterations).toBe(DEFAULT_ITERATIONS);
    expect(header.iterations).toBeLessThanOrEqual(MAX_SHARE_KDF_ITERATIONS);
    expect(header.chunkSize).toBe(SHARE_CHUNK_SIZE);
  });

  it.each([0, 1, SHARE_CHUNK_SIZE - 1, SHARE_CHUNK_SIZE, SHARE_CHUNK_SIZE + 1, 9 * 1024 * 1024])('sizes %i plaintext bytes exactly', async (n) => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const envelope = await encryptToEnvelope(new ArrayBuffer(n), key, { chunkSize: SHARE_CHUNK_SIZE });
    expect(envelope.byteLength).toBe(envelopeSizeFor(n));
  });

  it('rejects biased RNG values and refills the pool', () => {
    let calls = 0;
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
      const bytes = array as Uint8Array;
      bytes.fill(calls++ === 0 ? 255 : 0);
      // 248..255 must be rejected; 247 maps to the last symbol (9).
      if (calls === 1) bytes[0] = 247;
      return array;
    });
    try {
      expect(generateSharePassword()).toBe('9AAA-AAAA-AAAA-AAAA');
      expect(calls).toBe(2);
    } finally { spy.mockRestore(); }
  });

  it('builds complete and separate links with the existing base and escaping rules', () => {
    expect(buildEncryptedShareLinks('abc', 'key', 'AAAA-BBBB-CCCC-DDDD')).toEqual({
      complete: `${SHARE_PUBLIC_VIEWER_BASE}?glb=s:abc#k=key&pw=AAAA-BBBB-CCCC-DDDD`,
      separate: { link: `${SHARE_PUBLIC_VIEWER_BASE}?glb=s:abc#k=key`, password: 'AAAA-BBBB-CCCC-DDDD' },
    });
    expect(buildEncryptedShareLinks('a/b', 'key', 'a&b', { base: 'https://example.com/' }).complete)
      .toBe('https://example.com/?glb=s:a%2Fb#k=key&pw=a%26b');
  });

  it('budgets envelope bytes, including overhead at the exact boundary', () => {
    expect(shareSizeBudget(DEFAULT_SHARE_BYTE_BUDGET * 2)).toBe(DEFAULT_SHARE_BYTE_BUDGET);
    expect(shareSizeBudget(1000)).toBe(1000);
    expect(fitsShareSizeBudget(1, envelopeSizeFor(1))).toBe(true);
    expect(fitsShareSizeBudget(1, envelopeSizeFor(1) - 1)).toBe(false);
    expect(fitsShareSizeBudget(DEFAULT_SHARE_BYTE_BUDGET, DEFAULT_SHARE_BYTE_BUDGET)).toBe(false);
    expect(shareSizeBudget(0)).toBe(0);
    expect(() => envelopeSizeFor(-1)).toThrow(RangeError);
  });

  it('rejects an already aborted share before deriving a key', async () => {
    const controller = new AbortController(); controller.abort();
    await expect(encryptShareGlb(new ArrayBuffer(1), { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
