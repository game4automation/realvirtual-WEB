// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2535 9.1 — offering the online library in every project writes NOTHING
 * (contract documents-projects 5, node-identity 2: loading never writes).
 *
 * Phase 1 covers the loader / resolver half: open a project without a
 * `libraries[]` entry, ask for the online library (browse and reference
 * demand), resolve and fetch a qualified online part, switch projects and back
 * — the project's `project.json` stays byte-identical and no manifest write is
 * made. The library migration still never adds the online library. Arrival
 * is covered by planner-entry-arrival.test.ts. Review #4: a real `layout.place`
 * from the online source, undo, a save without change and a save with the
 * placement, on three real backends (fake folder, CONNECT via
 * `InMemoryConnectServer`, browser = localStorage manifest + OPFS blobs).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import {
  REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF as ONLINE,
  type RvProject,
} from '../src/core/project/rv-project-types';
import { LibraryProjectLoader } from '../src/core/library/library-project-loader';
import { createLibraryBackendFactory } from '../src/core/library/library-project-backends';
import { installLibraryProjectsProvider, uninstallLibraryProjectsProvider } from '../src/core/library/library-projects-provider';
import {
  ensureLibrarySource,
  getLibrarySource,
  resetLibrarySourceRegistryForTests,
} from '../src/core/library/library-source-registry';
import { LIBRARY_PROJECTS_PROVIDER_ID, entryOriginOf, resolveDocumentRefSettled } from '../src/core/library/library-origin';
import { ONLINE_LIBRARY_APP_WIDE_GATE, onlineLibraryAppWideMode } from '../src/core/library/library-online-app-wide';
import { migrateLibraryProject } from '../src/core/project/rv-project-library-migration';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

const ONLINE_BASE = 'https://library.realvirtual.io/realvirtual/';
const NOW = '2026-11-28T00:00:00.000Z';
const onlineManifest = {
  schemaVersion: 3, id: ONLINE, name: 'realvirtual Online Library',
  documents: [{ id: 'conveyor-1m', path: 'models/conveyor-1m.glb', name: 'Conveyor 1m' }],
};

let loader: LibraryProjectLoader | null = null;

beforeEach(() => {
  resetLibrarySourceRegistryForTests();
  vi.stubGlobal('__RV_RELEASED_GATES__', [ONLINE_LIBRARY_APP_WIDE_GATE]);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${ONLINE_BASE}project.json`) return new Response(JSON.stringify(onlineManifest));
    if (url === `${ONLINE_BASE}models/conveyor-1m.glb`) return new Response(new Uint8Array([1, 2, 3, 4]));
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

function startLoader(): LibraryProjectLoader {
  loader = new LibraryProjectLoader({
    factory: createLibraryBackendFactory(),
    builtinBaseUrl: () => null,
    appWideMode: () => onlineLibraryAppWideMode(),
  });
  installLibraryProjectsProvider(loader);
  return loader;
}

/** Everything Phase 1 does with the online library in a project that does not list it. */
async function exercise(l: LibraryProjectLoader, project: RvProject): Promise<void> {
  l.setProject(project);
  const { createElement } = await import('react');
  const { render, act } = await import('@testing-library/react');
  const { LayoutLibraryPanel } = await import('../src/plugins/layout-planner/LayoutLibraryPanel');
  const { RVViewerProvider } = await import('../src/hooks/use-viewer');
  const { LeftPanelManager } = await import('../src/core/hmi/left-panel-manager');
  const panel = new LeftPanelManager();
  panel.open('layout-planner', 360, 'right');
  const snapshot = { activeTabUrl: null, placed: [], placementMode: null, preparingEntryIds: [] };
  const plugin = { store: { subscribe: () => () => {}, getSnapshot: () => snapshot, setActiveTab: () => {} } };
  const viewer = { getPlugin: (id: string) => id === 'layout-planner' ? plugin : undefined, leftPanelManager: panel };
  const rendered = render(createElement(RVViewerProvider, { value: viewer as any }, createElement(LayoutLibraryPanel)));
  try {
    await act(async () => { await l.whenSettled(); });
    expect(getLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE)?.loaded).toBe(true);
  } finally { rendered.unmount(); }
  const { listLibraries } = await import('../src/core/library/project-library-attach');
  const { getLibraryStore } = await import('../src/core/library/library-store-singleton');
  const write = vi.fn();
  listLibraries({ project: { getProject: () => project, getBackend: () => ({}), applyManifestDelta: write }, library: getLibraryStore(), loader: l });
  expect(write).not.toHaveBeenCalled();
  ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE, 'browse');
  await l.whenSettled();
  const ref = { catalogId: 'conveyor-1m', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE };
  const r = await resolveDocumentRefSettled(ref, null);
  expect('hit' in r).toBe(true);
  const source = getLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE)!;
  const resolved = await source.resolveAsset('conveyor-1m', 'place');
  resolved.revokeUrl?.();
  expect(entryOriginOf(source.listEntries()[0]).sourceId).toBe(ONLINE);
  // Project switch and back.
  l.setProject({ ...project, id: 'prj_other', libraries: [] } as RvProject);
  l.setProject(project);
  await l.whenSettled();
}

describe('plan-2535 9.1 — nothing is written', () => {
  it('folder project without an entry: project.json stays byte-identical', async () => {
    const dir = new FakeDir('Plant');
    const text = JSON.stringify({
      schemaVersion: 3, id: 'prj_plant', name: 'Plant', canonicalName: 'plant', createdAt: NOW, modifiedAt: NOW,
      documents: [], futureField: { keep: true },
    }, null, 2);
    dir.seedText('project.json', text);
    const backend = new FolderBackend(asDirHandle(dir), { writable: true, id: 'folder:prj_plant' });
    const manifest = await backend.readManifest();
    expect(manifest).not.toBeNull();
    await exercise(startLoader(), manifest!);
    const after = await asDirHandle(dir).getFileHandle('project.json').then((h) => h.getFile()).then((f) => f.text());
    expect(after).toBe(text);
  });

  it('browser-shaped project in the store: no manifest write, no libraries[] entry', async () => {
    const fixture = installFakeDocumentProject({ id: 'prj_browser' });
    const writeManifest = vi.spyOn(fixture.backend as unknown as { writeManifest(p: RvProject): Promise<void> }, 'writeManifest');
    try {
      const before = JSON.stringify(fixture.project());
      await exercise(startLoader(), fixture.project());
      expect(writeManifest).not.toHaveBeenCalled();
      expect(fixture.writes).toEqual([]);
      expect(JSON.stringify(fixture.project())).toBe(before);
      expect(fixture.project().libraries).toBeUndefined();
    } finally {
      fixture.restore();
    }
  });

  it('the library migration still never adds the online library', () => {
    const project = { schemaVersion: 3, id: 'prj_m', name: 'M', documents: [] } as unknown as RvProject;
    const result = migrateLibraryProject(project, { now: () => NOW });
    const ids = ((result.project.libraries ?? []) as Array<{ projectId?: string }>).map((l) => l.projectId);
    expect(ids).not.toContain(ONLINE);
  });
});

// ─── post-impl review #4: place, undo, save on the three writable backends ──

/**
 * Real viewer, real `LayoutPlannerPlugin`, real `SceneStore`, real
 * `layout.place` (MCP origin, no library panel ever opened — review #2) from
 * the implicit online source, then undo and a save without change, then a save
 * WITH the real placement. Three real backends behind the singleton project
 * store: `FolderBackend` over a fake folder, `FolderBackend` over the CONNECT
 * handle against `InMemoryConnectServer` (the CONNECT fake), and
 * `BrowserBackend` (localStorage manifest + OPFS blobs, the real store).
 * `project.json` (or the browser manifest key) must stay byte-identical and no
 * manifest write may be made; the only write a save makes is the scene file.
 */
describe('plan-2535 9.1 / review #4 — place, undo, save without change, save with the placement', () => {
  const realFetch = globalThis.fetch.bind(globalThis);
  // One document per backend: a saved scene of one case must never be what the next case opens.
  const docOf = (kind: string) => ({ id: `doc_online_layout_${kind}`, path: `scenes/OnlineLayout_${kind}.glb`, name: 'OnlineLayout', section: 'scenes' });

  interface World {
    /** The document this case opens and saves. */
    doc: { id: string; path: string };
    backend: import('../src/core/project/backends/project-backend').ProjectBackend;
    /**
     * The manifest is the document catalogue of this backend (browser): a real
     * save updates the document's row (sha256, size, thumbnail), so only the
     * save WITHOUT change is byte-identical there.
     */
    catalogueInManifest: boolean;
    /** The bytes of the project manifest as stored. */
    manifestBytes(): Promise<string | null>;
    /** Every storage write the backend made (project-relative paths, or CONNECT routes). */
    writtenPaths(): string[];
    dispose(): Promise<void>;
  }

  const pathOf = (ref: unknown): string => String(typeof ref === 'string' ? ref : (ref as { path: string }).path);

  async function layoutBytes(): Promise<Uint8Array> {
    const { objectToGlb } = await import('../src/core/import/rv-import-object');
    const { group } = await import('./fixtures/bake-fixture');
    const root = group('Layout');
    root.add(group('Anchor'));
    return new Uint8Array(await objectToGlb(root));
  }

  async function partBytes(): Promise<ArrayBuffer> {
    const { BoxGeometry, Mesh, MeshStandardMaterial } = await import('three');
    const { objectToGlb } = await import('../src/core/import/rv-import-object');
    const { group } = await import('./fixtures/bake-fixture');
    const root = group('Conveyor');
    const belt = new Mesh(new BoxGeometry(1, 0.1, 0.5), new MeshStandardMaterial());
    belt.name = 'Belt';
    root.add(belt);
    return objectToGlb(root);
  }

  function manifestText(id: string, kind: string): string {
    return JSON.stringify({
      schemaVersion: 3, id, name: id, canonicalName: id, createdAt: NOW, modifiedAt: NOW,
      documents: [docOf(kind)], futureField: { keep: true },
    }, null, 2);
  }

  async function folderWorld(): Promise<World> {
    const dir = new FakeDir('Plant');
    dir.seedText('project.json', manifestText('prj_folder_online', 'folder'));
    dir.seedDir('scenes').seedBytes('OnlineLayout_folder.glb', await layoutBytes());
    const backend = new FolderBackend(asDirHandle(dir), { writable: true, id: 'folder:prj_folder_online' });
    await backend.activate();
    const writeDocument = vi.spyOn(backend, 'writeDocument');
    return {
      backend,
      doc: docOf('folder'),
      catalogueInManifest: false,
      manifestBytes: () => dir.readText('project.json'),
      writtenPaths: () => writeDocument.mock.calls.map((c) => pathOf(c[0])),
      dispose: async () => { await backend.deactivate?.(); },
    };
  }

  async function connectWorld(): Promise<World> {
    const { InMemoryConnectServer, connectHandleFor } = await import('./helpers/in-memory-connect-server');
    const root = new FakeDir('Workcell');
    root.seedText('project.json', manifestText('prj_connect_online', 'connect'));
    root.seedDir('scenes').seedBytes('OnlineLayout_connect.glb', await layoutBytes());
    const server = new InMemoryConnectServer();
    server.addFolder({ id: 'lpf_online', projectId: 'prj_connect_online', name: 'Workcell', root });
    const backend = new FolderBackend(connectHandleFor(server, 'lpf_online'), { writable: true, id: 'connect:lpf_online' });
    await backend.activate();
    return {
      backend,
      doc: docOf('connect'),
      catalogueInManifest: false,
      manifestBytes: () => root.readText('project.json'),
      // The CONNECT fake's request log IS the write record.
      writtenPaths: () => server.requests().filter((e) => e.method !== 'GET').map((e) => `${e.method} ${e.route}`),
      dispose: async () => { await backend.deactivate?.(); },
    };
  }

  async function browserWorld(): Promise<World> {
    const { BrowserBackend, browserManifestKey } = await import('../src/core/project/backends/browser-backend');
    const { clearAllBlobs } = await import('../src/core/storage/rv-opfs-blobs');
    await clearAllBlobs();
    const id = 'prj_browser_online';
    const backend = new BrowserBackend(id, { requestPersistence: false });
    await backend.activate();
    await backend.writeManifest(JSON.parse(manifestText(id, 'browser')) as RvProject);
    await backend.writeDocument(docOf('browser').path, await layoutBytes(), { expectedRevision: 'create' });
    const writeDocument = vi.spyOn(backend, 'writeDocument');
    return {
      backend,
      doc: docOf('browser'),
      catalogueInManifest: true,
      manifestBytes: async () => localStorage.getItem(browserManifestKey(id)),
      writtenPaths: () => writeDocument.mock.calls.map((c) => pathOf(c[0])),
      dispose: async () => {
        await backend.deactivate?.();
        await clearAllBlobs();
        localStorage.removeItem(browserManifestKey(id));
      },
    };
  }

  const worlds: ReadonlyArray<readonly [string, () => Promise<World>]> = [
    ['folder (fake folder)', folderWorld],
    ['CONNECT (InMemoryConnectServer)', connectWorld],
    ['browser (localStorage manifest + OPFS blobs)', browserWorld],
  ];

  for (const [label, make] of worlds) {
    it(`${label}: project.json byte-identical, no manifest write, saves write only the scene file`, async () => {
      const online = await partBytes();
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${ONLINE_BASE}project.json`) return new Response(JSON.stringify(onlineManifest));
        if (url === `${ONLINE_BASE}models/conveyor-1m.glb`) return new Response(online.slice(0));
        if (url.startsWith('https://library.realvirtual.io/')) return new Response('not found', { status: 404 });
        return realFetch(input, init);
      }));
      const { createTestViewer } = await import('./helpers/create-test-viewer');
      const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
      const { ModelCache } = await import('../src/plugins/layout-planner/model-cache');
      const { createPickBuildPort } = await import('../src/core/engine/rv-pick-build-port');
      const { LayoutPlannerPlugin } = await import('../src/plugins/layout-planner');
      const { SceneStore } = await import('../src/core/hmi/scene/scene-store');
      const { setSceneStore } = await import('../src/core/hmi/scene/scene-store-ref');
      const { clearAllScenes, setDraftScope } = await import('../src/core/hmi/scene/rv-scene-storage');
      const { getProjectStore, resetProjectStore } = await import('../src/core/project/project-store');
      const { CommandRegistry } = await import('../src/core/hmi/rv-command-registry');
      const { ensurePlannerCommandsRegistered } = await import('../src/plugins/layout-planner/planner-commands');

      // A previous case's planner state (localStorage) must not open in this one.
      localStorage.clear();
      clearAllScenes(); setDraftScope(null); resetProjectStore();
      const world = await make();
      const manifestBefore = await world.manifestBytes();
      expect(manifestBefore).toBeTruthy();
      // FolderBackend has no writeManifest (the store writes project.json through the
      // handle — the byte check and the write record cover it); BrowserBackend has one.
      const manifestWriter = world.backend as unknown as { writeManifest?: (p: RvProject) => Promise<void> };
      const writeManifest = manifestWriter.writeManifest ? vi.spyOn(manifestWriter as Required<typeof manifestWriter>, 'writeManifest') : null;
      const privates = getProjectStore() as unknown as { _backend: unknown; _project: unknown };
      const project = (await world.backend.readManifest())!;
      privates._backend = world.backend;
      privates._project = project;
      const l = startLoader();
      l.setProject(project);
      const writesBefore = world.writtenPaths().length;

      const handle = await createTestViewer('webgl', { desRunner: false });
      const store = new SceneStore(handle.viewer);
      try {
        const viewer = handle.viewer;
        viewer.placements.setModelCache(new ModelCache(new GLTFLoader(), {
          uber: () => viewer.placementUberMaterial,
          isWebGPU: () => viewer.isWebGPU,
          pickPort: () => createPickBuildPort({ createWorker: () => null }),
        }));
        const planner = new LayoutPlannerPlugin();
        viewer.modes.register({ id: 'planner', label: 'Planner' });
        viewer.use(planner);
        expect(await viewer.modes.setModeAsync('planner')).toBe(true);
        setSceneStore(store);
        await store.openDocument(world.doc.id, { updateUrl: false, modeDecidedByCaller: true });
        await viewer.whenSceneReady();
        // Never opened, never listed: the implicit source is still idle.
        expect(getLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE)?.loaded).toBe(false);

        // Place from the online library: no panel, no listing before (review #2).
        const reg = new CommandRegistry();
        ensurePlannerCommandsRegistered(reg);
        const placed = await reg.execute<Record<string, unknown>>('layout.place',
          { catalogId: 'conveyor-1m', libraryProjectId: ONLINE, x: 1, y: 0, z: 0 }, { origin: 'mcp', viewer: viewer as never });
        expect(placed.ok, JSON.stringify(placed)).toBe(true);
        await planner.whenPlacementsMaterialized();
        expect(planner.store.getSnapshot().placed.map((p) => [p.providerId, p.sourceId]))
          .toEqual([[LIBRARY_PROJECTS_PROVIDER_ID, ONLINE]]);

        // Undo, then save without change.
        await store.undo();
        expect(planner.store.getSnapshot().placed).toHaveLength(0);
        await store.save();
        expect(await world.manifestBytes()).toBe(manifestBefore);
        if (writeManifest) expect(writeManifest).not.toHaveBeenCalled();
        expect(world.writtenPaths().slice(writesBefore).filter((w) => w.includes('project.json'))).toEqual([]);

        // Redo and save WITH the real placement: only the scene file changes, never libraries[].
        await store.redo();
        await planner.whenPlacementsMaterialized();
        expect(planner.store.getSnapshot().placed).toHaveLength(1);
        expect(await store.save()).toBe('saved');
        const manifestAfter = (await world.manifestBytes())!;
        if (!world.catalogueInManifest) expect(manifestAfter).toBe(manifestBefore);
        // Never the online library, in any backend (F11: the reference carries it, not libraries[]).
        expect(manifestAfter).not.toContain(ONLINE);
        const writes = world.writtenPaths().slice(writesBefore);
        expect(writes.length).toBeGreaterThan(0);
        for (const w of writes) {
          const own = w.includes(world.doc.path) || w.includes(`.thumbnails/${world.doc.id}.`);
          expect(own, `a save writes the scene file (and its thumbnail) only: ${w}`).toBe(true);
          expect(w).not.toContain('project.json');
        }
        const libs = ((getProjectStore() as unknown as { _project: RvProject | null })._project?.libraries ?? []) as Array<{ projectId?: string }>;
        expect(libs.map((x) => x.projectId)).not.toContain(ONLINE);
      } finally {
        store.dispose();
        setSceneStore(null as never);
        handle.dispose();
        privates._backend = null;
        privates._project = null;
        resetProjectStore();
        await world.dispose();
      }
    });
  }
});
