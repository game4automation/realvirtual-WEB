// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { bytesToBase64Url, encryptGlb, encryptGlbLinkKey, randomBytes } from '../src/core/persistence/rv-crypto-utils';
import { initFragmentSecret, resetFragmentSecretForTests, decryptModelData, ShareDecryptError } from '../src/core/hmi/password-gate';
import { clearSessionKeys } from '../src/core/persistence/rv-served-bytes';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { SHARE_DECRYPT_MESSAGES } from '../src/core/share/rv-share-fetch';

const initial = location.href;
const url = 'https://files.example.org/model.glb';
const loadModel = vi.fn<ShareBootViewer['loadModel']>(async () => {});
let restore: () => void;

beforeEach(() => {
  // Deploy-session records of other files on this origin are not this file's writes.
  for (const k of Object.keys(sessionStorage)) if (k.startsWith('rv-hosted-link-key:')) sessionStorage.removeItem(k);
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.receiverChoice']);
  restore = setSharedGlbDecryptor(bytes => decryptModelData(bytes, { cancellable: true }));
});
afterEach(() => {
  restore(); clearSharedGlb(); resetFragmentSecretForTests();
  history.replaceState(history.state, '', initial);
  loadModel.mockClear(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

function open(bytes: ArrayBuffer, hash: string) {
  resetFragmentSecretForTests(); clearSessionKeys();
  history.replaceState(history.state, '', location.pathname + '?glb=' + encodeURIComponent(url) + hash);
  initFragmentSecret();
  expect(location.hash).toBe('');
  return bootSharedGlb({ loadModel }, url, { fetch: { fetchImpl: async () => new Response(bytes.slice(0)) } });
}

it('opens two shares on one path and reopens the bookmark with fresh tab state and no key storage', async () => {
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const first = randomBytes(32), second = randomBytes(32);
  const a = await encryptGlbLinkKey(shareGlbBytes(), first, { chunkSize: 32 });
  const b = await encryptGlbLinkKey(shareGlbBytes(), second);
  const hash = '#k=' + bytesToBase64Url(first);
  expect(await open(a, hash + '&pw=discard')).toEqual({ ok: true });
  const bookmark = location.hash;
  expect(bookmark).toBe(hash);
  expect(loadModel.mock.calls[0]![1].provenance).toMatchObject({ trusted: false, source: 'share-link-key' });
  expect(await open(b, '#k=' + bytesToBase64Url(second))).toEqual({ ok: true });
  expect(location.hash).toBe('#k=' + bytesToBase64Url(second));
  // Simulate a fresh tab without any in-memory key or deploy session record.
  expect(sessionStorage.getItem('rv-hosted-link-key:' + location.pathname)).toBeNull();
  expect(await open(a, '')).toEqual({ ok: false, error: SHARE_DECRYPT_MESSAGES['link-incomplete'] });
  expect(await open(a, bookmark)).toEqual({ ok: true });
  expect(location.hash).toBe(hash);
  expect(document.querySelector('#rv-password-gate-root')).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it('restores nothing for a missing key, wrong key or damaged final chunk', async () => {
  const key = randomBytes(32), env = await encryptGlbLinkKey(shareGlbBytes(), key, { chunkSize: 32 });
  expect(await open(env, '')).toEqual({ ok: false, error: SHARE_DECRYPT_MESSAGES['link-incomplete'] });
  const failed = { ok: false, error: SHARE_DECRYPT_MESSAGES['decrypt-failed'] };
  expect(await open(env, '#k=' + bytesToBase64Url(randomBytes(32)))).toEqual(failed);
  expect(location.hash).toBe('');
  const bytes = new Uint8Array(env);
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  expect(await open(env, '#k=' + bytesToBase64Url(key))).toEqual(failed);
  expect(location.hash).toBe('');
  expect(loadModel).not.toHaveBeenCalled();
  expect(document.querySelector('#rv-password-gate-root')).toBeNull();
});

it('keeps the Community response when no commercial decryptor is installed', async () => {
  const undo = setSharedGlbDecryptor(null);
  try {
    const key = randomBytes(32);
    expect(await open(await encryptGlbLinkKey(shareGlbBytes(), key), '#k=' + bytesToBase64Url(key)))
      .toEqual({ ok: false, error: SHARE_DECRYPT_MESSAGES['encrypted-unsupported'] });
    expect(location.hash).toBe('');
  } finally { undo(); }
});

it('still consumes legacy password links once without restoring their fragments', async () => {
  const key = randomBytes(32);
  const env = await encryptGlb(shareGlbBytes(), 'p&ss', key, { iterations: 1000 });
  expect(await open(env, '#k=' + bytesToBase64Url(key) + '&pw=p%26ss')).toEqual({ ok: true });
  expect(location.hash).toBe('');
  expect(loadModel.mock.calls[0]![1].provenance).toMatchObject({ trusted: true, source: 'share-encrypted' });
});

it('refuses KDF 1 on both share entry points before a fragment, dialog or installed decryptor', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  const env = await encryptGlbLinkKey(new TextEncoder().encode('glTF hosted document'), randomBytes(32));
  for (const cancellable of [true, false]) {
    const error = await decryptModelData(env, { cancellable }).catch(e => e);
    expect(error).toBeInstanceOf(ShareDecryptError);
    expect(error).toMatchObject({ code: 'damaged', message: 'unsupported kdf' });
  }
  const decryptor = vi.fn(async () => env);
  const restore = setSharedGlbDecryptor(decryptor);
  const loadModel = vi.fn();
  try {
    const result = await bootSharedGlb({ loadModel, currentModelUrl: null }, 'https://files.example.org/hosted.glb', {
      fetch: { fetchImpl: (async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(env)); controller.close(); },
      }))) as typeof fetch },
    });
    expect(result).toEqual({ ok: false, error: SHARE_DECRYPT_MESSAGES['decrypt-failed'] });
    expect(decryptor).not.toHaveBeenCalled();
    expect(loadModel).not.toHaveBeenCalled();
    expect(document.querySelector('#rv-password-gate-root')).toBeNull();
  } finally { restore(); }
});
