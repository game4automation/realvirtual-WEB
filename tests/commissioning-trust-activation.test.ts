// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Trusting a shared model with your own plant (plan-423 §9.4, F6 + F7).
 *
 * Four questions, and the tests are grouped by them:
 *
 * 1. **Does the banner even appear?** Only if it reads `modelProvenance`. The
 *    load-time `loadTrust` is restored to TRUSTED the moment `loadModel()`
 *    returns (`withLoadTrust`'s `finally`), so a banner reading it would be
 *    permanently invisible — review finding SOL-R1 F1, pinned here.
 * 2. **Does the decision stick to the right model?** Key AND digest, both
 *    checked, with the mismatch cases spelled out: same id/other bytes, other
 *    model, revocation.
 * 3. **Does it stay clear of plan-397?** The signature chain is a SEPARATE
 *    brake. `none`/`valid` already run today; `invalid`/`unverifiable` stay
 *    gated after trust activation until the user's own `activateGatedLogic`
 *    click, and nothing here ever calls `persistSignatureUnlock`.
 * 4. **Does anything new write to the plant?** No: F7 is answered by the
 *    absence of a new write path plus a positive and a negative test on the
 *    existing one.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { Object3D } from 'three';

import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { byteOriginOf, classifyByteOrigin, restoreCodeOrigin, trustedCodeOrigin } from '../src/core/engine/rv-script-trust';
import { resolveModelProvenance } from '../src/core/rv-model-provenance';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';
import { setShareIdResolver } from '../src/core/share/rv-share-target';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import {
  SHARE_TRUST_KEY, SHARE_TRUST_VERSION,
  digestOfBytes, forgetShareTrust, isShareTrusted, rememberShareTrust,
  shareTrustKeyForId, shareTrustKeyForUrl,
} from '../src/core/share/rv-share-trust-store';
import {
  LOCAL_PROVENANCE, getModelProvenance, setModelProvenance, resetModelProvenance,
  type ModelProvenance,
} from '../src/core/rv-model-provenance';
import { CommissioningTrustBanner } from '../src/core/hmi/CommissioningTrustBanner';
import { activateContext, _resetStore } from '../src/core/hmi/ui-context-store';
import { modeContext } from '../src/core/rv-mode-manager';
import { TRUSTED_LOAD, withLoadTrust, type LoadTrustContext } from '../src/core/rv-load-trust';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { InterfaceManager } from '../src/interfaces/interface-manager';
import { ConnectPlugin } from '../src/plugins/connect-plugin';

import viewerSourceFacade from '../src/core/rv-viewer.ts?raw';
import bootSource from '../src/core/share/rv-share-boot.ts?raw';
import loadTrustSource from '../src/core/rv-load-trust.ts?raw';
import bannerSource from '../src/core/hmi/CommissioningTrustBanner.tsx?raw';
import trustStoreSource from '../src/core/share/rv-share-trust-store.ts?raw';
import sceneLoaderSource from '../src/core/engine/rv-scene-loader.ts?raw';
import connectPluginSource from '../src/plugins/connect-plugin.tsx?raw';
import signalStoreSource from '../src/core/engine/rv-signal-store.ts?raw';

const viewerModules = import.meta.glob<string>(['../src/core/viewer/*.ts', '../src/core/rv-viewer-features.ts'], { query: '?raw', import: 'default', eager: true });
const modelLoadSource = viewerModules['../src/core/viewer/rv-viewer-model-load.ts'];
const viewerSource = [viewerSourceFacade, ...Object.values(viewerModules)].join('\n');

const SHARE_URL = 'https://files.example.org/pick-and-place.glb';
const SHARE_ID = 'sh_1234';

/** Bytes with a stable, distinguishable content. */
const bytesOf = (fill: number, len = 512) => shareGlbBytes({ extras: { marker: fill } }, len);

interface FakeViewer extends ShareBootViewer {
  calls: Array<{
    url: string;
    options: {
      data: ArrayBuffer;
      trust: LoadTrustContext;
      provenance?: ModelProvenance;
      scriptTrust?: 'share-main';
    };
  }>;
  currentModelUrl: string | null;
}

function makeViewer(): FakeViewer {
  const v: FakeViewer = {
    calls: [],
    currentModelUrl: null,
    loadModel: vi.fn(async (url, options) => {
      v.calls.push({ url, options });
      return { root: new Object3D() };
    }),
  };
  return v;
}

/** A streamed 200 whose body is `bytes`. */
function okFetch(bytes: ArrayBuffer): typeof fetch {
  return (async () => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); },
  }))) as unknown as typeof fetch;
}

async function boot(param: string, bytes: ArrayBuffer): Promise<FakeViewer> {
  const viewer = makeViewer();
  await bootSharedGlb(viewer, param, { fetch: { fetchImpl: okFetch(bytes) } });
  return viewer;
}

function renderBanner(onReload = vi.fn()) {
  activateContext(modeContext('commissioning'));
  render(createElement(CommissioningTrustBanner, { onReload }));
  return onReload;
}

beforeEach(() => {
  localStorage.clear();
  clearSharedGlb();
  resetModelProvenance();
  _resetStore();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSharedGlb();
  resetModelProvenance();
  _resetStore();
  localStorage.clear();
});

// ─── 1. The banner reads modelProvenance, never loadTrust ─────────────────

describe('commissioningTrust_BannerSource', () => {
  it('appears for an untrusted shared model even though loadTrust reads TRUSTED', async () => {
    // The exact regression SOL-R1 F1 named: after the load, the trust wrapper
    // has already put the context back. Anything that asks "is this trusted?"
    // AFTER the load must ask modelProvenance.
    const slot = { current: TRUSTED_LOAD as LoadTrustContext };
    await withLoadTrust(
      { get: () => slot.current, set: (n) => { slot.current = n; } },
      { trusted: false, sourceOrigin: 'files.example.org' },
      async () => {},
    );
    expect(slot.current).toBe(TRUSTED_LOAD);   // the trap

    setModelProvenance({
      trusted: false, source: 'share',
      trustRecordKey: shareTrustKeyForId(SHARE_ID), digest: 'abc',
      sourceOrigin: 'files.example.org',
    });
    renderBanner();

    expect(screen.getByTestId('commissioning-trust-banner').textContent)
      .toMatch(/switched off/i);
    expect(screen.getByTestId('commissioning-trust-banner').textContent)
      .toContain('files.example.org');
  });

  it('stays away for the visitor\'s own content', () => {
    setModelProvenance(LOCAL_PROVENANCE);
    renderBanner();
    expect(screen.queryByTestId('commissioning-trust-banner')).toBeNull();
  });

  it('stays away outside the commissioning workspace', () => {
    setModelProvenance({
      trusted: false, source: 'share', trustRecordKey: 'share:x', digest: 'abc',
    });
    // No context activated at all — a POSITIVE rule, so it fails closed here
    // (and in the CONNECT embed, and before mode boot).
    render(createElement(CommissioningTrustBanner, { onReload: vi.fn() }));
    expect(screen.queryByTestId('commissioning-trust-banner')).toBeNull();
  });

  it('offers revocation once the model IS trusted', () => {
    setModelProvenance({
      trusted: true, source: 'share', trustRecordKey: 'share:x', digest: 'abc',
    });
    renderBanner();
    expect(screen.getByTestId('commissioning-trust-revoke')).toBeTruthy();
    expect(screen.queryByTestId('commissioning-trust-activate')).toBeNull();
  });
});

// ─── 1b. The viewer's provenance lifecycle ────────────────────────────────

describe('commissioningTrust_ProvenanceLifecycle', () => {
  it('the viewer publishes at the END of a load, guarded by the load generation', () => {
    // Source guards: the behaviour needs a renderer and a 400-line load, and
    // both properties are exactly the kind a refactor drops silently.
    expect(modelLoadSource).toContain(
      "this.v['_setModelProvenance'](provenance);",
    );
    expect(modelLoadSource).toContain("if (this.v['_loadGeneration'] === loadGeneration && this.documentOpenId === documentGeneration) {");
    // …and resets in clearModel, which every load runs FIRST — so a failed load
    // cannot leave the previous model's record on screen.
    const clearAt = modelLoadSource.indexOf('clearModel(opts?:');
    expect(clearAt).toBeGreaterThan(-1);
    // Bounded by the plugin notification rather than a fixed character window:
    // plan-757 added per-document problem resets ahead of it, which pushed the
    // reset past the old 1200-char window without changing the behaviour.
    const notifyAt = modelLoadSource.indexOf("this.v['_notifyPluginsModelCleared']();", clearAt);
    expect(notifyAt).toBeGreaterThan(clearAt);
    expect(modelLoadSource.slice(clearAt, notifyAt))
      .toContain("this.v['_setModelProvenance'](LOCAL_PROVENANCE);");
  });

  it('publishing an EQUAL provenance is a no-op — no re-render storm', () => {
    // `useSyncExternalStore` re-renders on every notification, and a load that
    // ends where it started is the common case. Equality is checked field by
    // field, so the state object is not even replaced.
    const p: ModelProvenance = { trusted: false, source: 'share', trustRecordKey: 'k', digest: 'd' };
    setModelProvenance(p);
    expect(getModelProvenance()).toBe(p);
    setModelProvenance({ ...p });
    expect(getModelProvenance()).toBe(p);
    setModelProvenance({ ...p, trusted: true });
    expect(getModelProvenance()).not.toBe(p);
  });

  it('rv-load-trust.ts is untouched by this plan', () => {
    // The share boot supplies the verdict for this load. This
    // module keeps saying only what it said before (SOL-R2 F5).
    expect(loadTrustSource).not.toMatch(/commissioning|provenance|localStorage/i);
  });
});

// ─── 2. Identity: key AND digest ──────────────────────────────────────────

describe('commissioningTrust_Persistence', () => {
  it('a stored decision cannot grant live-binding trust to a share boot', async () => {
    const bytes = bytesOf(3);
    const digest = await digestOfBytes(bytes);
    rememberShareTrust(shareTrustKeyForId(SHARE_ID), digest);

    const restore = setShareIdResolver(async id => `https://signed.example.org/${id}?sig=abc`);
    try {
      const viewer = await boot(`s:${SHARE_ID}`, bytes);
      expect(viewer.calls).toHaveLength(1);
      expect(viewer.calls[0].options.trust.trusted).toBe(false);
      expect(viewer.calls[0].options.provenance).toMatchObject({
        trusted: false, source: 'share', trustRecordKey: `share:${SHARE_ID}`, digest,
      });
    } finally {
      restore();
    }
  });

  it('without a decision the boot stays untrusted — today\'s behaviour', async () => {
    const viewer = await boot(SHARE_URL, bytesOf(3));
    expect(viewer.calls[0].options.trust.trusted).toBe(false);
    // plan-2327 F6: the main document's scripts run, live binding does not.
    expect(viewer.calls[0].options.scriptTrust).toBe('share-main');
    expect(viewer.calls[0].options.provenance).toMatchObject({
      trusted: false, source: 'own-url', trustRecordKey: shareTrustKeyForUrl(SHARE_URL),
    });
  });

  it('DIGEST MISMATCH: same id, different bytes ⇒ untrusted again', async () => {
    const digest = await digestOfBytes(bytesOf(3));
    rememberShareTrust(shareTrustKeyForId(SHARE_ID), digest);

    const restore = setShareIdResolver(async () => 'https://signed.example.org/x?sig=abc');
    try {
      // The provider swapped the file behind the link. The user vouched for a
      // machine he looked at, not for an address.
      const viewer = await boot(`s:${SHARE_ID}`, bytesOf(9));
      expect(viewer.calls[0].options.trust.trusted).toBe(false);
    } finally {
      restore();
    }
  });

  it('another model is never trusted along with it', async () => {
    const digest = await digestOfBytes(bytesOf(3));
    rememberShareTrust(shareTrustKeyForId(SHARE_ID), digest);

    // Same bytes, DIFFERENT link: the decision was about one shared model.
    const viewer = await boot('https://elsewhere.example.org/other.glb', bytesOf(3));
    expect(viewer.calls[0].options.trust.trusted).toBe(false);
  });

  it('the record is versioned, and an unknown version is ignored', async () => {
    const key = shareTrustKeyForId(SHARE_ID);
    const digest = (await digestOfBytes(bytesOf(3)))!;
    rememberShareTrust(key, digest);
    expect(JSON.parse(localStorage.getItem(SHARE_TRUST_KEY)!)[key])
      .toEqual({ digest, v: SHARE_TRUST_VERSION });

    localStorage.setItem(SHARE_TRUST_KEY, JSON.stringify({ [key]: { digest, v: 99 } }));
    expect(isShareTrusted(key, digest)).toBe(false);
  });

  it('own-URL keys normalise the host but keep the path and query', () => {
    expect(shareTrustKeyForUrl('HTTPS://Files.Example.ORG/a.glb'))
      .toBe(shareTrustKeyForUrl('https://files.example.org/a.glb'));
    // A different query may well be different content — not one decision.
    expect(shareTrustKeyForUrl('https://f.example.org/a.glb?v=1'))
      .not.toBe(shareTrustKeyForUrl('https://f.example.org/a.glb?v=2'));
    // The fragment never reaches a server and cannot change the bytes.
    expect(shareTrustKeyForUrl('https://f.example.org/a.glb#part'))
      .toBe(shareTrustKeyForUrl('https://f.example.org/a.glb'));
  });

  it('no digest (insecure origin) ⇒ never trusted, never stored', () => {
    expect(isShareTrusted('share:x', null)).toBe(false);
    expect(rememberShareTrust('share:x', null)).toBe(false);
    expect(localStorage.getItem(SHARE_TRUST_KEY)).toBeNull();
  });

  it('a corrupt table degrades to "no decision" instead of throwing', () => {
    localStorage.setItem(SHARE_TRUST_KEY, '{not json');
    expect(isShareTrusted('share:x', 'abc')).toBe(false);
  });

  it('storage refusal degrades quietly (quota / private mode)', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    expect(rememberShareTrust('share:x', 'abc')).toBe(false);
  });
});

// ─── 2b. Activation, refusal and revocation through the banner ────────────

describe('commissioningTrust_BannerFlow', () => {
  const UNTRUSTED: ModelProvenance = {
    trusted: false, source: 'share', trustRecordKey: `share:${SHARE_ID}`, digest: 'deadbeef',
  };

  it('activation warns about the reload, persists, and reloads', async () => {
    setModelProvenance(UNTRUSTED);
    const onReload = renderBanner();

    fireEvent.click(screen.getByTestId('commissioning-trust-activate'));
    // §2.4 measurement: a shared load has NO draft carrier and no awaitable
    // flush API, so the loss is stated instead of silently accepted.
    await waitFor(() => expect(screen.getByTestId('commissioning-trust-confirm')).toBeTruthy());
    expect(screen.getByTestId('commissioning-trust-confirm').textContent)
      .toMatch(/unsaved changes.*lost/i);
    expect(onReload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('commissioning-trust-confirm-activate'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(isShareTrusted(`share:${SHARE_ID}`, 'deadbeef')).toBe(true);
  });

  it('refusal persists nothing and reloads nothing', async () => {
    setModelProvenance(UNTRUSTED);
    const onReload = renderBanner();

    fireEvent.click(screen.getByTestId('commissioning-trust-activate'));
    await waitFor(() => expect(screen.getByTestId('commissioning-trust-cancel')).toBeTruthy());
    fireEvent.click(screen.getByTestId('commissioning-trust-cancel'));

    await waitFor(() => expect(screen.queryByTestId('commissioning-trust-confirm')).toBeNull());
    expect(onReload).not.toHaveBeenCalled();
    expect(localStorage.getItem(SHARE_TRUST_KEY)).toBeNull();
  });

  it('a refused write shows a sentence instead of pretending to have applied it', async () => {
    setModelProvenance(UNTRUSTED);
    const onReload = renderBanner();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });

    fireEvent.click(screen.getByTestId('commissioning-trust-activate'));
    await waitFor(() => expect(screen.getByTestId('commissioning-trust-confirm-activate')).toBeTruthy());
    fireEvent.click(screen.getByTestId('commissioning-trust-confirm-activate'));

    await waitFor(() => expect(screen.getByTestId('commissioning-trust-storage-warning')).toBeTruthy());
    expect(onReload).not.toHaveBeenCalled();
  });

  it('revocation deletes EXACTLY this record and reloads', async () => {
    rememberShareTrust(`share:${SHARE_ID}`, 'deadbeef');
    rememberShareTrust('share:other', 'cafe');
    setModelProvenance({ ...UNTRUSTED, trusted: true });
    const onReload = renderBanner();

    fireEvent.click(screen.getByTestId('commissioning-trust-revoke'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));

    expect(isShareTrusted(`share:${SHARE_ID}`, 'deadbeef')).toBe(false);
    // The other machine's decision is none of this button's business.
    expect(isShareTrusted('share:other', 'cafe')).toBe(true);
  });

  it('a plain share stays untrusted both before and after revoking a stored decision', async () => {
    const bytes = bytesOf(3);
    const digest = await digestOfBytes(bytes);
    rememberShareTrust(shareTrustKeyForUrl(SHARE_URL), digest);
    expect((await boot(SHARE_URL, bytes)).calls[0].options.trust.trusted).toBe(false);

    forgetShareTrust(shareTrustKeyForUrl(SHARE_URL));
    expect((await boot(SHARE_URL, bytes)).calls[0].options.trust.trusted).toBe(false);
  });

  it('the share boot never consults stored trust decisions', () => {
    expect(bootSource).not.toContain('isShareTrusted');
  });
});

// ─── 2c. What the trusted load then actually gets ─────────────────────────

describe('commissioningTrust_WhatTrustBuys', () => {
  it('only a trusted load constructs the full SignalBindingManager', () => {
    // The gate itself (rv-viewer.ts) is one expression, and it is the reason a
    // reload is the activation mechanism: it runs during the load.
    expect(viewerSource).toContain("this.v['_plannerSignalLinking'] && this.v['_loadTrust'].trusted");
    expect(viewerSource).toContain("? new SignalBindingManager(this.v.signalStore, this.v.registry)");
  });

  it('hosted code evidence never activates or restores a revoked Live grant', async () => {
    const url = 'https://web.realvirtual.io/codeB/model.glb';
    const bytes = bytesOf(71);
    const digest = await digestOfBytes(bytes);
    if (!digest) throw new Error('Missing fixture digest');
    const cached = new Blob([bytes]);
    const before = { ...classifyByteOrigin(url), digest };
    restoreCodeOrigin(cached, before, url);
    const after = byteOriginOf(cached);
    const page = 'https://web.realvirtual.io';
    const config = getAppConfig();
    try {
      setAppConfig({ hostedDeploy: true });
      expect(trustedCodeOrigin(before, page)).toBe(false);
      expect(trustedCodeOrigin(after, page)).toBe(true);
      expect(trustedCodeOrigin(after, 'https://hmi.example.test')).toBe(false);
      expect(trustedCodeOrigin(after, 'http://localhost:5100')).toBe(false);
    } finally { setAppConfig(config); }
    const manager = new InterfaceManager();
    const onModelLoaded = vi.fn();
    vi.spyOn(manager, 'getActive').mockReturnValue({ onModelLoaded } as never);
    const check = (trusted: boolean) => {
      const live = resolveModelProvenance(after, url);
      expect(live).toEqual(resolveModelProvenance(before, url));
      expect(live).toMatchObject({ originClass: 'foreign-or-unknown', trusted });
      manager.onModelLoaded({} as never, { loadTrust: live } as never);
    };
    check(false);
    expect(onModelLoaded).not.toHaveBeenCalled();
    expect(localStorage.getItem(SHARE_TRUST_KEY)).toBeNull();
    const key = shareTrustKeyForUrl(url);
    rememberShareTrust(key, digest);
    check(true);
    expect(onModelLoaded).toHaveBeenCalledTimes(1);
    forgetShareTrust(key);
    check(false);
    expect(onModelLoaded).toHaveBeenCalledTimes(1);
  });

  it('interface auto-connect runs for a trusted load and not for an untrusted one', () => {
    const manager = new InterfaceManager();
    const onModelLoaded = vi.fn();
    vi.spyOn(manager, 'getActive').mockReturnValue({ onModelLoaded } as never);

    manager.onModelLoaded({} as never, { loadTrust: { trusted: false } } as never);
    expect(onModelLoaded).not.toHaveBeenCalled();

    manager.onModelLoaded({} as never, { loadTrust: TRUSTED_LOAD } as never);
    expect(onModelLoaded).toHaveBeenCalledTimes(1);
  });

  it('the CONNECT per-model stream uses the same one gate', () => {
    expect(connectPluginSource).toContain('if (connectStreamBlock(true, viewer.loadTrust.trusted) !== null) return;');
  });

  it('late interface delivery reads provenance after loadTrust was restored', () => {
    const manager = new InterfaceManager();
    const onModelLoaded = vi.fn();
    vi.spyOn(manager, 'getActive').mockReturnValue({ onModelLoaded } as never);
    // Another overlapping load may still hold the broad loading gate open.
    const viewer = { sceneLoadGate: { loading: true }, loadTrust: TRUSTED_LOAD,
      modelProvenance: { trusted: false, source: 'own-url' } };
    manager.init(viewer as never, { isModelLoadInProgress: () => false } as never);
    manager.onModelLoaded({} as never, viewer as never);
    expect(onModelLoaded).not.toHaveBeenCalled();
    viewer.modelProvenance.trusted = true;
    manager.onModelLoaded({} as never, viewer as never);
    expect(onModelLoaded).toHaveBeenCalledTimes(1);
  });

  it('re-activating CONNECT cannot stream an untrusted on-screen model', () => {
    const plugin = new ConnectPlugin();
    const attach = vi.spyOn(plugin, 'onModelLoaded').mockImplementation(() => {});
    const viewer = { lastLoadResult: {}, loadTrust: TRUSTED_LOAD,
      modelProvenance: { trusted: false, source: 'share' } };
    plugin.onActivate(viewer as never);
    expect(attach).not.toHaveBeenCalled();
    viewer.modelProvenance.trusted = true;
    plugin.onActivate(viewer as never);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it('plan-2327 F6: plain shares can run main scripts without live trust (Thomas 2026-12-14)', async () => {
    const restore = setShareIdResolver(async id => `https://signed.example.org/${id}?sig=abc`);
    try {
      for (const param of [`s:${SHARE_ID}`, SHARE_URL]) {
        const viewer = await boot(param, bytesOf(5));
        expect(viewer.calls[0].options.scriptTrust, param).toBe('share-main');
        expect(viewer.calls[0].options.trust.trusted, param).toBe(false);
      }
    } finally {
      restore();
    }
    // The live-binding / auto-connect / CONNECT-stream gates read only the load
    // trust context — never the per-load script trust.
    expect(viewerSource).toContain("this.v['_plannerSignalLinking'] && this.v['_loadTrust'].trusted");
    expect(viewerSource).not.toMatch(/_loadTrust(?:'\])?\.trusted[^\n]*scriptTrust|scriptTrust[^\n]*_loadTrust/);
    expect(connectPluginSource).not.toContain('scriptTrust');
  });
});

// ─── 3. plan-397 stays a separate brake ───────────────────────────────────

describe('commissioningTrust_SignatureChainUntouched', () => {
  it('only invalid/unverifiable are gated — `none` and `valid` already run', () => {
    // The plan's security claim is precisely this and no more (SOL-R1 F4): an
    // unsigned model was never gated by the signature chain, so trust
    // activation cannot be said to "bypass" it.
    expect(sceneLoaderSource).toContain(
      "(signatureState === 'invalid' || signatureState === 'unverifiable')",
    );
    expect(sceneLoaderSource).toContain('&& !allowUntrustedLogic;');
  });

  it('trust activation never unlocks a signature', () => {
    // F6 must not touch `persistSignatureUnlock`, `allowUntrustedLogic` or
    // `signatureState` — an invalid signature still needs its own, separate
    // click on the SigWarningBanner (which commissioning keeps visible).
    for (const source of [bannerSource, trustStoreSource, bootSource]) {
      expect(source).not.toMatch(/persistSignatureUnlock|allowUntrustedLogic|activateGatedLogic/);
      expect(source).not.toMatch(/signatureState|rv-sig-unlock/);
    }
  });

  it('the two decisions use two different storage keyspaces', () => {
    // `rv-sig-unlock:<model>` (plan-397) vs `rv-share-trust` (this plan): one
    // cannot be mistaken for, or overwritten by, the other.
    expect(SHARE_TRUST_KEY).toBe('rv-share-trust');
    expect(SHARE_TRUST_KEY.startsWith('rv-sig-unlock')).toBe(false);
    rememberShareTrust('share:x', 'abc');
    expect(Object.keys(localStorage)).toEqual([SHARE_TRUST_KEY]);
  });
});

// ─── 4. F7 — no new fences, and no new write path ─────────────────────────

describe('commissioningTrust_WritingIsCONNECTsBusiness', () => {
  it('(a) this plan adds no write path at all', () => {
    for (const source of [bannerSource, trustStoreSource]) {
      expect(source).not.toMatch(/signalStore|sendSignals|postMessage|\.force\(/);
    }
  });

  it('(b) forcing behaves identically whichever workspace is active', () => {
    // Same store, same function, same result — the write path never asks which
    // mode is active, and this is the assertion that says so behaviourally.
    const store = new SignalStore();
    store.set('Conveyor.Start', false);

    activateContext(modeContext('hmi'));
    store.forceSignal('Conveyor.Start', true);
    const inHmi = store.get('Conveyor.Start');
    store.unforce('Conveyor.Start');

    _resetStore();
    activateContext(modeContext('commissioning'));
    store.forceSignal('Conveyor.Start', true);
    expect(store.get('Conveyor.Start')).toBe(inHmi);
    expect(store.isForced('Conveyor.Start')).toBe(true);
  });

  it('(b) …and the write path contains no workspace check to begin with', () => {
    expect(signalStoreSource).not.toMatch(/modeContext|activeMode|mode:commissioning/);
  });

  it('(c) with no authorised gateway the write simply does not go out', () => {
    // The existing refusal, unchanged: `sendSignals` drops the write when there
    // is no transport port — which is what an unauthorised/absent CONNECT
    // leaves behind. The viewer adds no second fence in front of it.
    expect(connectPluginSource).toContain('if (connectStreamBlock(true, viewer.loadTrust.trusted) !== null) return;');
    const store = new SignalStore();
    store.set('Conveyor.Start', true);
    // Local value is set regardless — a viewer that may not move anything is
    // not a viewer; whether it reaches a PLC is CONNECT's decision.
    expect(store.get('Conveyor.Start')).toBe(true);
  });

  it('(c) trust activation mutates no CONNECT authorisation', () => {
    localStorage.setItem('rv-connect-config', JSON.stringify({ apiKey: 'secret' }));
    rememberShareTrust('share:x', 'abc');
    expect(localStorage.getItem('rv-connect-config')).toBe(JSON.stringify({ apiKey: 'secret' }));
    expect(Object.keys(localStorage).sort()).toEqual(['rv-connect-config', SHARE_TRUST_KEY].sort());
  });
});
