// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Scene } from 'three';
import { buildLibraryTabs, dedupedEntries, hostedDocumentIds, projectDedupKeys } from '../src/plugins/layout-planner/LayoutLibraryPanel';
import { ensurePlannerCommandsRegistered, resolvePlaceEntry } from '../src/plugins/layout-planner/planner-commands';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createEntryResolver, indexProjectEntries, LibraryAssetReadError, loadNewPlacementEntry } from '../src/core/library/project-library-entries';
import { LIBRARY_PROJECTS_PROVIDER_ID, OPEN_PROJECT_PROVIDER_ID, resolveDocumentRef } from '../src/core/library/library-origin';
import { installGlobalLibraryProvider, uninstallGlobalLibraryProvider, type LibraryStoreLike } from '../src/core/library/global-library-provider';
import { registerLibrarySourceProvider, resetLibrarySourceRegistryForTests, listLibrarySources, type LibrarySource, type RegisteredLibrarySource } from '../src/core/library/library-source-registry';
import type { LibraryCatalogEntry } from '../src/core/library/library-types';
import type { LayoutPlannerPlugin } from '../src/plugins/layout-planner/index';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { placementExtras } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { setupPlanner, internals } from './_layout-planner-async-harness';
import { documentBytes } from './helpers/nested-placement-fixture';
import { group, uberMesh } from './fixtures/bake-fixture';

const ID = 'robots-test-arm';
const emptyPlanner = { store: { getSnapshot: () => ({ catalogs: new Map() }) } } as unknown as LayoutPlannerPlugin;
const planners: ReturnType<typeof setupPlanner>[] = [];
afterEach(() => {
  for (const h of planners.splice(0)) h.plugin.dispose();
  uninstallGlobalLibraryProvider();
  resetLibrarySourceRegistryForTests();
  vi.restoreAllMocks();
});

function source(id: string, location: LibrarySource['location'], loaded = true): LibrarySource {
  const entry: LibraryCatalogEntry = { id: ID, documentId: ID, name: id, category: 'robot', glbUrl: '',
    libraryOrigin: { providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: id } };
  return { id, label: id, location, kind: location === 'bundled' ? 'bundled' : 'url', writable: false, loaded,
    listEntries: () => loaded ? [entry] : [], getEntry: (key) => loaded && key === ID ? entry : null,
    resolveAsset: vi.fn(async () => ({ url: `blob:${id}` })) };
}

function register(sources: LibrarySource[]): RegisteredLibrarySource[] {
  registerLibrarySourceProvider({ id: LIBRARY_PROJECTS_PROVIDER_ID, listSources: () => sources, subscribe: () => () => {} });
  return listLibrarySources();
}

async function livePlanner() {
  localStorage.clear();
  const h = setupPlanner();
  planners.push(h);
  const uber = new RVUberMaterial(false);
  const decoded: string[] = [];
  const loader = { loadAsync: async (url: string) => {
    decoded.push(url);
    const root = group(url);
    root.add(uberMesh(uber, 'Body', [0, 0.5, 0]));
    return { scene: root };
  } } as unknown as GLTFLoader;
  h.plugin.placements.setModelCache(new ModelCache(loader, { uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }) }));
  const registry = new BakeRegistry();
  const result = await loadGLB('layout.glb', new Scene(), {
    data: await documentBytes([]), referenceResolver: (async () => null) as never,
    deferPlacements: true, bakeRegistry: registry, bakePickPort: createPickBuildPort({ createWorker: () => null }), loadKinematicsSidecar: false,
  });
  h.viewer.scene.add(result.root);
  Object.assign(h.viewer as unknown as Record<string, unknown>, { currentModel: result.root, registry: result.registry,
    signalStore: result.signalStore, transportManager: result.transportManager, bakeRegistry: registry });
  h.plugin.onModelLoaded(result, h.viewer as never);
  await h.plugin.whenPlacementsMaterialized();
  h.viewer.getPlugin.mockImplementation((id?: string) => id === 'layout-planner' ? h.plugin as never : undefined);
  const commands = new CommandRegistry();
  ensurePlannerCommandsRegistered(commands);
  return { h, registry, decoded, place: (libraryProjectId?: string) => commands.execute<Record<string, unknown>>('layout.place',
    { catalogId: ID, libraryProjectId, x: 1, y: 0, z: 2 }, { origin: 'mcp', viewer: h.viewer as never }) };
}

describe('new placement library id precedence (plan-2317)', () => {
  it.each([false, true])('hosted beats a shipped planner catalog (global provider=%s), but a user catalog still wins', (globalProvider) => {
    const bundled = source('builtin', 'bundled').getEntry(ID)!;
    const user = { ...bundled, name: 'User catalog', glbUrl: 'blob:user' };
    const catalogs = new Map([['builtin', { entries: [bundled] }]]);
    const library: LibraryStoreLike = { catalogs, catalogUrls: ['builtin'], catalogErrors: new Map(),
      getOrigin: (url) => url === 'builtin' ? null : 'user', subscribe: () => () => {}, removeCatalog: () => {} };
    const planner = { store: { library, getSnapshot: () => ({ catalogs }) } as unknown as LayoutPlannerPlugin['store'] } as LayoutPlannerPlugin;
    if (globalProvider) installGlobalLibraryProvider(library);
    const hosted = source('hosted', 'hosted');
    register([hosted]);
    expect(resolvePlaceEntry(planner, ID)).toBe(hosted.getEntry(ID));
    catalogs.set('user', { entries: [user] });
    expect(resolvePlaceEntry(planner, ID)).toBe(user);
    resetLibrarySourceRegistryForTests();
    expect(resolvePlaceEntry(planner, ID)).toBe(user);
    catalogs.delete('user');
    expect(resolvePlaceEntry(planner, ID)).toBe(bundled);
  });

  it('keeps an own planner catalog ahead of a colliding hosted document', () => {
    const own = { ...source('own', 'folder').getEntry(ID)!, name: 'Own catalog' };
    const planner = { store: { getSnapshot: () => ({ catalogs: new Map([['own', { entries: [own] }]]) }) } } as unknown as LayoutPlannerPlugin;
    register([source('hosted', 'hosted')]);
    expect(resolvePlaceEntry(planner, ID)).toBe(own);
  });

  it('keeps registry order for a colliding library that is not bundled', () => {
    const folder = source('folder', 'folder');
    register([folder, source('hosted', 'hosted')]);
    expect(resolvePlaceEntry(emptyPlanner, ID)).toBe(folder.getEntry(ID));
  });

  it.each(['folder', 'hosted', 'bundled'] as const)('an open %s project keeps its colliding document and tab', (location) => {
    const project = source('open-project', location);
    const hosted = source('hosted', 'hosted');
    register([source('bundled', 'bundled'), hosted]);
    registerLibrarySourceProvider({ id: OPEN_PROJECT_PROVIDER_ID, listSources: () => [project], subscribe: () => () => {} });
    const sources = listLibrarySources();
    const projectRow = sources.find((s) => s.providerId === OPEN_PROJECT_PROVIDER_ID)!;
    expect(resolvePlaceEntry(emptyPlanner, ID)).toBe(project.getEntry(ID));
    expect(dedupedEntries(projectRow, projectDedupKeys(sources), hostedDocumentIds(sources))).toEqual(project.listEntries());
    expect(buildLibraryTabs(sources, [])[0]).toMatchObject({ providerId: OPEN_PROJECT_PROVIDER_ID, sourceId: project.id });
  });

  it.each([false, true])('one hosted tile and deterministic placement with reversed registration=%s', (reverse) => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted');
    const sources = register(reverse ? [hosted, bundled] : [bundled, hosted]);
    const ids = hostedDocumentIds(sources);
    expect(sources.flatMap((s) => dedupedEntries(s, projectDedupKeys(sources), ids))).toEqual([hosted.getEntry(ID)]);
    expect(buildLibraryTabs(sources, []).map((t) => t.sourceId)).toEqual(['hosted']);
    expect(resolvePlaceEntry(emptyPlanner, ID)).toBe(hosted.getEntry(ID));
    expect(resolvePlaceEntry(emptyPlanner, ID, 'bundled')).toBe(bundled.getEntry(ID));
    expect(resolvePlaceEntry(emptyPlanner, ID, 'missing')).toBeUndefined();
  });

  it.each(['pending', 'error', 'absent'])('bundled remains visible when the hosted manifest is %s', (state) => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted', false);
    if (state === 'error') hosted.error = 'Offline';
    const sources = register(state === 'absent' ? [bundled] : [bundled, hosted]);
    expect(dedupedEntries(sources[0], projectDedupKeys(sources), hostedDocumentIds(sources))).toEqual([bundled.getEntry(ID)]);
    expect(resolvePlaceEntry(emptyPlanner, ID)).toBe(bundled.getEntry(ID));
  });

  it('keeps project-vs-library dedupe independent, and never edits source listings', () => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted');
    const sources = register([bundled, hosted]);
    const original = bundled.listEntries();
    const keys = new Set(['unrelated-key']);
    expect(projectDedupKeys(sources)).toBeNull();
    expect(dedupedEntries(sources[0], keys)).toEqual(original);
    expect(dedupedEntries(sources[0], keys, hostedDocumentIds(sources))).toEqual([]);
    expect(bundled.listEntries()).toEqual(original);
    expect(keys).toEqual(new Set(['unrelated-key']));
  });

  it('preserves the existing project-wins keys and the library-project exemption', () => {
    const project = source('project', 'folder');
    const catalog = source('catalog', 'hosted');
    const library = source('library', 'folder');
    for (const s of [project, catalog, library]) s.getEntry(ID)!.localPath = 'library/Robots/arm.glb';
    const projectRow = { providerId: 'project', source: project };
    const catalogRow = { providerId: 'global', source: catalog };
    const libraryRow = { providerId: LIBRARY_PROJECTS_PROVIDER_ID, source: library };
    const sources = [projectRow, catalogRow, libraryRow];
    const keys = projectDedupKeys(sources);
    expect(keys).toEqual(new Set(['robots/arm.glb']));
    expect(dedupedEntries(catalogRow, keys, hostedDocumentIds(sources))).toEqual([]);
    expect(dedupedEntries(projectRow, keys, hostedDocumentIds(sources))).toEqual(project.listEntries());
    expect(dedupedEntries(libraryRow, keys, hostedDocumentIds(sources))).toEqual(library.listEntries());
  });

  it('loads hosted first and saves the actual hosted source', async () => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted');
    register([bundled, hosted]);
    const w = await livePlanner();
    const result = await w.place();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const rec = w.h.plugin.store.getSnapshot().placed[0];
    expect(rec.sourceId).toBe('hosted');
    expect(placementExtras(rec).AssetReference).toMatchObject({ assetId: ID, providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: 'hosted' });
    expect(bundled.resolveAsset).not.toHaveBeenCalled();
  });

  it('a failed hosted read retries bundled once and persists bundled, including the command result', async () => {
    const bundled = source('bundled', 'bundled');
    bundled.hidden = true; // The built-in resolver remains available when not directly listed.
    const hosted = source('hosted', 'hosted');
    hosted.resolveAsset = vi.fn(async () => { throw new LibraryAssetReadError('Offline', new TypeError('Failed to fetch')); });
    register([bundled, hosted]);
    const w = await livePlanner();
    const result = await w.place();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) expect(result.value.libraryProjectId).toBe('bundled');
    expect(hosted.resolveAsset).toHaveBeenCalledTimes(1);
    expect(bundled.resolveAsset).toHaveBeenCalledTimes(1);
    const rec = w.h.plugin.store.getSnapshot().placed[0];
    expect([rec.providerId, rec.sourceId]).toEqual([LIBRARY_PROJECTS_PROVIDER_ID, 'bundled']);
    expect(placementExtras(rec).AssetReference).toMatchObject({ assetId: ID, providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: 'bundled' });
    expect(w.registry.instanceOf(internals(w.h.plugin)._objectMap.get(rec.id)!)?.baked.template.name).toBe('blob:bundled');
  });

  it('a ready hosted manifest with an uncached GLB falls back when the network fails before decode', async () => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted');
    hosted.resolveAsset = vi.fn(async () => ({ url: 'https://library.invalid/uncached-arm.glb' }));
    register([bundled, hosted]);
    const w = await livePlanner();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const result = await w.place();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(w.h.plugin.store.getSnapshot().placed[0].sourceId).toBe('bundled');
    expect(w.decoded).toEqual(['blob:bundled']);
    expect(bundled.resolveAsset).toHaveBeenCalledTimes(1);
  });

  it('a cached hosted bake remains usable offline without choosing bundled', async () => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted');
    register([bundled, hosted]);
    const w = await livePlanner();
    expect((await w.place()).ok).toBe(true);
    hosted.resolveAsset = vi.fn(async () => { throw new LibraryAssetReadError('Offline', null); });
    expect((await w.place()).ok).toBe(true);
    expect(w.h.plugin.store.getSnapshot().placed.map((p) => p.sourceId)).toEqual(['hosted', 'hosted']);
    expect(hosted.resolveAsset).not.toHaveBeenCalled();
    expect(bundled.resolveAsset).not.toHaveBeenCalled();
  });

  it.each([false, true])('a missing bundled asset (registered=%s) reports an error without partial placement', async (registered) => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted');
    hosted.resolveAsset = vi.fn(async () => { throw new LibraryAssetReadError('Hosted offline', null); });
    bundled.resolveAsset = vi.fn(async () => { throw new LibraryAssetReadError('Bundled missing', null); });
    register(registered ? [bundled, hosted] : [hosted]);
    const w = await livePlanner();
    const result = await w.place();
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toMatch(/offline|missing/);
    expect(w.h.plugin.store.getSnapshot().placed).toHaveLength(0);
    expect(internals(w.h.plugin)._objectMap.size).toBe(0);
    expect(hosted.resolveAsset).toHaveBeenCalledTimes(1);
    expect(bundled.resolveAsset).toHaveBeenCalledTimes(registered ? 1 : 0);
  });

  it('explicit placement and stored hosted references never retarget to bundled', async () => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted');
    hosted.resolveAsset = vi.fn(async () => { throw new LibraryAssetReadError('Offline', null); });
    register([bundled, hosted]);
    const w = await livePlanner();
    expect((await w.place('hosted')).ok).toBe(false);
    expect(bundled.resolveAsset).not.toHaveBeenCalled();
    hosted.loaded = false;
    hosted.error = 'Offline';
    const reference = { catalogId: ID, providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: 'hosted' };
    const stored = { ...reference };
    const result = resolveDocumentRef(reference, null);
    expect(result).toMatchObject({ missing: true, strict: true });
    expect(reference).toEqual(stored);
    await expect(w.h.plugin.placements.resolveBaked(reference)).rejects.toThrow();
    expect(bundled.resolveAsset).not.toHaveBeenCalled();
  });

  it('decode/bake errors and cancellation do not trigger the offline fallback', async () => {
    const bundled = source('bundled', 'bundled');
    const hosted = source('hosted', 'hosted');
    register([bundled, hosted]);
    for (const error of [new Error('Invalid GLB'), new Error('Bake failed'), new DOMException('Cancelled', 'AbortError')]) {
      const load = vi.fn(async () => { throw error; });
      await expect(loadNewPlacementEntry(hosted.getEntry(ID)!, load, true)).rejects.toBe(error);
      expect(load).toHaveBeenCalledTimes(1);
    }
  });

  it('backend read failure classification remains opt-in for hosted libraries', async () => {
    const index = indexProjectEntries([{ id: ID, path: 'Robots/arm.glb' } as never], { writable: false }, { keyBy: 'document' });
    const failure = new TypeError('Failed to fetch');
    const backend = { readDocumentUrl: vi.fn(async () => { throw failure; }) };
    await expect(createEntryResolver(backend, index, 'Hosted', { classifyReadFailure: true })(ID, 'place')).rejects.toBeInstanceOf(LibraryAssetReadError);
    await expect(createEntryResolver(backend, index, 'Folder')(ID, 'place')).rejects.toBe(failure);
  });
});
