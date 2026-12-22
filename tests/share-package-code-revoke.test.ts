// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 post-impl A4 — a hot reload of FOREIGN code in the main document of a
 * share package ends every code consent of the open: neither the package consent
 * nor the independent `share-main` consent of the main document grants it any more
 * (contract-plugins 5a amendment: "never ... a document edited afterwards").
 *
 * Real execution decision: the real share boot (all three transports with
 * the real decryption), a real viewer with the real `WebComponentPlugin` (QuickJS),
 * a package whose MAIN document carries a WebComponent. Before the hot reload the
 * main script runs (share-main); the plugin's own `reload` with foreign code is then
 * refused (the instance keeps the package's code), and a reload of the open starts
 * no script at all.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Object3D } from 'three';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { decryptModelData, initFragmentSecret, resetFragmentSecretForTests } from '../src/core/hmi/password-gate';
import { encryptGlbLinkKey, randomBytes, bytesToBase64Url } from '../src/core/persistence/rv-crypto-utils';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { buildSharePackage } from '../src/core/share/rv-share-package-author';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { clearReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
import { contentCodeTrust } from '../src/core/engine/rv-script-trust';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { resetModelProvenance } from '../src/core/rv-model-provenance';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';
import { waitForPlacements as settle } from './helpers/wait-for-placements';
import { buildShareWorld, registerShareWorld, type ShareWorld } from './helpers/share-bundle-fixture';
import { bootRealEncryptedShare } from './helpers/share-real-decrypt';

const SHARE_URL = 'https://files.example.org/station-code.glb';
const MAIN = 'function setup(self) { return {}; }';
const PLACED = 'function setup(self) { return { placed: true }; }';
const FOREIGN = 'function setup(self) { return { foreign: true }; }';

const initial = location.href;
let cleanups: Array<() => void> = [];
let booted: Booted | null = null;

afterEach(() => {
  booted?.h.dispose(); booted = null;
  for (const c of cleanups.splice(0)) c();
  resetFragmentSecretForTests(); history.replaceState(history.state, '', initial);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearSharedGlb(); clearReceiverRestrictions(); resetProblemsForTests(); resetModelProvenance();
});

async function authorPackage(w: ShareWorld): Promise<ArrayBuffer> {
  cleanups.push(...registerShareWorld(w, false));
  const b = booted = await bootRealLoaderViewer();
  await b.h.viewer.loadModel('station.glb', { data: w.station.slice(0), selfContained: true });
  await settle(b);
  const built = await buildSharePackage(b.h.viewer, w.station.slice(0), 'Station');
  b.h.dispose(); booted = null;
  for (const c of cleanups.splice(0)) c();
  return built.bytes;
}

describe('plan-2810 A4 — foreign hot reload in the main document ends every code consent of the package open', () => {
  for (const mode of ['plaintext', 'link-key', 'key + password'] as const) {
    it(`${mode}: share-main ran the main script; after the foreign hot reload neither package nor share-main grants code`, async () => {
      vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice']);
      const w = await buildShareWorld({ script: PLACED, mainScript: MAIN });
      const pkg = await authorPackage(w);
      booted = await bootRealLoaderViewer();
      const v = booted.h.viewer;
      const scripts = new WebComponentPlugin({ allowScripts: false });
      v.use(scripts);
      if (mode !== 'key + password') {
        let bytes = pkg;
        if (mode === 'link-key') {
          const key = randomBytes(32);
          bytes = await encryptGlbLinkKey(pkg, key);
          resetFragmentSecretForTests();
          location.hash = '#k=' + bytesToBase64Url(key);
          initFragmentSecret();
          cleanups.push(setSharedGlbDecryptor(env => decryptModelData(env, { cancellable: true })));
        }
        const fetchImpl = (async () => new Response(bytes.slice(0), { status: 200 })) as typeof fetch;
        expect(await bootSharedGlb(v as unknown as ShareBootViewer, SHARE_URL, { fetch: { fetchImpl } })).toEqual({ ok: true });
      } else {
        const boot = await bootRealEncryptedShare(v as unknown as ShareBootViewer, SHARE_URL, pkg);
        expect(boot.result).toEqual({ ok: true });
        expect(boot.decrypted).toHaveLength(1);
        expect(boot.decrypted[0].plainBytes).toBe(pkg.byteLength);
      }
      await settle(booted);
      await scripts.whenWired();
      expect(v.lastLoadResult?.scriptTrust).toBe('share-main');
      expect(v.placements.referenceSource).not.toBeNull();
      expect(v.modelProvenance.trusted).toBe(mode === 'key + password');
      expect(v.untrustedScriptsRunning).toBe(mode !== 'key + password');
      const main = (): Object3D => v.currentModelRoot!;
      const monitor = (): Object3D | undefined => main().getObjectByName('Monitor');
      const mainInstance = () => scripts.instances.find(i => i.node === monitor());

      // Before: the main document's package script runs under share-main; nothing denies it.
      expect(mainInstance()?.meta.code).toBe(MAIN);
      expect(scripts.instances.some(i => i.meta.code === PLACED)).toBe(true);
      expect(contentCodeTrust.denies?.(main())).toBe(false);

      // The plugin's own hot reload with foreign code in the MAIN document: refused, the package code stays.
      scripts.reload(mainInstance()!.nodePath, FOREIGN);
      await scripts.whenWired();
      expect(contentCodeTrust.denies?.(main())).toBe(true);
      expect(mainInstance()?.meta.code).toBe(MAIN);
      expect(scripts.instances.some(i => i.meta.code === FOREIGN)).toBe(false);
      // A second attempt asks again and is refused again (no consent came back in between).
      scripts.reload(mainInstance()!.nodePath, FOREIGN);
      await scripts.whenWired();
      expect(scripts.instances.some(i => i.meta.code === FOREIGN)).toBe(false);

      // A reload of the SAME open restores the package bytes but not the consent: no script starts.
      const openId = v.documentOpenId;
      await v.reloadModel();
      await settle(booted);
      await scripts.whenWired();
      expect(v.documentOpenId).toBe(openId);
      expect(v.lastLoadResult?.scriptTrust).toBe('share-main');
      expect(monitor()).toBeDefined();
      expect(contentCodeTrust.denies?.(main())).toBe(true);
      expect(scripts.instances).toEqual([]);
    }, 300_000);
  }

  it('without a hot reload the main script keeps running across a reload of the open (control)', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice']);
    const w = await buildShareWorld({ mainScript: MAIN });
    const pkg = await authorPackage(w);
    booted = await bootRealLoaderViewer();
    const v = booted.h.viewer;
    const scripts = new WebComponentPlugin({ allowScripts: false });
    v.use(scripts);
    const fetchImpl = (async () => new Response(pkg.slice(0), { status: 200 })) as typeof fetch;
    expect(await bootSharedGlb(v as unknown as ShareBootViewer, SHARE_URL, { fetch: { fetchImpl } })).toEqual({ ok: true });
    await settle(booted);
    await scripts.whenWired();
    await v.reloadModel();
    await settle(booted);
    await scripts.whenWired();
    expect(contentCodeTrust.denies?.(v.currentModelRoot!)).toBe(false);
    expect(scripts.instances.map(i => i.meta.code)).toEqual([MAIN]);
  }, 300_000);
});
