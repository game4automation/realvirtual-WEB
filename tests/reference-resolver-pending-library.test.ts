// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * reference-resolver-pending-library — an asset id must not fall through to
 * the stored `path` while the catalog that knows the id is still loading.
 *
 * The finding (2026-10-25): the Projects dashboard composes the bundled demo's
 * planner scenes for their card previews right after the project switch, while
 * the demo's `libraries[]` catalog (then the bundled library `catalog.json`; since
 * plan-778 any URL catalog — the realvirtual library itself is a project) is still
 * being fetched. Every id missed, the resolver fell back to `path`
 * (`library/PalletHandling/…` relative to `/demo-realvirtual/DemoPlanner.glb`)
 * and the browser logged a 404 per placement.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ensureLibrarySource,
  hasPendingLibrarySources,
  registerLibrarySourceProvider,
  resetLibrarySourceRegistryForTests,
  whenLibrarySourcesSettled,
  type LibrarySource,
  type LibrarySourceProvider,
} from '../src/core/library/library-source-registry';
import { createReferenceResolver } from '../src/core/engine/rv-glb-reference-resolver';
import type { LibraryCatalogEntry } from '../src/core/library/library-types';
import {
  REALVIRTUAL_HOSTED_LIBRARY_HINT,
  REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF,
  type RvProject,
} from '../src/core/project/rv-project-types';
import { LibraryProjectLoader } from '../src/core/library/library-project-loader';
import { createLibraryBackendFactory } from '../src/core/library/library-project-backends';
import { installLibraryProjectsProvider, uninstallLibraryProjectsProvider } from '../src/core/library/library-projects-provider';
import {
  LIBRARY_PROJECTS_PROVIDER_ID,
  findLegacyOrigin,
  resolveDocumentRef,
  resolveDocumentRefSettled,
} from '../src/core/library/library-origin';
import { ONLINE_LIBRARY_APP_WIDE_GATE, onlineLibraryAppWideMode } from '../src/core/library/library-online-app-wide';

const LIBRARY_URL = 'http://host/library/PalletHandling/Turntable.glb';
const STALE_PATH_URL = 'http://host/demo-realvirtual/library/PalletHandling/Turntable.glb';

/** A catalog source whose listing arrives when `finishLoading()` is called. */
function loadingCatalog(): { provider: LibrarySourceProvider; finishLoading(): void } {
  const listeners = new Set<() => void>();
  const entry: LibraryCatalogEntry = {
    id: 'pallethandling-turntable',
    name: 'Turntable',
    category: 'conveyor',
    glbUrl: LIBRARY_URL,
  };
  let loaded = false;
  const source: LibrarySource = {
    id: '/catalogs/partner/catalog.json',
    label: 'realvirtual Library',
    kind: 'url',
    writable: false,
    get loaded() { return loaded; },
    listEntries: () => (loaded ? [entry] : []),
    getEntry: (id) => (loaded && id === entry.id ? entry : null),
    resolveAsset: async () => ({ url: LIBRARY_URL }),
  };
  return {
    provider: {
      id: 'global',
      listSources: () => [source],
      subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    },
    finishLoading() {
      loaded = true;
      for (const l of listeners) l();
    },
  };
}

describe('reference resolver — catalog still loading', () => {
  const fetched: string[] = [];

  beforeEach(() => {
    fetched.length = 0;
    resetLibrarySourceRegistryForTests();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      fetched.push(url);
      if (url === LIBRARY_URL) return new Response(new Uint8Array([1, 2, 3, 4]));
      return new Response('not found', { status: 404 });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetLibrarySourceRegistryForTests();
  });

  it('waits for the listing and resolves by id instead of fetching the stale path', async () => {
    const catalog = loadingCatalog();
    registerLibrarySourceProvider(catalog.provider);

    const pending = createReferenceResolver()(
      { assetId: 'pallethandling-turntable', path: 'library/PalletHandling/Turntable.glb' },
      { baseUrl: 'http://host/demo-realvirtual/DemoPlanner.glb', occurrence: 'root/0', depth: 0, resolvedPath: STALE_PATH_URL },
    );
    // Let the resolver reach its wait before the listing lands.
    await new Promise((r) => setTimeout(r, 10));
    catalog.finishLoading();

    const resolved = await pending;
    expect(resolved).not.toBeNull();
    expect(resolved!.url).toBe(LIBRARY_URL);
    expect(fetched).toEqual([LIBRARY_URL]);
  });

  it('settles at once when nothing is loading', async () => {
    const catalog = loadingCatalog();
    catalog.finishLoading();
    registerLibrarySourceProvider(catalog.provider);
    await expect(whenLibrarySourcesSettled(50)).resolves.toBeUndefined();
  });

  it('settles after the timeout when a catalog never finishes', async () => {
    registerLibrarySourceProvider(loadingCatalog().provider); // never finishes
    vi.useFakeTimers();
    try {
      const settled = whenLibrarySourcesSettled(1000);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(settled).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── plan-2535 9.3 — the app-wide online library never delays a lookup ─────

describe('plan-2535 9.3 — implicit app-wide online library', () => {
  const ONLINE = REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF;
  const ONLINE_BASE = 'https://library.realvirtual.io/realvirtual/';
  const ONLINE_GLB = `${ONLINE_BASE}models/conveyor-1m.glb`;
  const onlineManifest = {
    schemaVersion: 3, id: ONLINE, name: 'realvirtual Online Library',
    documents: [{ id: 'conveyor-1m', path: 'models/conveyor-1m.glb', name: 'Conveyor 1m', aliases: ['old-conveyor-1m'] }],
  };
  const calls: string[] = [];
  let hang = false;
  let loader: LibraryProjectLoader | null = null;
  const onlineCalls = (): number => calls.filter((u) => u.startsWith(ONLINE_BASE)).length;
  const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  const qualified = (catalogId: string) => ({ catalogId, providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE });

  function open(libraries?: unknown[]): LibraryProjectLoader {
    loader = new LibraryProjectLoader({
      factory: createLibraryBackendFactory(),
      builtinBaseUrl: () => null,
      appWideMode: () => onlineLibraryAppWideMode(),
    });
    installLibraryProjectsProvider(loader);
    loader.setProject({ schemaVersion: 3, id: 'prj_model', name: 'M', documents: [], ...(libraries ? { libraries } : {}) } as unknown as RvProject);
    return loader;
  }

  /** A competing ready catalog that holds `ids`. */
  function competing(ids: string[]): void {
    const entries = ids.map((id): LibraryCatalogEntry => ({ id, name: id, category: 'conveyor', glbUrl: `http://host/other/${id}.glb` }));
    const source: LibrarySource = {
      id: 'other-catalog', label: 'Other', kind: 'url', writable: false, loaded: true,
      listEntries: () => entries,
      getEntry: (id) => entries.find((e) => e.id === id) ?? null,
      resolveAsset: async (id) => ({ url: `http://host/other/${id}.glb` }),
    };
    registerLibrarySourceProvider({ id: 'global', listSources: () => [source], subscribe: () => () => {} });
  }

  beforeEach(() => {
    calls.length = 0;
    hang = false;
    resetLibrarySourceRegistryForTests();
    vi.stubGlobal('__RV_RELEASED_GATES__', [ONLINE_LIBRARY_APP_WIDE_GATE]);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (hang && url.startsWith(ONLINE_BASE)) return new Promise<Response>(() => {});
      if (url === `${ONLINE_BASE}project.json`) return new Response(JSON.stringify(onlineManifest));
      if (url === ONLINE_GLB) return new Response(new Uint8Array([1, 2, 3, 4]));
      if (url.startsWith('http://host/other/')) return new Response(new Uint8Array([5, 6, 7, 8]));
      return new Response('not found', { status: 404 });
    }));
  });

  afterEach(() => {
    loader?.dispose();
    loader = null;
    uninstallLibraryProjectsProvider();
    resetLibrarySourceRegistryForTests();
    vi.unstubAllGlobals();
  });

  it.each(['idle', 'hanging'])('an unqualified, nowhere-held reference gets its verdict at once (online node %s)', async (mode) => {
    open();
    await settle();
    if (mode === 'hanging') {
      hang = true;
      ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
      expect(loader!.getNode(ONLINE)?.state.kind).toBe('pending');
    }
    expect(hasPendingLibrarySources()).toBe(false);
    vi.useFakeTimers();
    try {
      // Resolves without advancing any timer: no 10 s registry settle.
      const verdict = await resolveDocumentRefSettled({ catalogId: 'nowhere' }, null);
      expect('missing' in verdict).toBe(true);
      await expect(whenLibrarySourcesSettled()).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a qualified reference while the online node is idle: the FIRST synchronous lookup is pending, then ready / missing', async () => {
    open();
    await settle();
    expect(loader!.getNode(ONLINE)?.state.kind).toBe('idle');
    const first = resolveDocumentRef(qualified('conveyor-1m'), null);
    expect(first).toEqual({ pending: true, source: { providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE } });
    const hit = await resolveDocumentRefSettled(qualified('conveyor-1m'), null);
    expect('hit' in hit && hit.hit.via).toBe('qualified');
    const missing = await resolveDocumentRefSettled(qualified('not-there'), null);
    expect('missing' in missing && missing.code).toBe('not-in-library');
  });

  it.each([
    ['canonical id', 'conveyor-1m'],
    ['alias', 'old-conveyor-1m'],
  ])('legacy (%s): the READY implicit online source never answers an unqualified reference', async (_label, id) => {
    open();
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
    await loader!.whenSettled();
    expect(loader!.getNode(ONLINE)?.state.kind).toBe('ready');
    expect(findLegacyOrigin(id)).toBeNull();
    const alone = resolveDocumentRef({ catalogId: id }, null);
    expect('missing' in alone).toBe(true);
    // With a competing source that holds the same id, THAT source answers.
    competing([id]);
    const r = resolveDocumentRef({ catalogId: id }, null);
    expect('hit' in r && r.hit.registered.source.id).toBe('other-catalog');
  });

  it('a directly listed online library still answers legacy ids as before plan-2535', async () => {
    open([{ projectId: ONLINE, hint: REALVIRTUAL_HOSTED_LIBRARY_HINT }]);
    await loader!.whenSettled();
    expect(loader!.getNode(ONLINE)).toMatchObject({ direct: true, appWide: true });
    expect(findLegacyOrigin('conveyor-1m')?.source.id).toBe(ONLINE);
    expect(findLegacyOrigin('old-conveyor-1m')?.source.id).toBe(ONLINE);
  });

  it('scene-ready guard: references without an online one cause 0 library fetches; with one, only that source is waited for', async () => {
    open();
    competing(['pallethandling-turntable']);
    await settle();
    const resolve = createReferenceResolver();
    const ctx = { baseUrl: 'http://host/scene.glb', occurrence: 'root/0', depth: 0, resolvedPath: 'http://host/x.glb' };
    const plain = await resolve({ assetId: 'pallethandling-turntable' }, ctx);
    expect(plain?.url).toBe('http://host/other/pallethandling-turntable.glb');
    expect(onlineCalls()).toBe(0);
    expect(loader!.getNode(ONLINE)?.state.kind).toBe('idle');

    const online = await resolve({ assetId: 'conveyor-1m', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE }, ctx);
    expect(online).not.toBeNull();
    expect(onlineCalls()).toBeGreaterThan(0);
    expect(calls.every((u) => u.startsWith(ONLINE_BASE) || u.startsWith('http://host/other/'))).toBe(true);
  });
});
