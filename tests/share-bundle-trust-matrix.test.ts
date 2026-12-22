// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 P1 — trust matrix of a share package (D24, contract-plugins 5a
 * amendment 3dfbd328), at the policy itself (the real-boot half is
 * `share-package-open-context.test.ts`):
 *
 *  - all three transports grant code for one validated open. Only key +
 *    password grants live trust. Another open or a disarmed source ends consent.
 *  - only the main root and placement instances of THIS source count (a foreign
 *    document root hung under the package root does not — post-impl A4);
 *  - only WebComponent code texts read from the checked package bytes run; a hot
 *    reload of foreign code revokes the consent for good (A4);
 *  - an edit revokes it, a reload of the same open does not restore it, an
 *    unchanged reload keeps it (A5);
 *  - the receiver lock of the open is `export` and is never relaxed by a reload.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { decryptModelData, initFragmentSecret, resetFragmentSecretForTests } from '../src/core/hmi/password-gate';
import { bytesToBase64Url, encryptGlb, encryptGlbLinkKey, randomBytes } from '../src/core/persistence/rv-crypto-utils';
import { containerBytes } from './helpers/share-container';
import { Object3D } from 'three';
import { contentCodeTrust } from '../src/core/engine/rv-script-trust';
import { bumpModelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import {
  beginSharePackageSession, settleSharePackageSession, resetSharePackageSessionForTests, sharePackageConsentLive, type PackageViewer,
} from '../src/core/share/rv-share-package-receive';
import { clearReceiverRestrictions, isReceiverExportLocked, isReceiverEditLocked, settleReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
import type { ExclusiveReferenceSource } from '../src/core/engine/rv-reference-source';

const PKG_CODE = 'export default class Lamp { onStart() {} }';
const FOREIGN_CODE = 'export default class Other { onStart() { fetch("https://x.invalid"); } }';
const KEY = 'resolved:share-package:tok~d1:d1';

function scripted(name: string, code: string): Object3D {
  const n = new Object3D();
  n.name = name;
  n.userData.realvirtual = { WebComponent: { Code: code } };
  return n;
}

function world() {
  const root = new Object3D();
  const placed = new Object3D(); placed.add(scripted('Lamp', PKG_CODE)); root.add(placed);
  const foreignDoc = new Object3D(); foreignDoc.add(scripted('Other', FOREIGN_CODE)); root.add(foreignDoc);
  const source = { exclusive: true, scopeOfKey: (k: string) => (k === KEY ? { providerId: 'share-package', sourceId: 'tok~d1' } : null) } as unknown as ExclusiveReferenceSource;
  const listeners = new Map<string, Set<() => void>>();
  let ready: () => void = () => {};
  const viewer = {
    documentOpenId: 7 as number | undefined,
    currentModelRoot: root as Object3D | null,
    placements: {
      referenceSource: source as ExclusiveReferenceSource | null,
      instanceOf: (n: Object3D) => (n === placed ? { baked: { assetId: KEY } } : n === foreignDoc ? { baked: { assetId: 'resolved:project:prj:other' } } : null),
    },
    on(event: 'model-cleared' | 'model-loaded', cb: () => void) {
      const set = listeners.get(event) ?? new Set(); set.add(cb); listeners.set(event, set);
      return () => { set.delete(cb); };
    },
    whenSceneReady: () => new Promise<void>(r => { ready = r; }),
    emit(event: string) { for (const cb of [...(listeners.get(event) ?? [])]) cb(); },
    sceneReady: () => ready(),
  };
  const allows = (node: Object3D, running: { node: Object3D; ok: boolean; meta: { code: string } }[] = []) =>
    contentCodeTrust.allows?.(node, () => true, running) === true;
  const pkg = { source, codes: new Set([PKG_CODE]) };
  const asPackageViewer: PackageViewer = viewer; // the session takes exactly what the boot hands it
  void asPackageViewer;
  return { root, placed, foreignDoc, source, viewer, allows, pkg };
}

const tick = () => new Promise(r => setTimeout(r, 0));

const initialUrl = location.href;
afterEach(() => {
  resetSharePackageSessionForTests(); clearReceiverRestrictions(); clearSharedGlb();
  resetFragmentSecretForTests(); history.replaceState(history.state, '', initialUrl); vi.unstubAllGlobals();
});

describe('plan-2810 — package trust matrix', () => {
  it('key + password: package documents of this open run, until the first edit', () => {
    const w = world();
    beginSharePackageSession(w.viewer, w.pkg, 7);
    expect(w.allows(w.placed)).toBe(true); // during the initial materialisation
    settleSharePackageSession(w.viewer);
    expect(w.allows(w.placed)).toBe(true);
    bumpModelEditEpoch('component-field');
    expect(w.allows(w.placed)).toBe(false); // an edit ends the code consent
    expect(sharePackageConsentLive()).toBe(false);
  });

  it.each(['share-open', 'share-link-key', 'share-encrypted'] as const)('%s separates validated code from live access', async source => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice']);
    const live = source === 'share-encrypted';
    const plain = await containerBytes(), key = randomBytes(32);
    const bytes = live ? await encryptGlb(plain, 'pass', key, { iterations: 1000 })
      : source === 'share-link-key' ? await encryptGlbLinkKey(plain, key) : plain;
    if (source !== 'share-open') {
      location.hash = '#k=' + bytesToBase64Url(key) + (live ? '&pw=pass' : '');
      initFragmentSecret();
    }
    const restore = setSharedGlbDecryptor(env => decryptModelData(env, { cancellable: true }));
    const loadModel = vi.fn<ShareBootViewer['loadModel']>(async () => {});
    try {
      expect(await bootSharedGlb({ loadModel }, 'https://files.example.org/station.glb',
        { fetch: { fetchImpl: async () => new Response(bytes) } })).toEqual({ ok: true });
      const load = loadModel.mock.calls[0]![1];
      expect(load).toMatchObject({ scriptTrust: 'share-main', trust: { trusted: live },
        provenance: { source, trusted: live }, receiver: { exportLocked: true }, referenceSource: { exclusive: true } });
      expect(load.provenance).not.toHaveProperty('trustRecordKey');
    } finally { restore(); }

    const w = world();
    beginSharePackageSession(w.viewer, w.pkg, 7);
    settleSharePackageSession(w.viewer);
    expect(w.allows(w.placed)).toBe(true);
    expect(w.allows(w.foreignDoc)).toBe(false);
    w.viewer.documentOpenId = 8;
    expect(w.allows(w.placed)).toBe(false);
  });

  it('only instances of THIS source and only the validated code texts (A4)', () => {
    const w = world();
    beginSharePackageSession(w.viewer, w.pkg, 7);
    settleSharePackageSession(w.viewer);
    // A foreign document root under the package root: not an instance of the package source.
    expect(w.allows(w.foreignDoc)).toBe(false);
    // A node that is no placement instance at all, hung under the main root.
    const loose = scripted('Loose', PKG_CODE); w.root.add(loose);
    expect(w.allows(loose)).toBe(false);
    // Foreign code under a package instance (an injected node) is refused.
    const injected = scripted('Injected', FOREIGN_CODE); w.placed.add(injected);
    expect(w.allows(w.placed)).toBe(false);
    w.placed.remove(injected);
    // A running instance whose code is not the package's own is refused.
    expect(w.allows(w.placed, [{ node: w.placed.children[0], ok: true, meta: { code: FOREIGN_CODE } }])).toBe(false);
    expect(w.allows(w.placed, [{ node: w.placed.children[0], ok: true, meta: { code: PKG_CODE } }])).toBe(true);
  });

  it('a hot reload of foreign code revokes the consent for good (A4)', () => {
    const w = world();
    beginSharePackageSession(w.viewer, w.pkg, 7);
    settleSharePackageSession(w.viewer);
    contentCodeTrust.reload?.(w.placed, PKG_CODE, w.placed.children[0]);
    expect(w.allows(w.placed)).toBe(true); // reloading the package's own text changes nothing
    contentCodeTrust.reload?.(w.placed, FOREIGN_CODE, w.placed.children[0]);
    expect(w.allows(w.placed)).toBe(false);
    contentCodeTrust.reload?.(w.placed, PKG_CODE, w.placed.children[0]);
    expect(w.allows(w.placed)).toBe(false); // sticky within the open
  });

  it('an unchanged reload keeps the consent; an edit before a reload revokes it for good (A5)', async () => {
    const w = world();
    beginSharePackageSession(w.viewer, w.pkg, 7);
    settleSharePackageSession(w.viewer);
    // Reload of the same open: clear, load (the materialisation bumps the epoch), scene ready.
    w.viewer.emit('model-cleared');
    w.viewer.emit('model-loaded');
    bumpModelEditEpoch('placement-instance');
    w.viewer.sceneReady(); await tick();
    expect(w.allows(w.placed)).toBe(true);
    // An edit, then a reload: the consent stays revoked.
    bumpModelEditEpoch('component-field');
    w.viewer.emit('model-cleared');
    w.viewer.emit('model-loaded');
    w.viewer.sceneReady(); await tick();
    expect(w.allows(w.placed)).toBe(false);
  });

  it('another open or a disarmed source ends the consent; foreign content never had it', () => {
    const w = world();
    beginSharePackageSession(w.viewer, w.pkg, 7);
    expect(w.allows(new Object3D())).toBe(false);
    w.viewer.documentOpenId = 8;
    expect(w.allows(w.placed)).toBe(false);
    w.viewer.documentOpenId = 7;
    w.viewer.placements.referenceSource = null;
    expect(w.allows(w.placed)).toBe(false);
    // The next open's clear ends the session itself (no viewer or package kept alive, A6).
    w.viewer.documentOpenId = 9;
    w.viewer.emit('model-cleared');
    w.viewer.documentOpenId = 7;
    w.viewer.placements.referenceSource = w.source;
    expect(sharePackageConsentLive()).toBe(false);
  });

  it('the receiver lock is export-only and survives a reload of the same open', () => {
    const w = world();
    beginSharePackageSession(w.viewer, w.pkg, 7);
    settleSharePackageSession(w.viewer);
    expect(isReceiverExportLocked()).toBe(true);
    expect(isReceiverEditLocked()).toBe(false);
    // A reload of the same open settles again without the package facts: it can only add.
    settleReceiverRestrictions(7, { edit: false, export: false });
    expect(isReceiverExportLocked()).toBe(true);
  });
});
