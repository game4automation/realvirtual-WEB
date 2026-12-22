// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Count transport backing stores through confirm, separately from the functional storage stub.
// Native Blob backing storage, JSON parsing and rendering need a separate browser profile.
import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareCurrentModelDialog } from '../src/core/share/ShareCurrentModelDialog';
import { receiverModes } from './helpers/receiver-lock-fixture';
import type { ShareDocumentSource } from '../src/core/share/rv-share-bytes';
import { SHARE_CHUNK_SIZE } from '../src/core/share/rv-share-encrypt';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { clearShareDraft, configureShareApi, SHARE_EMAIL_KEY } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import type { RVViewer } from '../src/core/rv-viewer';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';

function glbWithBin(binBytes: number, placed: boolean): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: placed ? [0] : [] }],
    nodes: placed ? [{ name: 'Part', extras: { realvirtual: { AssetReference: { assetId: 'part' } } } }] : [], buffers: [{ byteLength: binBytes }],
  }));
  const jsonLength = (json.byteLength + 3) & ~3;
  const binLength = (binBytes + 3) & ~3;
  const total = 12 + 8 + jsonLength + 8 + binLength;
  const buffer = new ArrayBuffer(total);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(0x20, 20, 20 + jsonLength);
  bytes.set(json, 20);
  view.setUint32(20 + jsonLength, binLength, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  return buffer;
}

// Avoid spy call histories: they would retain every input, Blob slice and promise.
const undo: (() => void)[] = [];
function instrument<T extends object, K extends keyof T>(target: T, key: K, replacement: T[K]) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value: replacement });
  undo.push(() => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  });
}
let restore: (() => void) | undefined;
afterEach(() => {
  for (const reset of undo.splice(0).reverse()) reset();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); cleanup(); clearShareDraft(); clearShareConsent();
  localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
  restore?.(); restore = undefined;
});

it.each([false, true])('bounds live file and frame buffers through PUT (package = %s)', async placed => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.largeEnvelope']);
  const root = glbWithBin(3 * SHARE_CHUNK_SIZE, placed);
  const part = placed ? glbWithBin(1024 * 1024, false) : null;
  const files = root.byteLength + (part?.byteLength ?? 0);
  let live = files, peak = files, reads = 0, frames = 0, put = 0, confirmed = false;
  const add = (n: number) => { live += n; peak = Math.max(peak, live); };

  // Any extra contiguous file or large scratch array is charged for the entire run.
  // Views on the source files and on WebCrypto results own no new storage.
  for (const ctor of [ArrayBuffer, Uint8Array]) {
    vi.stubGlobal(ctor.name, new Proxy(ctor, {
      construct(target, args) {
        const value = Reflect.construct(target, args);
        if ((typeof args[0] === 'number' || ArrayBuffer.isView(args[0])) && value.byteLength >= 65536) {
          add(value.byteLength);
        }
        return value;
      },
    }));
  }
  const slice = ArrayBuffer.prototype.slice;
  instrument(ArrayBuffer.prototype, 'slice', function (this: ArrayBuffer, start, end) {
    const copy = slice.call(this, start, end);
    if (copy.byteLength >= 65536) add(copy.byteLength);
    return copy;
  });
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  instrument(crypto.subtle, 'digest', (algorithm, data) => {
    if (data.byteLength >= 65536) add(data.byteLength);
    return digest(algorithm, data);
  });
  // Track actual slice reads and concurrent AES results. A hash read is consumed
  // synchronously before the next read. An encrypted frame is released into a Blob.
  const read = Blob.prototype.arrayBuffer;
  let previousRead = 0;
  instrument(Blob.prototype, 'arrayBuffer', async function (this: Blob) {
    live -= previousRead;
    previousRead = 0;
    const bytes = await read.call(this);
    reads++;
    add(bytes.byteLength);
    previousRead = bytes.byteLength;
    return bytes;
  });
  const outputs = new WeakSet<ArrayBuffer>();
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  instrument(crypto.subtle, 'encrypt', (algorithm, key, data) => {
    const pending = encrypt(algorithm, key, data);
    // The writer drops the input slice at submission. Account for the native input
    // snapshot during submission and the complete tagged output on completion.
    add(data.byteLength);
    live -= previousRead + data.byteLength;
    previousRead = 0;
    return pending.then(encrypted => {
      outputs.add(encrypted);
      add(encrypted.byteLength);
      frames++;
      return encrypted;
    });
  });
  vi.stubGlobal('Blob', new Proxy(Blob, {
    construct(target, args) {
      const blob = Reflect.construct(target, args);
      for (const part of args[0] ?? []) {
        if (part instanceof ArrayBuffer && outputs.delete(part)) live -= part.byteLength;
      }
      return blob;
    },
  }));

  const stub = new ShareBackendStub({ altchaTestMode: true });
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: async (url, init) => {
    if (init?.method === 'PUT') {
      expect(init.body).toBeInstanceOf(Blob);
      const blob = init.body as Blob;
      live -= previousRead;
      previousRead = 0;
      const reader = blob.stream().getReader();
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        put += result.value.byteLength;
        add(result.value.byteLength);
        live -= result.value.byteLength;
      }
      expect(put).toBe(blob.size);
      return new Response(null);
    }
    if (String(url).endsWith('/confirm')) {
      confirmed = put > 0;
      return Response.json({ id: 'sh1', url: 'https://example.org/?glb=s:sh1', expiresAt: new Date().toISOString() });
    }
    return stub.fetch(url, init);
  } });
  const doc: ShareDocumentSource = {
    key: 'perf-doc', name: 'Perf', dirty: false, busy: false, hasPlacements: placed,
    getSavedBytes: async () => root, save: async () => ({ status: 'saved' as const }),
  };
  const viewer = {
    modes: receiverModes(), on: () => () => {}, currentModelScope: null, documentOpenId: 1,
    placements: { sourceOf: () => ({ key: 'part', resolve: async () => ({ url: 'part.glb', bytes: () => part }) }) },
  } as unknown as RVViewer;
  render(createElement(ShareCurrentModelDialog, {
    viewer, onClose: () => {}, deps: { document: () => doc, loadedFile: () => null },
  }));
  await screen.findByTestId('share-dialog', undefined, { timeout: 30_000 });
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  if (placed) expect(screen.getByTestId('share-package-line').textContent).toContain('2 files');
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
  fireEvent.click(screen.getByTestId('share-terms'));
  const button = screen.getByTestId('share-submit') as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  await screen.findByTestId('share-done', undefined, { timeout: 60_000 });
  expect(confirmed).toBe(true);
  expect(put).toBeGreaterThan(files);
  expect(frames).toBeGreaterThan(2);
  expect(reads).toBeGreaterThanOrEqual(2 * frames);
  expect(peak).toBeGreaterThan(files);
  expect(peak).toBeLessThanOrEqual(files + 2 * SHARE_CHUNK_SIZE);
}, 100_000);
