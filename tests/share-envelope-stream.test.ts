// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import {
  bytesToBase64Url, deriveLinkKey, deriveMasterKey, encryptGlb, encryptGlbLinkKey, encryptToEnvelope,
  decryptEnvelope, randomBytes, DEFAULT_CHUNK_SIZE,
} from '../src/core/persistence/rv-crypto-utils';
import { encryptBlobToEnvelope } from '../src/core/persistence/rv-crypto-stream';
import { decryptModelData, decryptModelStream } from '../src/core/hmi/password-gate-body';
import { initFragmentSecret, resetFragmentSecretForTests } from '../src/core/hmi/password-gate-state';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { fetchSharedGlb, SHARE_DECRYPT_MESSAGES } from '../src/core/share/rv-share-fetch';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { clearSharedGlb, getSharedGlbSnapshot } from '../src/core/share/rv-share-store';
import { shareGlbBytes } from './helpers/share-glb-fixture';

const url = 'https://files.example.org/m.glb', page = location.href;
const secret = randomBytes(32), password = 'correct';
const hash = '#k=' + bytesToBase64Url(secret);
const full = vi.fn((bytes: ArrayBuffer) => decryptModelData(bytes, { cancellable: true }));
let restore: () => void;

function capture(fragment: string) {
  resetFragmentSecretForTests();
  history.replaceState(null, '', location.pathname + fragment);
  initFragmentSecret();
}
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.largeEnvelope', 'share.receiverChoice']);
  restore = setSharedGlbDecryptor(Object.assign(full, { stream: decryptModelStream }));
  capture(hash);
});
afterEach(() => {
  restore(); full.mockClear(); clearSharedGlb(); resetFragmentSecretForTests();
  history.replaceState(null, '', page);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function response(bytes: Uint8Array, length: number | null = bytes.length, step = 7) {
  let at = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) { controller.close(); return; }
      controller.enqueue(bytes.subarray(at, at + step));
      at += step;
    },
  }), { headers: length === null ? {} : { 'Content-Length': String(length) } });
}
function get(bytes: Uint8Array, length = bytes.length, step = 7) {
  return fetchSharedGlb(url, { fetchImpl: async () => response(bytes, length, step) });
}

it.each([0, 1] as const)('matches the full writer byte for byte and opens split frames, KDF %s', async kdf => {
  const plain = shareGlbBytes({}, 1024);
  const salt = randomBytes(16), chunkSize = 119;
  const opts = { salt, kdf, iterations: kdf ? 0 : 2, chunkSize,
    ivs: Array.from({ length: Math.ceil(plain.byteLength / chunkSize) }, () => randomBytes(12)) };
  const key = kdf ? await deriveLinkKey(secret, salt) : await deriveMasterKey(password, secret, salt, 2);
  const reference = await encryptToEnvelope(plain, key, opts);
  const encoded = await encryptBlobToEnvelope(new Blob([plain]), key, opts);
  const bytes = new Uint8Array(await encoded.arrayBuffer());
  expect(bytes).toEqual(new Uint8Array(reference));
  capture(hash + (kdf ? '' : '&pw=' + password));
  const result = await get(bytes, bytes.length, 1);
  expect(result.streamedKdf).toBe(kdf);
  expect(new Uint8Array(result.bytes)).toEqual(new Uint8Array(await decryptEnvelope(reference, key)));
  expect(location.hash).toBe(kdf ? hash : '');
  expect(full).not.toHaveBeenCalled();
});

it('opens a streamed link-key share with the existing trust rules and restores only the verified key', async () => {
  const plain = shareGlbBytes();
  const data = new Uint8Array(await encryptGlbLinkKey(plain, secret, { chunkSize: 33 }));
  const loadModel = vi.fn<ShareBootViewer['loadModel']>(async () => {});
  const open = () => bootSharedGlb({ loadModel }, url, { fetch: { fetchImpl: async () => response(data) } });
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.largeEnvelope']);
  expect((await open()).ok).toBe(false);
  expect(location.hash).toBe('');
  expect(loadModel).not.toHaveBeenCalled();
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.largeEnvelope', 'share.receiverChoice']);
  expect((await open()).ok).toBe(true);
  expect(location.hash).toBe(hash);
  expect(loadModel.mock.calls[0]![1].provenance).toMatchObject({ trusted: false, source: 'share-link-key' });
  expect(getSharedGlbSnapshot().payload?.bytes.byteLength).toBe(0);
});

it('opens an old single frame without a second output copy', async () => {
  const plain = shareGlbBytes();
  const bytes = new Uint8Array(await encryptGlb(plain, password, secret, { iterations: 2 }));
  capture(hash + '&pw=' + password);
  expect(new Uint8Array((await get(bytes)).bytes)).toEqual(new Uint8Array(plain));
});

it('uses the actual 16 MiB CLI frame size and reads the short final frame', async () => {
  const plain = new Uint8Array(DEFAULT_CHUNK_SIZE + 31);
  plain[DEFAULT_CHUNK_SIZE] = 217;
  const bytes = new Uint8Array(await encryptGlbLinkKey(plain, secret, { chunkSize: DEFAULT_CHUNK_SIZE }));
  const out = await get(bytes, bytes.length, 65537);
  expect(out.bytes.byteLength).toBe(plain.length);
  expect(new Uint8Array(out.bytes)[DEFAULT_CHUNK_SIZE]).toBe(217);
});

it('retries frame zero without refetching and keeps plaintext off the card', async () => {
  const plain = shareGlbBytes();
  const bytes = new Uint8Array(await encryptGlb(plain, password, secret, { chunkSize: 41, iterations: 2 }));
  const fetchImpl = vi.fn(async () => response(bytes));
  const loadModel = vi.fn<ShareBootViewer['loadModel']>(async () => {});
  const done = bootSharedGlb({ loadModel }, url, { fetch: { fetchImpl } });
  const input = await screen.findByLabelText('Password');
  fireEvent.change(input, { target: { value: 'wrong' } });
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  await screen.findByText('Wrong password or damaged file.');
  fireEvent.change(input, { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(await done).toEqual({ ok: true });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(loadModel.mock.calls[0]![1].provenance?.source).toBe('share-encrypted');
  expect(getSharedGlbSnapshot().payload?.bytes.byteLength).toBe(0);
  await waitFor(() => expect(document.querySelector('#rv-password-gate-root')).toBeNull());
});

it('rejects short frames, extra data, impossible geometry and late tag failures before restoring the key', async () => {
  const bytes = new Uint8Array(await encryptGlbLinkKey(shareGlbBytes({}, 512), secret, { chunkSize: 64 }));
  const extra = new Uint8Array(bytes.length + 1);
  extra.set(bytes);
  const geometry = bytes.slice(), frame = bytes.slice(), corrupt = bytes.slice();
  new DataView(geometry.buffer).setUint32(51, 0xffffffff, true);
  new DataView(frame.buffer).setUint32(55 + 13, 0xffffffff, true);
  corrupt[corrupt.length - 1] ^= 1;
  for (const data of [bytes.subarray(0, 10), bytes.subarray(0, -1), extra, geometry, frame, corrupt]) {
    await expect(get(data, bytes.length)).rejects.toThrow();
    expect(location.hash).toBe('');
  }
  await expect(get(extra)).rejects.toThrow();
  await expect(get(corrupt)).rejects.toThrow(SHARE_DECRYPT_MESSAGES['decrypt-failed']);
  expect(location.hash).toBe('');
});

it('stops a streaming writer between chunks', async () => {
  const stop = new AbortController();
  const progress = vi.fn(() => stop.abort());
  const key = await deriveLinkKey(secret, randomBytes(16));
  await expect(encryptBlobToEnvelope(new Blob([shareGlbBytes()]), key, {
    kdf: 1, signal: stop.signal, chunkSize: 32, onProgress: progress,
  })).rejects.toMatchObject({ name: 'AbortError' });
  expect(progress).toHaveBeenCalledTimes(1);
});

it('cancels a pending read in the middle of a frame', async () => {
  const bytes = new Uint8Array(await encryptGlbLinkKey(shareGlbBytes(), secret, { chunkSize: 32 }));
  const stop = new AbortController(), cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(bytes.subarray(0, 80)); },
    pull() { stop.abort(); },
    cancel,
  }, { highWaterMark: 0 });
  await expect(fetchSharedGlb(url, { signal: stop.signal, fetchImpl: async () => new Response(stream, {
    headers: { 'Content-Length': String(bytes.length) },
  }) })).rejects.toMatchObject({ kind: 'aborted' });
  expect(cancel).toHaveBeenCalled();
  expect(location.hash).toBe('');
});

it('allocates exactly one file-sized backing store, never a full ciphertext copy', async () => {
  const plain = new Uint8Array(128 * 1024);
  const data = new Uint8Array(await encryptGlbLinkKey(plain, secret, { chunkSize: 4096 }));
  const sizes: number[] = [];
  for (const ctor of [ArrayBuffer, Uint8Array]) {
    vi.stubGlobal(ctor.name, new Proxy(ctor, {
      construct(target, args) {
        if (typeof args[0] === 'number' && args[0] >= plain.length) sizes.push(args[0]);
        return Reflect.construct(target, args);
      },
    }));
  }
  const out = await get(data, data.length, 997);
  expect(out.bytes.byteLength).toBe(plain.length);
  expect(sizes).toEqual([plain.length]);
});

it.each([5, 8, 1024])('bounds decoded plaintext when CORS hides Content-Encoding (chunk size %s)', async step => {
  const bytes = new Uint8Array(shareGlbBytes({}, 128));
  const fetchImpl = async () => response(bytes, 16, step);
  const payload = await fetchSharedGlb(url, { fetchImpl, byteBudget: bytes.length });
  expect(new Uint8Array(payload.bytes)).toEqual(bytes);
  await expect(fetchSharedGlb(url, { fetchImpl, byteBudget: bytes.length - 1 })).rejects.toMatchObject({ kind: 'too-large' });
});

it('uses only the bounded full reader without Content-Length and keeps the community refusal', async () => {
  const bytes = new Uint8Array(await encryptGlbLinkKey(shareGlbBytes(), secret));
  const fetchImpl = async () => response(bytes, null);
  const payload = await fetchSharedGlb(url, { fetchImpl, byteBudget: bytes.length });
  expect(payload.streamedKdf).toBeUndefined();
  expect(new Uint8Array(payload.bytes)).toEqual(bytes);
  await expect(fetchSharedGlb(url, { fetchImpl, byteBudget: bytes.length - 1 })).rejects.toMatchObject({ kind: 'too-large' });
  const clear = setSharedGlbDecryptor(null);
  try { await expect(get(bytes)).rejects.toMatchObject({ kind: 'encrypted-unsupported' }); }
  finally { clear(); }
});
