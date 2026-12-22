// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { setShareIdResolver } from '../src/core/share/rv-share-target';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { clearSharedGlb, getSharedGlbSnapshot } from '../src/core/share/rv-share-store';
import * as trustStore from '../src/core/share/rv-share-trust-store';
import { encryptGlb, encryptGlbLinkKey, decryptGlbLinkKey, FRAGMENT_BYTES, randomBytes } from '../src/core/persistence/rv-crypto-utils';
import { reserveUsageGate, settleUsageGate } from '../src/core/hmi/usage-gate';
import { InterfaceManager } from '../src/interfaces/interface-manager';
import { INTERFACE_DEFAULTS, saveInterfaceSettings } from '../src/interfaces/interface-settings-store';
import { shareGlbBytes } from './helpers/share-glb-fixture';

const url = 'https://models.example.org/cell.glb';
const storageSnapshot = () => Object.fromEntries(Object.keys(localStorage).sort().map(k => [k, localStorage.getItem(k)]));

beforeEach(() => { localStorage.clear(); clearSharedGlb(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); clearSharedGlb(); localStorage.clear(); });

describe('Thomas 2026-12-14: only a share decrypted with key and password has session live trust', () => {
  for (const kind of ['opaque', 'own-url', 'encrypted', 'share-link-key', 'share-open'] as const) {
    it(`${kind}: active interface delivery follows decryption and ignores stored grants`, async () => {
      const plain = shareGlbBytes();
      const digest = await trustStore.digestOfBytes(plain);
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
      // Prefill both stable link identities with the exact plaintext digest.
      trustStore.rememberShareTrust(trustStore.shareTrustKeyForId('cell'), digest);
      trustStore.rememberShareTrust(trustStore.shareTrustKeyForUrl(url), digest);
      saveInterfaceSettings({ ...INTERFACE_DEFAULTS, activeType: 'websocket-realtime', autoConnect: true });
      localStorage.setItem('rv-scenes/active', 'visitor-scene');
      localStorage.setItem('rv-webviewer-last-model', 'visitor.glb');
      const before = storageSnapshot();
      const storageRead = vi.spyOn(Storage.prototype, 'getItem');

      const manager = new InterfaceManager();
      const bindSignals = vi.fn();
      vi.spyOn(manager, 'getActive').mockReturnValue({ onModelLoaded: bindSignals } as never);
      const activate = vi.spyOn(manager, 'activate');
      const loadModel = vi.fn<ShareBootViewer['loadModel']>(async (_url, options) => {
        manager.onModelLoaded({} as never, { loadTrust: options.trust } as never);
        return { root: new Object3D() };
      });
      const viewer: ShareBootViewer = { loadModel };
      const live = kind === 'encrypted', link = kind === 'share-link-key';
      const choice = link || kind === 'share-open';
      if (choice) vi.stubGlobal('__RV_RELEASED_GATES__', ['share.receiverChoice']);
      const key = randomBytes(FRAGMENT_BYTES);
      const bytes = live ? await encryptGlb(plain, 'password', key, { iterations: 1000 })
        : link ? await encryptGlbLinkKey(plain, key) : plain;
      const restoreResolver = setShareIdResolver(async () => url);
      const restoreDecryptor = setSharedGlbDecryptor(async env => link ? decryptGlbLinkKey(env, key) : plain);
      try {
        const result = await bootSharedGlb(viewer, kind === 'opaque' || kind === 'share-open' ? 's:cell' : url, {
          fetch: { fetchImpl: vi.fn(async () => new Response(bytes)) as typeof fetch },
        });
        expect(result.ok).toBe(true);
        expect(loadModel).toHaveBeenCalledTimes(1);
        const options = loadModel.mock.calls[0]![1];
        expect(options.trust.trusted).toBe(live);
        if (choice) expect(options.provenance).not.toHaveProperty('trustRecordKey');
        expect(options.provenance).toMatchObject({
          trusted: live, digest, source: choice ? kind : live ? 'share-encrypted' : kind === 'opaque' ? 'share' : 'own-url',
        });
        expect(bindSignals).toHaveBeenCalledTimes(live ? 1 : 0);
        expect(activate).not.toHaveBeenCalled();
        expect(storageRead.mock.calls.some(([key]) => key === trustStore.SHARE_TRUST_KEY)).toBe(false);
        expect(storageSnapshot()).toEqual(before);
        expect(getSharedGlbSnapshot().payload?.bytes).toEqual(bytes);
        // Control: this same active interface does receive ordinary trusted loads.
        bindSignals.mockClear();
        manager.onModelLoaded({} as never, { loadTrust: { trusted: true } } as never);
        expect(bindSignals).toHaveBeenCalledTimes(1);
      } finally { restoreDecryptor(); restoreResolver(); }
    });
  }
  it('a plain share loaded behind the usage gate stays untrusted after the gate opens', async () => {
    saveInterfaceSettings({ ...INTERFACE_DEFAULTS, activeType: 'websocket-realtime', autoConnect: true });
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    try {
      const manager = new InterfaceManager();
      const bindSignals = vi.fn();
      vi.spyOn(manager, 'getActive').mockReturnValue({ onModelLoaded: bindSignals } as never);
      const activate = vi.spyOn(manager, 'activate');
      const viewer = { loadTrust: { trusted: false } };
      reserveUsageGate();
      manager.onModelLoaded({} as never, viewer as never);
      // The load scope is restored to trusted before the gate opens.
      viewer.loadTrust = { trusted: true };
      settleUsageGate();
      await Promise.resolve(); await Promise.resolve();
      expect(bindSignals).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
    } finally {
      settleUsageGate();
      delete (navigator as unknown as Record<string, unknown>).webdriver;
    }
  });
});
