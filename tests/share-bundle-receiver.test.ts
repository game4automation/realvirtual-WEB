// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 P1 — author builds a share package from the OPEN document with the
 * loader's own resolver, the receiver opens it through the real `?glb=` share boot
 * while fetch, every library source and the project source THROW:
 *
 *  - parity of materialised placements (incl. the socket tools) author vs receiver;
 *  - the plan-2813 case: an UNQUALIFIED socket value naming a tool of the socket
 *    owner's library resolves identically for author and receiver, the receiver
 *    only from the package (the collector and the loader share `placedContentScope`);
 *  - two byte-equal documents of two libraries: one file, two documents;
 *  - the receiver lock (export) holds for the open and survives `reloadModel`;
 *  - with the gate `share.placements` closed the visitor gets a clear sentence.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { Object3D } from 'three';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { buildSharePackage } from '../src/core/share/rv-share-package-author';
import { openShareBundle } from '../src/core/share/rv-share-bundle';
import { clearSharedGlb, getSharedGlbSnapshot, requireSharedModelExportAllowed, SHARED_MODEL_EXPORT_REFUSAL } from '../src/core/share/rv-share-store';
import { isReceiverExportLocked, clearReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
import { SHARE_PACKAGE_NOT_AVAILABLE } from '../src/core/share/rv-share-package-receive';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';
import { waitForPlacements as settle } from './helpers/wait-for-placements';
import { access, buildShareWorld, registerShareWorld, LIB_TOOL, type ShareWorld } from './helpers/share-bundle-fixture';

const SHARE_URL = 'https://files.example.org/station.glb';
let cleanups: Array<() => void> = [];
let booted: Booted | null = null;

afterEach(() => {
  booted?.h.dispose(); booted = null;
  for (const c of cleanups.splice(0)) c();
  vi.unstubAllGlobals();
  access.fetch.length = 0; access.library.length = 0;
  clearSharedGlb(); clearReceiverRestrictions(); resetProblemsForTests();
});

/** Materialised placements by name, each with the names of its materialised direct children placements. */
function placed(b: Booted): string[] {
  const p = b.h.viewer.placements;
  return p.placementEntries().filter(e => p.isPlacementRegistered(e.node)).map(e => `${e.id}=${e.node.name}`).sort();
}

/** The author opens the station from its project and shares it: the package of the open document. */
async function authorPackage(w: ShareWorld): Promise<{ bytes: ArrayBuffer; placed: string[] }> {
  cleanups.push(...registerShareWorld(w, false));
  const b = booted = await bootRealLoaderViewer();
  await b.h.viewer.loadModel('station.glb', { data: w.station.slice(0), selfContained: true });
  await settle(b);
  const authorPlaced = placed(b);
  const built = await buildSharePackage(b.h.viewer, w.station.slice(0), 'Station');
  b.h.dispose(); booted = null;
  for (const c of cleanups.splice(0)) c();
  return { bytes: built.bytes, placed: authorPlaced };
}

async function receiverBoot(bytes: ArrayBuffer, w: ShareWorld): Promise<{ ok: boolean; error?: string }> {
  cleanups.push(...registerShareWorld(w, true));
  booted = await bootRealLoaderViewer();
  const fetchImpl = (async () => new Response(bytes.slice(0), { status: 200, headers: { 'content-type': 'model/gltf-binary' } })) as typeof fetch;
  const result = await bootSharedGlb(booted.h.viewer as unknown as ShareBootViewer, SHARE_URL, { fetch: { fetchImpl } });
  await settle(booted);
  return result;
}

describe('plan-2810 P1 — share package: author to receiver', () => {
  it('the receiver loads only from the package and matches the author, socket tools included', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice', 'share.modeLock']);
    const w = await buildShareWorld();
    const author = await authorPackage(w);
    // The author really placed the library tool through the socket owner's library (today's rule).
    expect(author.placed.some(p => p.startsWith('nid-r7/') && p.endsWith('=Flange'))).toBe(true);

    const opened = await openShareBundle(author.bytes);
    // Two byte-equal documents of two libraries: one file, two logical documents.
    const shared = opened.manifest.documents.filter(d => d.assetId === 'doc_shared');
    expect(shared.map(d => d.scope?.sourceId).sort()).toEqual(['libA', 'libB']);
    expect(new Set(shared.map(d => d.file)).size).toBe(1);
    // Six robot placements, one robot document.
    expect(opened.manifest.documents.filter(d => d.assetId === 'doc_robot').length).toBe(1);
    // The plan-2813 case: the unqualified socket value is an edge FROM the library robot (the socket owner).
    const libRobot = opened.manifest.documents.find(d => d.assetId === 'lib_robot')!;
    const edge = opened.manifest.resolve.find(e => e.ref.kind === 'doc' && e.ref.assetId === LIB_TOOL)!;
    expect(edge.from).toBe(libRobot.id);
    expect(opened.manifest.documents.find(d => d.id === edge.to)?.license?.id).toBe('realvirtual-library-1.0');

    const result = await receiverBoot(author.bytes, w);
    expect(result).toEqual({ ok: true });
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);
    expect(placed(booted!)).toEqual(author.placed);
    const v = booted!.h.viewer;
    expect(v.placements.modelCache.knownEntries().every(e => e.key.startsWith('resolved:share-package:'))).toBe(true);
    // F11: the info card lists the placed documents with origin and licence from the manifest.
    const origins = getSharedGlbSnapshot().info!.embeddedOrigins.map(o => o.url);
    expect(origins).toContain('lib_tool — library · realvirtual-library-1.0');
    expect(origins.some(o => o?.endsWith(' — project asset'))).toBe(true);

    // Receiver lock: save, copy, export and re-share are locked for this open, also after a reload.
    expect(isReceiverExportLocked()).toBe(true);
    // The one refusal UI and MCP share for save / save as / export / re-share / copy (plan-2563).
    expect(() => requireSharedModelExportAllowed()).toThrow(SHARED_MODEL_EXPORT_REFUSAL);
    // share-main survives the reload of the package's open (SOL-3 #3, PLC share-session detection).
    expect(v.lastLoadResult?.scriptTrust).toBe('share-main');
    await v.reloadModel();
    await settle(booted!);
    expect(isReceiverExportLocked()).toBe(true);
    expect(v.lastLoadResult?.scriptTrust).toBe('share-main');
    expect(access.fetch).toEqual([]);
    expect(placed(booted!)).toEqual(author.placed);
  }, 300_000);

  it('a closed gate refuses a package with a clear sentence and loads nothing', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice']);
    const w = await buildShareWorld();
    const author = await authorPackage(w);
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const result = await receiverBoot(author.bytes, w);
    expect(result.ok).toBe(false);
    expect(result.error).toContain(SHARE_PACKAGE_NOT_AVAILABLE);
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);
  }, 240_000);

  it('a tampered package is refused before anything loads', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice']);
    const w = await buildShareWorld();
    const author = await authorPackage(w);
    const bad = new Uint8Array(author.bytes.slice(0));
    bad[bad.byteLength - 5] ^= 0xff; // inside the last file: its hash no longer recomputes
    const result = await receiverBoot(bad.buffer, w);
    expect(result.ok).toBe(false);
    // Filed by the package producer itself, one stable id per refusal reason (post-impl A17).
    expect(getProblems().find(p => p.code === 'share-package')?.id).toBe('share-package:receive:hash');
    expect((booted!.h.viewer.currentModelRoot as Object3D | null)?.name ?? null).not.toBe('Station');
  }, 240_000);

  it('a missing library licence stops the author with a Problems entry naming the part', async () => {
    const w = await buildShareWorld();
    cleanups.push(...registerShareWorld(w, false, { license: false }));
    const b = booted = await bootRealLoaderViewer();
    await b.h.viewer.loadModel('station.glb', { data: w.station.slice(0), selfContained: true });
    await settle(b);
    await expect(buildSharePackage(b.h.viewer, w.station.slice(0), 'Station')).rejects.toThrow(/licence/);
    const problem = getProblems().find(p => p.code === 'share-package');
    expect(problem?.id).toMatch(/^share-package:license:/);
  }, 240_000);
});
