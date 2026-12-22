// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 9.7: RVMU blob v1 round trips and every refusal happens before a plaintext allocation.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decryptRvmuBlob, encodeRvmuHeader, encryptRvmuBlob, parseRvmuHeader, rvmuChunkRange, rvmuContainerLength,
  RvmuError, RVMU_HEADER_BYTES, RVMU_MAX_CONTAINER, RVMU_MAX_PLAIN, RVMU_MIN_CHUNK,
} from '../src/core/multiuser/rv-mu-blob';

const KEY = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
const CHUNK = RVMU_MIN_CHUNK;
const plain = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 13 + 5) & 0xff);
const ROOM = 'K7QX2M';
afterEach(() => { vi.restoreAllMocks(); });

function header(over: { chunkSize?: number; count?: number; plainSize?: bigint; version?: number; magic?: string; reserved?: number } = {}): Uint8Array {
  const h = encodeRvmuHeader({ chunkSize: over.chunkSize ?? CHUNK, plainSize: 100, revision: new Uint8Array(32) });
  const view = new DataView(h.buffer);
  if (over.count !== undefined) view.setUint32(12, over.count, true);
  if (over.plainSize !== undefined) view.setBigUint64(16, over.plainSize, true);
  if (over.version !== undefined) h[4] = over.version;
  if (over.magic) h.set(new TextEncoder().encode(over.magic), 0);
  if (over.reserved !== undefined) h[60] = over.reserved;
  return h;
}

describe('RVMU blob v1 (plan-2620 9.7)', () => {
  it.each([
    ['partial last chunk', CHUNK * 2 + 123],
    ['full last chunk', CHUNK * 2],
    ['single tiny chunk', 1],
  ])('round trips: %s', async (_label, size) => {
    const input = plain(size);
    const { container, revision } = await encryptRvmuBlob(input, KEY, ROOM, { chunkSize: CHUNK });
    expect(container.length).toBe(rvmuContainerLength(size, CHUNK));
    expect(container.length).toBe(64 + size + 16 * Math.ceil(size / CHUNK));
    const out = await decryptRvmuBlob(container, KEY, ROOM, { expectedRevision: Array.from(revision, b => b.toString(16).padStart(2, '0')).join('') });
    expect(new Uint8Array(out.plain)).toEqual(input);
  });

  it.each([
    ['magic', header({ magic: 'RVMX' }), 'invalid-header'],
    ['version', header({ version: 2 }), 'invalid-header'],
    ['chunk size below range', header({ chunkSize: RVMU_MIN_CHUNK - 1 }), 'invalid-header'],
    ['chunk size above range', header({ chunkSize: 16_777_217 }), 'invalid-header'],
    ['count != ceil', header({ count: 2 }), 'invalid-header'],
    ['plainSize > 255 MiB', header({ plainSize: BigInt(RVMU_MAX_PLAIN + 1) }), 'too-large'],
    ['u64 overflow', header({ plainSize: 0xffff_ffff_ffff_ffffn }), 'too-large'],
    ['plainSize 0', header({ plainSize: 0n }), 'too-large'],
    ['reserved byte', header({ reserved: 1 }), 'invalid-header'],
  ])('refuses %s in the header', (_label, h, code) => {
    expect(() => parseRvmuHeader(h)).toThrow(RvmuError);
    try { parseRvmuHeader(h); } catch (e) { expect((e as RvmuError).code).toBe(code); }
  });

  it('the 255 MiB boundary fits under the 256 MiB upload limit and is accepted', () => {
    const h = encodeRvmuHeader({ chunkSize: 4_194_304, plainSize: RVMU_MAX_PLAIN, revision: new Uint8Array(32) });
    const total = rvmuContainerLength(RVMU_MAX_PLAIN, 4_194_304);
    expect(total).toBeLessThanOrEqual(RVMU_MAX_CONTAINER);
    expect(parseRvmuHeader(h, total).plainSize).toBe(RVMU_MAX_PLAIN);
  });

  it('refuses a wrong total length before allocating the plaintext', async () => {
    const { container } = await encryptRvmuBlob(plain(CHUNK + 10), KEY, ROOM, { chunkSize: CHUNK });
    // parseRvmuHeader(container, length) is the first statement of the decoder and throws on the
    // formula, so neither a key operation nor the plaintext buffer is reached.
    const decrypt = vi.fn();
    await expect(decryptRvmuBlob(container.subarray(0, container.length - 1), KEY, ROOM, { onChunk: decrypt })).rejects.toMatchObject({ code: 'length-mismatch' });
    await expect(decryptRvmuBlob(new Uint8Array([...container, 0]), KEY, ROOM, { onChunk: decrypt })).rejects.toMatchObject({ code: 'length-mismatch' });
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('refuses swapped, truncated and tampered chunks and a changed header', async () => {
    const size = CHUNK * 2 + 50;
    const { container } = await encryptRvmuBlob(plain(size), KEY, ROOM, { chunkSize: CHUNK });
    const h = parseRvmuHeader(container, container.length);
    const [a0, a1] = rvmuChunkRange(h, 0), [b0, b1] = rvmuChunkRange(h, 1);
    const swapped = container.slice();
    swapped.set(container.subarray(b0, b1), a0); swapped.set(container.subarray(a0, a1), b0);
    await expect(decryptRvmuBlob(swapped, KEY, ROOM)).rejects.toMatchObject({ code: 'auth-failed' });

    // Truncation that still fits the formula: drop the last chunk and shrink the header claims.
    const shortHeader = encodeRvmuHeader({ chunkSize: CHUNK, plainSize: CHUNK * 2, revision: h.revision });
    const truncated = new Uint8Array(rvmuContainerLength(CHUNK * 2, CHUNK));
    truncated.set(container.subarray(0, truncated.length)); truncated.set(shortHeader, 0);
    await expect(decryptRvmuBlob(truncated, KEY, ROOM)).rejects.toMatchObject({ code: 'auth-failed' });

    const flipped = container.slice(); flipped[RVMU_HEADER_BYTES + 5] ^= 1;
    await expect(decryptRvmuBlob(flipped, KEY, ROOM)).rejects.toMatchObject({ code: 'auth-failed' });

    const changedHeader = container.slice(); changedHeader[30] ^= 1; // revision byte, inside the AAD
    await expect(decryptRvmuBlob(changedHeader, KEY, ROOM)).rejects.toMatchObject({ code: 'auth-failed' });

    await expect(decryptRvmuBlob(container, KEY, 'OTHER1')).rejects.toMatchObject({ code: 'auth-failed' });
  });

  it('refuses a link revision that is not the container revision', async () => {
    const { container } = await encryptRvmuBlob(plain(300), KEY, ROOM, { chunkSize: CHUNK });
    await expect(decryptRvmuBlob(container, KEY, ROOM, { expectedRevision: '0'.repeat(64) })).rejects.toMatchObject({ code: 'revision-mismatch' });
  });

  it('round trips on the noble fallback as well', async () => {
    const input = plain(CHUNK + 7);
    const { container } = await encryptRvmuBlob(input, KEY, ROOM, { chunkSize: CHUNK, backend: 'js' });
    expect(new Uint8Array((await decryptRvmuBlob(container, KEY, ROOM, { backend: 'webcrypto' })).plain)).toEqual(input);
  });
});
