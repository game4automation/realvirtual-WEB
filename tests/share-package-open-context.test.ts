// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 post-impl review (B07, B13; A2, A3, A5, A6, A7) — the package context of
 * ONE open over the REAL key + password share boot (`bootSharedGlb` with an RVE1
 * envelope, opened by the real decryption: PBKDF2 over the password typed into the
 * gate and the `#k=` fragment — no prepared plaintext), a real viewer and a real
 * package built by the author:
 *
 *  - provenance `share-encrypted`, the armed source, `share-main` (what the Private PLC
 *    persistence reads as its share session) and the export lock hold after
 *    `reloadModel` and after the live-consent replay, in the SAME open;
 *  - the package code consent covers the placed package documents (the base trust
 *    module is loaded first, the package policy composes on it — a fresh file, no
 *    earlier model load); an edit revokes it, a reload does not restore it, while the
 *    open stays transient and export-locked;
 *  - save as / copy / export / re-share are refused through the real entry points
 *    (commands with UI and MCP origin, library and project copies, USD export) with the
 *    one refusal sentence — also while the placements are still loading (A3) and when
 *    the boot fails after the load;
 *  - nothing outside the package is ever read.
 *
 * Code EXECUTION by the WebComponent plugin is covered at its policy here (the consent
 * the plugin asks); the real execution decision after a foreign hot reload is
 * `share-package-code-revoke.test.ts` (A4), the Private PLC persistence of the share
 * session `share-package-plc-persistence.test.ts` (Private).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { Object3D } from 'three';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { SharedGlbInfoCardHost } from '../src/core/share/share-plugin';
import { deactivateContext, RECEIVER_CONTEXT } from '../src/core/hmi/ui-context-store';
import { ensureSessionOverlayCommandsRegistered } from '../src/core/hmi/session-overlay-commands';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { buildSharePackage } from '../src/core/share/rv-share-package-author';
import { sharePackageConsentLive } from '../src/core/share/rv-share-package-receive';
import { clearSharedGlb, requireSharedModelExportAllowed, SHARED_MODEL_EXPORT_REFUSAL } from '../src/core/share/rv-share-store';
import { clearReceiverRestrictions, isReceiverExportLocked } from '../src/core/share/rv-receiver-restrictions';
import { contentCodeTrust } from '../src/core/engine/rv-script-trust';
import { bumpModelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureShareCommandsRegistered } from '../src/core/share/share-commands';
import { EXPORT_BAKED_COMMAND, ensureExportBakedCommandRegistered } from '../src/core/export/rv-baked-glb-export-command';
import { copyLibraryDocumentIntoProject } from '../src/core/library/library-copy-into-project';
import { exportProject } from '../src/core/project/rv-project-transport';
import { McpExportTools } from '../src/plugins/mcp-bridge/rv-mcp-export-tools';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';
import { waitForPlacements as settle } from './helpers/wait-for-placements';
import { access, buildShareWorld, registerShareWorld, type ShareWorld } from './helpers/share-bundle-fixture';
import { bootRealEncryptedShare } from './helpers/share-real-decrypt';

const SHARE_URL = 'https://files.example.org/station.rve.glb';
const LAMP = 'export default class Lamp { onStart() {} }';
let cleanups: Array<() => void> = [];
let booted: Booted | null = null;

afterEach(() => {
  cleanup();
  booted?.h.dispose(); booted = null;
  for (const c of cleanups.splice(0)) c();
  vi.unstubAllGlobals();
  access.fetch.length = 0; access.library.length = 0;
  clearSharedGlb(); clearReceiverRestrictions(); resetProblemsForTests();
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

/** Key + password: an RVE1 envelope of the package, opened by the REAL decryption (password gate + `#k=`). */
async function encryptedBoot(pkg: ArrayBuffer, w: ShareWorld, before?: (b: Booted) => void): Promise<{ ok: boolean; error?: string }> {
  cleanups.push(...registerShareWorld(w, true));
  booted = await bootRealLoaderViewer();
  before?.(booted);
  const boot = await bootRealEncryptedShare(booted.h.viewer as unknown as ShareBootViewer, SHARE_URL, pkg);
  // Exactly one envelope went through the real decryptor and produced the package's bytes.
  expect(boot.decrypted).toHaveLength(1);
  expect(boot.decrypted[0].plainBytes).toBe(pkg.byteLength);
  expect(boot.decrypted[0].envelopeBytes).toBeGreaterThan(pkg.byteLength);
  return boot.result;
}

/** The materialised robot placements (instance roots of `doc_robot`). */
function robotRoots(v: RVViewer): Object3D[] {
  const p = v.placements;
  return p.placementEntries()
    .filter(e => p.isPlacementRegistered(e.node) && /^R[1-5]$/.test(e.node.name) && p.instanceOf(e.node) !== null)
    .map(e => e.node);
}

const consent = (root: Object3D): boolean => contentCodeTrust.allows?.(root, () => true, []) === true;

/** Every export entry point refuses with the one sentence and writes nothing. */
async function expectExportRefused(v: RVViewer): Promise<void> {
  expect(isReceiverExportLocked()).toBe(true);
  expect(() => requireSharedModelExportAllowed()).toThrow(SHARED_MODEL_EXPORT_REFUSAL);
  const registry = new CommandRegistry();
  ensureShareCommandsRegistered(registry);
  ensureExportBakedCommandRegistered(registry);
  for (const origin of ['ui', 'mcp'] as const) {
    // Re-share.
    expect(await registry.execute('share.open', {}, { origin, viewer: v })).toMatchObject({ ok: false, reason: SHARED_MODEL_EXPORT_REFUSAL });
    // Export (save as file).
    const exported = await registry.execute(EXPORT_BAKED_COMMAND, { name: 'copy' }, { origin, viewer: v });
    expect(exported).toMatchObject({ ok: false, reason: SHARED_MODEL_EXPORT_REFUSAL });
  }
  // Copy a library part / the project out.
  expect(await copyLibraryDocumentIntoProject('libA', 'lib_tool')).toEqual({ kind: 'error', message: SHARED_MODEL_EXPORT_REFUSAL });
  expect(await exportProject({} as FileSystemDirectoryHandle, 'Station')).toEqual({ kind: 'error', message: SHARED_MODEL_EXPORT_REFUSAL });
  // The MCP USD export.
  expect(JSON.parse(await new McpExportTools(() => undefined).webExportUsd(undefined, 'x', 30, 5))).toEqual({ error: SHARED_MODEL_EXPORT_REFUSAL });
}

describe('plan-2810 — package context of one open (real share boot)', () => {
  it('reload and live replay keep provenance, source, share-main, locks and consent in the same open; an edit revokes the consent for good', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.modeLock']);
    const w = await buildShareWorld({ script: LAMP });
    const pkg = await authorPackage(w);
    expect(await encryptedBoot(pkg, w)).toEqual({ ok: true });
    await settle(booted!);
    const v = booted!.h.viewer;
    const openId = v.documentOpenId;
    const source = v.placements.referenceSource;
    expect(source).not.toBeNull();

    const check = async (stage: string, consentExpected: boolean): Promise<void> => {
      expect(v.documentOpenId, stage).toBe(openId);
      expect(v.placements.referenceSource, stage).toBe(source);
      expect(v.modelProvenance.source, stage).toBe('share-encrypted');
      expect(v.modelProvenance.trusted, stage).toBe(true);
      // The Private PLC persistence treats exactly this as the share session (isPlcShareSession).
      expect(v.lastLoadResult?.scriptTrust, stage).toBe('share-main');
      const robots = robotRoots(v);
      expect(robots.length, stage).toBe(5);
      expect(robots.every(consent), stage).toBe(consentExpected);
      expect(sharePackageConsentLive(), stage).toBe(consentExpected);
      await expectExportRefused(v);
      expect(access.fetch, stage).toEqual([]);
      expect(access.library, stage).toEqual([]);
    };

    // A7: a fresh file — the package policy runs although nothing loaded the trust module before the boot.
    await check('boot', true);
    // A5: an unchanged reload of the open keeps everything.
    await v.reloadModel();
    await settle(booted!);
    await check('reload', true);
    // A2: the live-consent replay stays in the open.
    await v.allowCurrentModelLiveConnections();
    await settle(booted!);
    await check('live replay', true);
    // An edit ends the code consent; a reload does not bring it back; the open stays transient and locked.
    bumpModelEditEpoch('component-field');
    expect(robotRoots(v).some(consent)).toBe(false);
    await v.reloadModel();
    await settle(booted!);
    await check('edit + reload', false);
  }, 400_000);

  it('keeps the package lock after dismissing the info card and switching workspaces (B13)', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice', 'share.modeLock']);
    const w = await buildShareWorld();
    const pkg = await authorPackage(w);
    cleanups.push(...registerShareWorld(w, true));
    booted = await bootRealLoaderViewer();
    const v = booted.h.viewer;
    v.modes.register({ id: 'commissioning', label: 'Commissioning' });
    v.modes.register({ id: 'viewer', label: 'Viewer' });
    // A demo would force viewer mode and independently block export through the card snapshot.
    const url = 'https://files.example.org/station.glb';
    const result = await bootSharedGlb(v as unknown as ShareBootViewer, 's:station', {
      target: Promise.resolve({ url, tier: 'commercial' }),
      fetch: { fetchImpl: async () => new Response(pkg.slice(0), { headers: { 'content-type': 'model/gltf-binary' } }) },
    });
    expect(result).toEqual({ ok: true });
    await settle(booted);
    const open = v.documentOpenId;
    const registry = new CommandRegistry();
    ensureSessionOverlayCommandsRegistered(registry);
    const switchTo = async (mode: string) => {
      const answer = await registry.execute('workspace.setMode', { mode }, { origin: 'ui', viewer: v });
      expect(answer).toMatchObject({ ok: true, value: { mode } });
      expect(v.modes.activeMode).toBe(mode);
    };
    const { SceneStore } = await import('../src/core/hmi/scene/scene-store');
    const { McpSceneTools } = await import('../src/plugins/mcp-bridge/rv-mcp-scene-tools');
    const previous = getSceneStore();
    const store = new SceneStore(v);
    setSceneStore(store);
    cleanups.push(() => {
      // The singleton accepts only a store in production. Restore its initial null in the harness.
      setSceneStore(previous!);
      store.dispose();
    });
    const mcp = new McpSceneTools(() => v);
    const check = async () => {
      expect(v.documentOpenId).toBe(open);
      await expectExportRefused(v);
      await expect(store.save()).rejects.toThrow(SHARED_MODEL_EXPORT_REFUSAL);
      await expect(store.saveAs('copy')).rejects.toThrow(SHARED_MODEL_EXPORT_REFUSAL);
      expect(JSON.parse(await mcp.webDocumentSave(''))).toMatchObject({
        saved: false, error: SHARED_MODEL_EXPORT_REFUSAL, saveVerb: 'blocked', saveReason: SHARED_MODEL_EXPORT_REFUSAL,
      });
      expect(access.fetch).toEqual([]);
      expect(access.library).toEqual([]);
    };

    await switchTo('commissioning');
    await check();
    // The receiver chrome hides details. Mount the workspace host on the actual boot snapshot.
    deactivateContext(RECEIVER_CONTEXT);
    render(createElement(SharedGlbInfoCardHost, {}));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByRole('button', { name: 'Show shared model details' }).getAttribute('aria-expanded')).toBe('false');
    await check();
    await switchTo('viewer');
    await check();
    await switchTo('commissioning');
    await check();
  }, 300_000);

  it('the export lock holds while the placements still load, and after a boot that fails behind the load (A3)', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements']); // modeLock closed: the package lock alone
    const w = await buildShareWorld();
    const pkg = await authorPackage(w);
    let lockedDuringLoad: boolean | null = null;
    let lockedWhilePending: boolean | null = null;
    let refusedWhilePending: unknown = null;
    const result = await encryptedBoot(pkg, w, b => {
      const v = b.h.viewer;
      const realReady = v.whenSceneReady.bind(v);
      const realLoad = v.loadModel.bind(v);
      let loaded = false;
      v.loadModel = (async (...args: Parameters<typeof v.loadModel>) => {
        const r = await realLoad(...args);
        loaded = true;
        return r;
      }) as typeof v.loadModel;
      v.whenSceneReady = async () => {
        // Asked by the load itself (logic attach), before the model's own settings settled.
        if (!loaded) { lockedDuringLoad ??= isReceiverExportLocked(); return realReady(); }
        // The boot's own wait for the scene after the load: observe the lock BEFORE it, then fail the boot.
        if (lockedWhilePending === null) {
          lockedWhilePending = isReceiverExportLocked();
          try { requireSharedModelExportAllowed(); } catch (e) { refusedWhilePending = e; }
          throw new Error('scene failed');
        }
        return realReady();
      };
    });
    expect(lockedDuringLoad).toBe(true);
    expect(lockedWhilePending).toBe(true);
    expect((refusedWhilePending as Error | null)?.message).toBe(SHARED_MODEL_EXPORT_REFUSAL);
    expect(result.ok).toBe(false);
    // The failed boot left the open's lock in place (fail closed) and the package session ended (A6).
    expect(isReceiverExportLocked()).toBe(true);
    expect(sharePackageConsentLive()).toBe(false);
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);
  }, 300_000);

});
