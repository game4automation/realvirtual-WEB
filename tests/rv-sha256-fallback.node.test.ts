// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { webcrypto, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasNativeSha256, Sha256, sha256 } from '../src/core/engine/rv-sha256';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function disableSubtle(): void {
  vi.stubGlobal('crypto', { get subtle() { return undefined; } });
}

function hex(buffer: ArrayBuffer): string {
  return Buffer.from(buffer).toString('hex');
}

describe('SHA-256 fallback', () => {
  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
  ])('matches the known vector %j', async (text, expected) => {
    disableSubtle();
    const result = await sha256(new TextEncoder().encode(text));
    expect(result).toBeInstanceOf(ArrayBuffer);
    expect(result.byteLength).toBe(32);
    expect(hex(result)).toBe(expected);
  });

  it('reads native availability lazily and delegates with the original input', async () => {
    const input = new Uint8Array([1, 2, 3]);
    const result = new ArrayBuffer(32);
    const digest = vi.fn().mockResolvedValue(result);
    vi.stubGlobal('crypto', { subtle: { digest } });
    expect(hasNativeSha256()).toBe(true);
    expect(await sha256(input)).toBe(result);
    expect(digest).toHaveBeenCalledWith('SHA-256', input);
    disableSubtle();
    expect(hasNativeSha256()).toBe(false);
    expect(hex(await sha256(input))).toBe(createHash('sha256').update(input).digest('hex'));
  });

  it('matches native SHA-256 for buffers, partial views, DataView and a 1 MiB pattern', async () => {
    const pattern = new Uint8Array(1024 * 1024);
    for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 31 + (i >>> 8)) & 255;
    const backing = new Uint8Array([99, 98, 1, 2, 3, 4, 97]);
    const inputs: BufferSource[] = [
      backing.buffer, new Uint8Array([1, 2, 3]), backing.subarray(2, 6),
      new DataView(backing.buffer, 2, 4), pattern,
    ];
    for (const input of inputs) {
      vi.stubGlobal('crypto', webcrypto);
      const native = await sha256(input);
      disableSubtle();
      const fallback = await sha256(input);
      expect(fallback.byteLength).toBe(32);
      expect(new Uint8Array(fallback)).toEqual(new Uint8Array(native));
      expect(fallback).not.toBe(ArrayBuffer.isView(input) ? input.buffer : input);
    }
  });

  it.each(['buffer', 'view', 'partial view', 'DataView'])('captures %s synchronously before returning its promise', async kind => {
    disableSubtle();
    const backing = new Uint8Array([90, 91, 1, 2, 3, 4, 92]);
    const input = kind === 'buffer' ? backing.buffer
      : kind === 'view' ? backing
      : kind === 'partial view' ? backing.subarray(2, 6)
      : new DataView(backing.buffer, 2, 4);
    const bytes = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
    const expected = createHash('sha256').update(bytes).digest('hex');
    const promise = sha256(input);
    expect(promise).toBeInstanceOf(Promise);
    backing.fill(255);
    expect(hex(await promise)).toBe(expected);
  });

  it('works without a crypto global', async () => {
    vi.stubGlobal('crypto', undefined);
    expect(hasNativeSha256()).toBe(false);
    expect(hex(await sha256(new Uint8Array()))).toBe(createHash('sha256').digest('hex'));
  });

  it('returns independent digest bytes and preserves incremental finalization', () => {
    const hash = new Sha256().update(new Uint8Array([1])).update(new Uint8Array([2, 3]));
    const bytes = hash.digestBytes();
    const expected = createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex');
    expect(hex(bytes.buffer)).toBe(expected);
    bytes.fill(0);
    expect(hash.digestHex()).toBe(expected);
    expect(hex(hash.digestBytes().buffer)).toBe(expected);
    expect(() => hash.update(new Uint8Array())).toThrow('already finalized');
  });

  it('prints the synchronous fallback duration for 150 MB', async () => {
    disableSubtle();
    const input = new Uint8Array(150 * 1000 * 1000);
    input.fill(0xa5);
    const expected = createHash('sha256').update(input).digest('hex');
    const start = performance.now();
    const promise = sha256(input);
    const elapsed = performance.now() - start;
    console.log(`SHA-256 fallback: 150 MB in ${elapsed.toFixed(1)} ms`);
    expect(hex(await promise)).toBe(expected);
  }, 120_000);
});
