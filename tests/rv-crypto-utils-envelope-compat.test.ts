// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { base64UrlToBytes, decryptGlb, encryptGlb, encryptToEnvelope, parseEnvelopeHeader } from '../src/core/persistence/rv-crypto-utils';
import envelopeUrl from './fixtures/share-encrypted-sample.rve.glb?url';
import sourceUrl from './fixtures/chain-vertical-open.glb?url';

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));

describe('RVE1 envelope compatibility', () => {
  it('reproduces the frozen legacy golden envelope byte for byte', async () => {
    const golden = bytes('525645310000e8030000100102030405060708090a0b0c0d0e0f10' +
      '1372762d7765627669657765722d676c622d763100000000010000000c' +
      'aabbccddeeff0011223344552c0000005809d7f9b5b46e87eeb7d2daf9' +
      '0ea6a787979d809bc78b1cfeb373a3127d25f8dd926d5b2a2faf72fb876700');
    const result = await encryptGlb(new TextEncoder().encode('realvirtual golden vector v1'), 'Paßwort-Zürich',
      bytes('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'), {
        salt: bytes('0102030405060708090a0b0c0d0e0f10'), iterations: 1000,
        ivs: [bytes('aabbccddeeff001122334455')],
      });
    expect(new Uint8Array(result)).toEqual(golden);
  });

  it('still decrypts the existing CLI fixture', async () => {
    const responses = await Promise.all([fetch(envelopeUrl), fetch(sourceUrl)]);
    responses.forEach((response) => expect(response.ok).toBe(true));
    const [envelope, source] = await Promise.all(responses.map((response) => response.arrayBuffer()));
    const plain = await decryptGlb(envelope, 'share-fixture-pass-2026', base64UrlToBytes('BYIz8qLg_IpEfUG8ZfyxTEYrdaJvGC7ApnQAsCr56ew'));
    expect(new Uint8Array(plain)).toEqual(new Uint8Array(source));
  });

  it.each([0, 1, 11])('preserves legacy chunk framing and AAD for %i bytes', async (length) => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const plain = Uint8Array.from({ length }, (_, i) => i);
    const ivs = [new Uint8Array(12), new Uint8Array(12).fill(1), new Uint8Array(12).fill(2)];
    const progress: number[] = [];
    const result = await encryptToEnvelope(plain, key, { salt: new Uint8Array(16), iterations: 1000,
      chunkSize: 4, ivs, onProgress: (done) => progress.push(done) });
    const header = await parseEnvelopeHeader(result);
    const expectedCount = Math.max(1, Math.ceil(length / 4));
    expect(header.chunkCount).toBe(expectedCount);
    // Independent reference to the previous framing/AAD algorithm.
    const actual = new Uint8Array(result);
    const view = new DataView(result);
    let offset = header.headerLength;
    for (let i = 0; i < expectedCount; i++) {
      expect(actual[offset++]).toBe(12);
      expect(actual.slice(offset, offset + 12)).toEqual(ivs[i]); offset += 12;
      const aad = new Uint8Array(44);
      aad.set([0x52, 0x56, 0x45, 0x31]);
      const dv = new DataView(aad.buffer);
      dv.setUint32(4, i, true); dv.setUint32(8, expectedCount, true); aad.set(header.headerHash, 12);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ivs[i] as BufferSource,
        additionalData: aad }, key, plain.subarray(i * 4, Math.min(i * 4 + 4, length))));
      expect(view.getUint32(offset, true)).toBe(ct.length); offset += 4;
      expect(actual.slice(offset, offset + ct.length)).toEqual(ct); offset += ct.length;
    }
    expect(offset).toBe(result.byteLength);
    expect(progress).toEqual(length === 0 ? [0] : Array.from({ length: expectedCount }, (_, i) => Math.min((i + 1) * 4, length)));
  });

  it('aborts between chunks without reporting completion', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const controller = new AbortController();
    const progress: number[] = [];
    await expect(encryptToEnvelope(new ArrayBuffer(12), key, { chunkSize: 4, signal: controller.signal,
      onProgress(done) { progress.push(done); controller.abort(); },
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(progress).toEqual([4]);
  });
});
