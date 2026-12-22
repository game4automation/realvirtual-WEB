// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2327 §9.6 (F6) — GLB scripts run in share links, for the MAIN document only.
 *
 * Every case goes through the REAL share boot (`bootSharedGlb`) into a REAL viewer
 * with the real `WebComponentPlugin` (QuickJS), the way `main.ts` builds it:
 *  - opaque `s:<id>`, own URL and encrypted: the main document's script runs (an
 *    instance exists and a local signal changes);
 *  - placed content in the same load (a `_layoutId` subtree, and a placement
 *    announced by `layout-content-added`) gets no instance;
 *  - an EXPORTED GLB with a main script and an EMBEDDED `AssetReference` carrying
 *    its own script: only the main script runs (the export removes the layout
 *    marker, so only the reference identifies the foreign subtree — §2.6);
 *  - the same, but the foreign script node is re-parented OUT of the reference
 *    subtree by `KinematicParentEnable` in the recipe's `prepare` (post-impl
 *    review B1): the provenance stamp taken before the hooks keeps it gated;
 *    the stamp is runtime-only and never reaches an exported file;
 *  - clear and plugin deactivation while QuickJS is still loading (injected cold
 *    host) leave no instances behind (plugins rule 4);
 *  - `?glb=…&scripts`: the session-wide gate stays closed (`main.ts`), placed
 *    content stays gated, the main document still runs;
 *  - a later load without the option, and a failed load, carry no trust;
 *  - only key + password decryption grants session live trust (Thomas, 2026-12-14).
 */

import { collectMainBootSources, mainBootOrderProblems } from './helpers/main-boot-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Object3D, Scene } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { setAssetReference, stampAssetReferenceProvenance } from '../src/core/engine/rv-asset-reference';
import { RV_IN_ASSET_REFERENCE_KEY } from '../src/core/engine/rv-authored-keys';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { encryptGlb, decryptGlb, randomBytes, FRAGMENT_BYTES } from '../src/core/persistence/rv-crypto-utils';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { RVScriptHost } from '../src/core/engine/rv-script-host';
import { bootSharedGlb } from '../src/core/share/rv-share-boot';
import { setShareIdResolver } from '../src/core/share/rv-share-target';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { resetModelProvenance } from '../src/core/rv-model-provenance';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import mainBootEntrySource from '../src/main.ts?raw';
const mainBootModules = import.meta.glob<string>('../src/boot/*.ts', { query: '?raw', import: 'default', eager: true });
const mainBootSources = collectMainBootSources(mainBootEntrySource, mainBootModules);
const mainSource = mainBootSources.text;

const OWN_URL = 'https://files.example.org/share-cell.glb';
const ENC_URL = 'https://files.example.org/share-cell.rve.glb';
const SHARE_ID = 'sh_scripts1';
const PASSWORD = 'K7QM-X2PD-9RTF-WHNC';

const MAIN_SIGNAL = 'ShareTest.Main';
const PLACED_SIGNAL = 'ShareTest.Placed';
const INNER_SIGNAL = 'ShareTest.Inner';

const webComponent = (signal: string, typeId: string) => ({
  Active: true, ApiVersion: 1, Language: 'js', TypeId: typeId,
  Code: `function setup(self) { self.signal('${signal}').set(true); return {}; }`,
});

let handle: TestViewerHandle | null = null;
let restoreResolver: (() => void) | null = null;
let restoreDecryptor: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  clearSharedGlb();
  resetModelProvenance();
});

afterEach(() => {
  handle?.dispose(); handle = null;
  restoreResolver?.(); restoreResolver = null;
  restoreDecryptor?.(); restoreDecryptor = null;
  vi.restoreAllMocks();
  clearSharedGlb();
  resetModelProvenance();
  localStorage.clear();
});

// ─── Fixtures ───────────────────────────────────────────────────────────

/** A share document: root with one scripted node `Monitor` (writes MAIN_SIGNAL). */
async function mainGlb(): Promise<ArrayBuffer> {
  const root = new Group(); root.name = 'ShareCell';
  const node = new Object3D(); node.name = 'Monitor';
  node.userData.realvirtual = { WebComponent: webComponent(MAIN_SIGNAL, 'ShareMain') };
  root.add(node);
  return objectToGlb(root);
}

function okFetch(bytes: ArrayBuffer): typeof fetch {
  return (async () => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); },
  }))) as unknown as typeof fetch;
}

/**
 * Registered BEFORE the web-component plugin: registers the test signals on the
 * load's own store, records the load-time trust context the live-binding gates
 * read, and (optionally) parks a scripted PLACED subtree under the root — the
 * marker the planner/instancer stamps on placed content.
 */
function makeProbe(opts: { placed?: boolean } = {}) {
  const seen: { loadTrusted: boolean[] } = { loadTrusted: [] };
  const plugin: RVViewerPlugin = {
    id: 'test-share-script-probe',
    onModelLoaded(result: LoadResult, viewer: RVViewer) {
      seen.loadTrusted.push(viewer.loadTrust.trusted);
      for (const name of [MAIN_SIGNAL, PLACED_SIGNAL, INNER_SIGNAL]) {
        if (result.signalStore.getPath(name) === undefined) {
          result.signalStore.register(name, name.replace('.', '/'), false, 'PLCInputBool');
        }
      }
      if (opts.placed) {
        const placement = new Object3D(); placement.name = 'Placement_1';
        placement.userData._layoutId = 'plc-test-1';
        const inner = new Object3D(); inner.name = 'PlacedMonitor';
        inner.userData.realvirtual = { WebComponent: webComponent(PLACED_SIGNAL, 'SharePlaced') };
        placement.add(inner);
        result.root.add(placement);
      }
    },
  };
  return { plugin, seen };
}

async function viewerWith(opts: {
  allowScripts?: boolean;
  placed?: boolean;
  createHost?: () => Promise<RVScriptHost>;
} = {}) {
  handle = await createTestViewer('webgl', { desRunner: false, plannerSignalLinking: true });
  const probe = makeProbe({ placed: opts.placed });
  handle.viewer.use(probe.plugin);
  const scripts = new WebComponentPlugin({
    allowScripts: opts.allowScripts ?? false,
    ...(opts.createHost ? { createHost: opts.createHost } : {}),
  });
  handle.viewer.use(scripts);
  const info = vi.spyOn(console, 'info');
  const logs = () => info.mock.calls.map(c => String(c[0])).filter(s => s.includes('[web-component]')).join('\n');
  return { viewer: handle.viewer, scripts, probe, logs };
}

type SharePath = 'opaque' | 'own-url' | 'encrypted';

/** Boot `plain` through the real share boot along one of the three paths. */
async function bootShare(viewer: RVViewer, path: SharePath, plain: ArrayBuffer) {
  if (path === 'opaque') {
    restoreResolver?.();
    restoreResolver = setShareIdResolver(async id => `https://signed.example.org/${id}?sig=abc`);
    return bootSharedGlb(viewer, `s:${SHARE_ID}`, { fetch: { fetchImpl: okFetch(plain) } });
  }
  if (path === 'own-url') {
    return bootSharedGlb(viewer, OWN_URL, { fetch: { fetchImpl: okFetch(plain) } });
  }
  const fragment = randomBytes(FRAGMENT_BYTES);
  const envelope = await encryptGlb(plain, PASSWORD, fragment, { iterations: 1000 });
  restoreDecryptor?.();
  restoreDecryptor = setSharedGlbDecryptor(async env => decryptGlb(env, PASSWORD, fragment));
  return bootSharedGlb(viewer, ENC_URL, { fetch: { fetchImpl: okFetch(envelope) } });
}

const names = (scripts: WebComponentPlugin) => scripts.instances.map(i => i.node.name).sort();

/** Pending-host gate: the QuickJS host resolves only when the test says so. */
function coldHost() {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  return { release, createHost: async () => { await gate; return RVScriptHost.create(); } };
}

// ─── Tests ──────────────────────────────────────────────────────────────

describe('plan-2327 F6: the main document of every share path runs its scripts', () => {
  for (const path of ['opaque', 'own-url', 'encrypted'] as const) {
    it(`${path}: main script runs, placed scripts stay gated, only decrypted shares have live trust (Thomas 2026-12-14)`, async () => {
      const { viewer, scripts, probe, logs } = await viewerWith({ placed: true });
      const outcome = await bootShare(viewer, path, await mainGlb());
      expect(outcome, JSON.stringify(outcome)).toEqual({ ok: true });
      await scripts.whenWired();

      expect(scripts.scriptsAllowed).toBe(false);          // the session-wide gate is untouched
      expect(names(scripts)).toEqual(['Monitor']);           // main runs, PlacedMonitor does not
      expect(viewer.signalStore?.get(MAIN_SIGNAL)).toBe(true);
      expect(viewer.signalStore?.get(PLACED_SIGNAL)).toBe(false);
      expect(logs()).toContain('execution enabled: shared link (main document only)');

      // A placement announced after the load keeps the gate as well.
      const placed = new Object3D(); placed.name = 'LatePlacement';
      placed.userData._layoutId = 'plc-late';
      const lateNode = new Object3D(); lateNode.name = 'LateMonitor';
      lateNode.userData.realvirtual = { WebComponent: webComponent(PLACED_SIGNAL, 'ShareLate') };
      placed.add(lateNode);
      viewer.currentModelRoot!.add(placed);
      viewer.emit('layout-content-added' as never, { root: placed } as never);
      await scripts.whenWired();
      expect(names(scripts)).toEqual(['Monitor']);
      expect(viewer.signalStore?.get(PLACED_SIGNAL)).toBe(false);

      // Session live trust is independent of the main script permission.
      const live = path === 'encrypted';
      expect(probe.seen.loadTrusted).toEqual([live]);
      expect(viewer.modelProvenance.trusted).toBe(live);
      expect(viewer.modelProvenance.source).toBe(
        path === 'opaque' ? 'share' : path === 'own-url' ? 'own-url' : 'share-encrypted');
      expect(viewer.signalBindingManager !== null).toBe(live);
      expect(viewer.untrustedScriptsRunning).toBe(!live);
      if (live) expect(await viewer.requestLiveAttach('connectStream')).toBe(true);
    }, 90_000);
  }

  it('Thomas 2026-12-14: a decrypted main script starts on an active interface without another live consent prompt', async () => {
    const { viewer, scripts } = await viewerWith();
    viewer.setLiveAttachState('interfaceActive', true);
    expect(await bootShare(viewer, 'encrypted', await mainGlb())).toEqual({ ok: true });
    await scripts.whenWired();
    expect(viewer.liveAttachState.interfaceActive).toBe(true);
    expect(viewer.signalStore?.get(MAIN_SIGNAL)).toBe(true);
    expect(viewer.untrustedScriptsRunning).toBe(false);
  }, 90_000);

  it('an exported GLB with an EMBEDDED AssetReference: only the main script runs', async () => {
    // Build what a flat export of a document with an inlined foreign asset looks
    // like: the reference node carries the runtime layout marker in the session,
    // which the export strips — only `AssetReference { embedded: true }` remains.
    const root = new Group(); root.name = 'FlatCell';
    const monitor = new Object3D(); monitor.name = 'Monitor';
    monitor.userData.realvirtual = { WebComponent: webComponent(MAIN_SIGNAL, 'ShareMain') };
    root.add(monitor);
    const ref = new Object3D(); ref.name = 'ForeignRef';
    setAssetReference(ref, { assetId: 'foreign-asset', path: 'library/foreign.glb', embedded: true });
    ref.userData._layoutId = 'plc-embedded';
    const inner = new Object3D(); inner.name = 'ForeignMonitor';
    inner.userData.realvirtual = { WebComponent: webComponent(INNER_SIGNAL, 'ShareForeign') };
    ref.add(inner);
    root.add(ref);
    const glb = await exportAssetGlb(root, 'FlatCell');

    const json = parseGlbChunks(glb).json as { nodes?: Array<{ name?: string; extras?: Record<string, unknown> }> };
    const refNode = (json.nodes ?? []).find(n => n.name === 'ForeignRef');
    expect(refNode, 'the embedded reference is part of the export').toBeTruthy();
    expect(refNode!.extras?._layoutId).toBeUndefined();    // the layout marker is gone …
    expect((refNode!.extras?.realvirtual as { AssetReference?: { embedded?: boolean } })
      ?.AssetReference?.embedded).toBe(true);                // … only the reference identifies it
    expect((json.nodes ?? []).some(n => n.name === 'ForeignMonitor')).toBe(true);

    const { viewer, scripts } = await viewerWith();
    expect(await bootShare(viewer, 'own-url', glb)).toEqual({ ok: true });
    await scripts.whenWired();
    expect(names(scripts)).toEqual(['Monitor']);
    expect(viewer.signalStore?.get(MAIN_SIGNAL)).toBe(true);
    expect(viewer.signalStore?.get(INNER_SIGNAL)).toBe(false);
  }, 90_000);
});

describe('plan-2327 F6 / post-impl review B1: provenance survives the kinematic re-parent', () => {
  /**
   * A Unity-like GLB (plain extras, authored paths): `Monitor` is the main
   * document's script; `ForeignRef` is an EMBEDDED `AssetReference` whose
   * `ForeignMonitor` carries its own script AND `Kinematic { KinematicParentEnable,
   * Parent: 'Mount' }` — the `Kinematic` pre-bake hook moves it under the main
   * document's `Mount`. The `Slide` mesh makes the document draw, so the load
   * runs the recipe (a drawing-less document never bakes and never re-parents).
   */
  async function reparentedForeignGlb(): Promise<ArrayBuffer> {
    const src = new Scene();
    const monitor = new Object3D(); monitor.name = 'Monitor';
    monitor.userData.realvirtual = { WebComponent: webComponent(MAIN_SIGNAL, 'ShareMain') };
    const mount = new Object3D(); mount.name = 'Mount';
    mount.position.set(1, 0, 0);
    const ref = new Object3D(); ref.name = 'ForeignRef';
    setAssetReference(ref, { assetId: 'foreign-asset', path: 'library/foreign.glb', embedded: true });
    const foreign = new Object3D(); foreign.name = 'ForeignMonitor';
    foreign.userData.realvirtual = {
      WebComponent: webComponent(INNER_SIGNAL, 'ShareForeign'),
      Kinematic: { KinematicParentEnable: true, Parent: 'Mount' },
    };
    const slide = new Mesh(new BoxGeometry(), new MeshBasicMaterial()); slide.name = 'Slide';
    foreign.add(slide);
    ref.add(foreign);
    src.add(monitor, mount, ref);
    return objectToGlb(src);
  }

  it('a script node KinematicParentEnable moves out of an embedded AssetReference stays gated', async () => {
    const { viewer, scripts } = await viewerWith();
    expect(await bootShare(viewer, 'own-url', await reparentedForeignGlb())).toEqual({ ok: true });
    await scripts.whenWired();

    // The scenario really happened: the foreign script node was baked under the
    // main document's `Mount`, no `AssetReference` ancestor is left on its chain.
    const root = viewer.currentModelRoot!;
    const foreign = root.getObjectByName('ForeignMonitor');
    expect(foreign, 'the foreign script node survives the bake').toBeTruthy();
    expect(foreign!.parent?.name).toBe('Mount');
    const chain: string[] = [];
    for (let cur = foreign!.parent; cur && cur !== root; cur = cur.parent) chain.push(cur.name);
    expect(chain).not.toContain('ForeignRef');

    // The authored provenance travelled through prepare → bake onto the node.
    expect(foreign!.userData[RV_IN_ASSET_REFERENCE_KEY]).toBe(true);
    expect(root.getObjectByName('Monitor')!.userData[RV_IN_ASSET_REFERENCE_KEY]).toBeUndefined();
    expect(root.getObjectByName('Mount')!.userData[RV_IN_ASSET_REFERENCE_KEY]).toBeUndefined();

    // Only the main document's script got an instance.
    expect(names(scripts)).toEqual(['Monitor']);
    expect(viewer.signalStore?.get(MAIN_SIGNAL)).toBe(true);
    expect(viewer.signalStore?.get(INNER_SIGNAL)).toBe(false);
  }, 90_000);

  it('the provenance stamp is runtime-only: an export of a stamped tree does not carry it', async () => {
    const root = new Group(); root.name = 'StampedCell';
    const main = new Object3D(); main.name = 'Main';
    const ref = new Object3D(); ref.name = 'ForeignRef';
    setAssetReference(ref, { assetId: 'foreign-asset', path: 'library/foreign.glb', embedded: true });
    const inner = new Object3D(); inner.name = 'Inner';
    ref.add(inner);
    root.add(main, ref);

    expect(stampAssetReferenceProvenance(root)).toBe(2);       // ForeignRef + Inner, never the root
    expect(stampAssetReferenceProvenance(root)).toBe(0);       // idempotent
    expect(root.userData[RV_IN_ASSET_REFERENCE_KEY]).toBeUndefined();
    expect(main.userData[RV_IN_ASSET_REFERENCE_KEY]).toBeUndefined();
    expect(inner.userData[RV_IN_ASSET_REFERENCE_KEY]).toBe(true);

    const glb = await exportAssetGlb(root, 'StampedCell');
    const json = parseGlbChunks(glb).json as { nodes?: Array<{ name?: string; extras?: Record<string, unknown> }> };
    expect((json.nodes ?? []).some(n => n.name === 'Inner')).toBe(true);
    for (const n of json.nodes ?? []) {
      expect(n.extras?.[RV_IN_ASSET_REFERENCE_KEY], `node ${n.name}`).toBeUndefined();
    }
  }, 90_000);
});

describe('plan-2327 F6: lifecycle — nothing survives a clear, a deactivation, a new load or a failure', () => {
  it('clear while QuickJS is still loading (cold host) leaves no instances', async () => {
    const host = coldHost();
    const { viewer, scripts } = await viewerWith({ createHost: host.createHost });
    expect(await bootShare(viewer, 'own-url', await mainGlb())).toEqual({ ok: true });
    expect(scripts.wiringPending).toBe(true);
    viewer.clearModel();
    host.release();
    await scripts.whenWired();
    expect(scripts.instances).toHaveLength(0);
  }, 90_000);

  it('deactivating the plugin while QuickJS is still loading leaves no instances', async () => {
    const host = coldHost();
    const { viewer, scripts } = await viewerWith({ createHost: host.createHost });
    expect(await bootShare(viewer, 'opaque', await mainGlb())).toEqual({ ok: true });
    expect(scripts.wiringPending).toBe(true);
    viewer.setPluginUserEnabled(scripts.id, false);
    host.release();
    await scripts.whenWired();
    expect(scripts.instances).toHaveLength(0);
    expect(viewer.signalStore?.get(MAIN_SIGNAL)).not.toBe(true);
  }, 90_000);

  it('?glb=…&scripts keeps the session-wide gate closed; placed content stays gated', async () => {
    // The exact expression main.ts builds the plugin with.
    expect(mainSource).toContain("new WebComponentPlugin({ allowScripts: params.has('scripts') && !params.get('glb') })");
    const params = new URLSearchParams(`glb=s:${SHARE_ID}&scripts`);
    const { viewer, scripts } = await viewerWith({
      placed: true,
      allowScripts: params.has('scripts') && !params.get('glb'),
    });
    expect(scripts.scriptsAllowed).toBe(false);
    expect(await bootShare(viewer, 'opaque', await mainGlb())).toEqual({ ok: true });
    await scripts.whenWired();
    expect(scripts.scriptsAllowed).toBe(false);
    expect(names(scripts)).toEqual(['Monitor']);
    expect(viewer.signalStore?.get(PLACED_SIGNAL)).toBe(false);
  }, 90_000);

  it('a later load without the option carries no trust', async () => {
    const { viewer, scripts, logs } = await viewerWith();
    expect(await bootShare(viewer, 'own-url', await mainGlb())).toEqual({ ok: true });
    await scripts.whenWired();
    expect(names(scripts)).toEqual(['Monitor']);

    // Same bytes, same untrusted context — but not through the share boot.
    await viewer.loadModel(OWN_URL, { data: await mainGlb(), selfContained: true, trust: { trusted: false } });
    await scripts.whenWired();
    expect(scripts.instances).toHaveLength(0);
    expect(logs()).toContain('execution disabled (trust gate, plan-210 §10; foreign or unknown origin)');

    // An ordinary local load.
    await viewer.loadModel('dropped.glb', { data: await mainGlb() });
    await scripts.whenWired();
    expect(scripts.instances).toHaveLength(0);
  }, 90_000);

  it('a failed share load leaves no trust behind', async () => {
    const { viewer, scripts } = await viewerWith();
    expect(await bootShare(viewer, 'own-url', await mainGlb())).toEqual({ ok: true });
    await scripts.whenWired();
    expect(scripts.instances).toHaveLength(1);

    // A share-main load whose bytes do not parse: the previous document is gone,
    // its instances with it, and nothing was wired for the failed one.
    await expect(viewer.loadModel('broken.glb', { data: new ArrayBuffer(16), scriptTrust: 'share-main' }))
      .rejects.toBeTruthy();
    await scripts.whenWired();
    expect(scripts.instances).toHaveLength(0);

    // A share boot that fails before loading (404) …
    const failed = await bootSharedGlb(viewer, OWN_URL, {
      fetch: { fetchImpl: (async () => new Response('', { status: 404 })) as unknown as typeof fetch },
    });
    expect(failed.ok).toBe(false);
    // … and the next ordinary load is gated.
    await viewer.loadModel('dropped.glb', { data: await mainGlb() });
    await scripts.whenWired();
    expect(scripts.instances).toHaveLength(0);
  }, 90_000);
});
