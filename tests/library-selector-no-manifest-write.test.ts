// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { LibraryProjectLoader, setLibraryProjectLoader } from '../src/core/library/library-project-loader';
import { createLibraryBackendFactory } from '../src/core/library/library-project-backends';
import { installLibraryProjectsProvider, uninstallLibraryProjectsProvider } from '../src/core/library/library-projects-provider';
import { LIBRARY_SELECTOR_SOURCE, LIBRARY_SELECTOR_SOURCE_ID, LIBRARY_SELECTOR_PROVIDER } from '../src/core/library/library-selector-source';
import { ensureLibrarySelectorCommandsRegistered } from '../src/core/hmi/library-selector-command-descriptors';
import { getAssetReference } from '../src/core/engine/rv-asset-reference';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { getProjectStore } from '../src/core/project/project-store';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { socketCommandFixture, type SocketCommandFixture } from './helpers/socket-command-fixture';
import { assembleGlb } from './helpers/glb-fixture';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
let w: SocketCommandFixture | null = null;
let loader: LibraryProjectLoader | null = null;
let restoreProject: (() => void) | undefined;
afterEach(() => {
  restoreProject?.(); restoreProject = undefined;
  setActiveEditTarget(null); setLibraryProjectLoader(null); loader?.dispose(); loader = null; uninstallLibraryProjectsProvider();
  w?.dispose(); w = null; vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it('options, real socket placement, undo/redo and GLB save leave an unlisted online library out of project.json', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['socket.replace', 'library.selector', 'library.online-app-wide']);
  w = await socketCommandFixture(store => { state.store = store; });
  const base = assembleGlb({ asset: { version: '2.0' }, scene: 0,
    scenes: [{ name: 'Cell', nodes: [0], extras: { realvirtual: { NodeId: 'nid-cell', idVersion: 1 } } }],
    nodes: [{ name: 'Mount', extras: { realvirtual: { NodeId: 'nid-mount', AssetSocket: { Accepts: ['robotflange'] },
      LibrarySelector: { Source: LIBRARY_SELECTOR_SOURCE, Collection: '', Search: '' } } } }],
  }, null);
  await w.load(base, false); const doc = w.history();
  expect(w.viewer().getPlugin('layout-planner')).toBeUndefined();
  const dir = new FakeDir('Plant');
  const before = JSON.stringify({ schemaVersion: 3, id: 'prj_selector', name: 'Plant', canonicalName: 'plant',
    createdAt: '2026-11-30T00:00:00.000Z', modifiedAt: '2026-11-30T00:00:00.000Z', documents: [], futureField: { keep: true } }, null, 2);
  dir.seedText('project.json', before);
  const backend = new FolderBackend(asDirHandle(dir), { writable: true, id: 'folder:prj_selector' });
  const writeDocument = vi.spyOn(backend, 'writeDocument');
  const project = (await backend.readManifest())!;
  // Install the manifest under test as the open project; observe both the project write door and raw file writes.
  const store = getProjectStore();
  const active = store as unknown as { _backend: unknown; _project: unknown; _dir: unknown };
  const previous = { _backend: active._backend, _project: active._project, _dir: active._dir };
  Object.assign(active, { _backend: backend, _project: project, _dir: asDirHandle(dir) });
  restoreProject = () => { Object.assign(active, previous); };
  const applyManifestDelta = vi.spyOn(store, 'applyManifestDelta');
  const manifestFile = await dir.getFileHandle('project.json');
  const writeManifest = vi.spyOn(manifestFile, 'createWritable');
  const tool = await (await fetch(w.toolB.glbUrl!)).arrayBuffer();
  const originalFetch = fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === LIBRARY_SELECTOR_SOURCE) return new Response(JSON.stringify({ schemaVersion: 3,
      id: LIBRARY_SELECTOR_SOURCE_ID, name: 'Online Library', documents: [{ id: 'tool', name: 'Tool B', path: 'models/tool.glb',
        thumbnail: '.thumbnails/tool.aabbccdd.webp', collections: ['Tools'] }] }));
    if (url === 'https://library.realvirtual.io/realvirtual/models/tool.glb') return new Response(tool);
    return originalFetch(input, init);
  }));
  loader = new LibraryProjectLoader({ factory: createLibraryBackendFactory(), builtinBaseUrl: () => null, appWideMode: () => 'offered' });
  setLibraryProjectLoader(loader);
  installLibraryProjectsProvider(loader); loader.setProject(project);
  ensureLibrarySelectorCommandsRegistered(w.reg);
  expect(await w.run('librarySelector.options', { node: '#nid-mount' }, 'mcp')).toMatchObject({ ok: true,
    value: { state: 'ready', options: [{ id: 'tool', selected: false,
      thumbnailUrl: 'https://library.realvirtual.io/realvirtual/.thumbnails/tool.aabbccdd.webp' }] } });
  expect(await w.run('layout.socketReplace', { socketAddress: '#nid-mount', catalogId: 'tool',
    providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID })).toMatchObject({ ok: true });
  const socket = w.registry().getNodeByAddress('nid-mount')!;
  expect(getAssetReference(socket)).toMatchObject({ assetId: 'tool', providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID });
  expect(doc.opCount).toBe(1);
  expect(await w.run('librarySelector.options', { node: '#nid-mount' }, 'mcp')).toMatchObject({ ok: true,
    value: { options: [{ id: 'tool', selected: true }] } });
  await doc.undo(); expect(getAssetReference(socket)).toBeNull();
  await doc.redo(); expect(getAssetReference(socket)?.assetId).toBe('tool');
  expect((await w.save(base)).byteLength).toBeGreaterThan(0);
  expect(writeDocument).not.toHaveBeenCalled(); expect(project.libraries).toBeUndefined();
  expect(applyManifestDelta).not.toHaveBeenCalled(); expect(writeManifest).not.toHaveBeenCalled();
  expect(await dir.readText('project.json')).toBe(before); w.expectIndex();
});
