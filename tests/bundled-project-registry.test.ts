// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2331 §10.4.1 (registry), §10.4.2/B11 (restore target), B3 (`?project=`),
 * §10.4.4/B6 (draft keys), B12 (readiness) and B13 (model-index roundtrip).
 *
 * The deploy is a fixture over an injected `fetch`: `demo-projects.json`, the
 * demo manifest and one `projects/<code>/project.json` per bundled project.
 * Folder handles are faked at the module seam, as in boot-order.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { deadDraftKey } from './helpers/dead-draft-slots';

const grantedHandles = new Map<string, FileSystemDirectoryHandle>();
vi.mock('../src/core/engine/rv-local-filesystem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-local-filesystem')>();
  return {
    ...actual,
    getFolderHandle: async (key: string) => grantedHandles.get(key) ?? null,
    putHandle: async () => {},
  };
});

import {
  LS_KEY_LAST_PROJECT, ProjectStore, parseLastProjectTarget, resetProjectStore,
} from '../src/core/project/project-store';
import { BundledBackend, DEMO_PROJECT_ID, DEMO_PROJECT_NAME } from '../src/core/project/backends/bundled-backend';
import { BundledProjectError, BundledRegistry } from '../src/core/project/rv-bundled-registry';
import { projectHandleKey } from '../src/core/engine/rv-local-filesystem';
import { clearAllScenes, getDraftScope, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import type { BundledScriptRoots } from '../src/core/engine/rv-script-trust';
import { parseSnapshot, snapshotFromDocuments } from '../src/core/project/rv-model-index';
import { bundledManifestSha, indexBundledProject } from '../src/core/project/rv-model-index-writer';
import type { ModelIndexSnapshot } from '../src/core/project/rv-model-index';
import type { RvProject } from '../src/core/project/rv-project-types';
import { resolveThumbnailUrl } from '../src/core/library/resolve-document-thumbnail';
import { relocatedBundledTarget } from '../src/core/project/rv-relocated-documents';
import { documentCardPicture } from '../src/core/hmi/projects/dashboard-documents';

const BASE = 'https://deploy.test/';
const CELL_ID = 'prj_sample_cell';
const LINE_ID = 'prj_sample_line';
const DOC_PATH = 'models/cell.glb';

function manifest(id: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2, id, name,
    documents: [{ id: `doc_${name}`, name, path: DOC_PATH }],
    ...extra,
  };
}

/** A deploy as a URL → JSON map; anything else answers 404. */
function deploy(files: Record<string, unknown>, opts: { hang?: string } = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), BASE).href;
    calls.push(url);
    if (opts.hang && url.endsWith(opts.hang)) return new Promise<Response>(() => {});
    const body = files[url];
    if (body === undefined) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const LIST = {
  schemaVersion: 1,
  projects: [
    { code: 'sample-cell', name: 'Sample cell', href: 'projects/sample-cell/' },
    { code: 'sample-line', name: 'Sample line', href: 'projects/sample-line/' },
  ],
};

function standardDeploy(extra: Record<string, unknown> = {}, opts: { hang?: string } = {}) {
  return deploy({
    [`${BASE}demo-projects.json`]: LIST,
    [`${BASE}demo-realvirtual/project.json`]: manifest(DEMO_PROJECT_ID, DEMO_PROJECT_NAME),
    [`${BASE}projects/sample-cell/project.json`]: manifest(CELL_ID, 'sample-cell'),
    [`${BASE}projects/sample-line/project.json`]: manifest(LINE_ID, 'sample-line'),
    ...extra,
  }, opts);
}

function registryOver(fetchImpl: typeof fetch, opts: { timeoutMs?: number } = {}) {
  const demo = new BundledBackend({ baseUrl: BASE, basePath: 'demo-realvirtual/', fetchImpl });
  const published: BundledScriptRoots[] = [];
  const registry = new BundledRegistry({
    demo: () => demo,
    fetchImpl,
    baseHref: () => BASE,
    publishRoots: (r) => { published.push(r); },
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  return { registry, demo, published };
}

beforeEach(() => {
  clearSceneMutationListeners();
  clearAllScenes();
  setDraftScope(null);
  localStorage.removeItem(LS_KEY_LAST_PROJECT);
  grantedHandles.clear();
  resetProjectStore();
});

it('publishes kinds read from both demo and additional bundled manifests', async () => {
  const { fetchImpl } = standardDeploy({
    [`${BASE}demo-realvirtual/project.json`]: manifest(DEMO_PROJECT_ID, DEMO_PROJECT_NAME, { kind: 'demo' }),
    [`${BASE}projects/sample-cell/project.json`]: manifest(CELL_ID, 'sample-cell', { kind: 'library' }),
  });
  const { registry } = registryOver(fetchImpl);
  await registry.ready;
  expect(registry.get(DEMO_PROJECT_ID)?.kind).toBe('demo');
  expect(registry.get(CELL_ID)?.kind).toBe('library');
});
afterEach(() => {
  clearSceneMutationListeners();
  clearAllScenes();
  setDraftScope(null);
  localStorage.removeItem(LS_KEY_LAST_PROJECT);
  grantedHandles.clear();
  vi.restoreAllMocks();
});

// ─── 10.4.1 — the registry ─────────────────────────────────────────────────

describe('BundledRegistry (§10.4.1, B1/B12)', () => {
  it('builds one backend per listed project, keyed by the id its own project.json declares', async () => {
    const { fetchImpl } = standardDeploy();
    const { registry, demo, published } = registryOver(fetchImpl);
    const changed = vi.fn();
    registry.onChange(changed);
    await registry.ready;
    expect(registry.list().map(e => [e.projectId, e.code, e.isDemo])).toEqual([
      [DEMO_PROJECT_ID, 'demorealvirtual', true],
      [CELL_ID, 'sample-cell', false],
      [LINE_ID, 'sample-line', false],
    ]);
    const cell = registry.get(CELL_ID)!;
    expect(cell.backend.basePath).toBe('projects/sample-cell/');
    expect(cell.backend.baseUrl).toBe(BASE);
    expect(cell.backend.writable).toBe(false);
    expect(cell.name).toBe('Sample cell');
    expect(registry.get(DEMO_PROJECT_ID)!.backend).toBe(demo);
    expect(registry.resolveName('SAMPLE-CELL')?.projectId).toBe(CELL_ID);
    expect(registry.resolveName(CELL_ID)?.projectId).toBe(CELL_ID);
    expect(registry.resolveName('demorealvirtual')?.isDemo).toBe(true);
    expect(registry.resolveName('unknown')).toBeNull();
    expect(registry.isMemberBackend(cell.backend)).toBe(true);
    expect(registry.isMemberBackend(demo)).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
    expect(published).toEqual([{ ready: true, roots: ['projects/sample-cell/', 'projects/sample-line/'] }]);
  });

  it('a listed project without project.json is a named error, never a synthesised project (rule 1)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchImpl } = standardDeploy({ [`${BASE}projects/sample-line/project.json`]: undefined });
    const { registry, published } = registryOver(fetchImpl);
    await registry.ready;
    expect(registry.others().map(e => e.projectId)).toEqual([CELL_ID]);
    const [error] = registry.errors();
    expect(error).toBeInstanceOf(BundledProjectError);
    expect(error.reason).toBe('manifest-missing');
    expect(error.projectCode).toBe('sample-line');
    expect(error.message).toMatch(/no readable project\.json at projects\/sample-line\//);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sample-line'));
    expect(published[0].roots).toEqual(['projects/sample-cell/']);
  });

  it('a listed project reusing an id already in the registry is refused by name', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchImpl } = standardDeploy({ [`${BASE}projects/sample-line/project.json`]: manifest(CELL_ID, 'dup') });
    const { registry } = registryOver(fetchImpl);
    await registry.ready;
    expect(registry.others().map(e => e.projectId)).toEqual([CELL_ID]);
    expect(registry.errors().map(e => e.reason)).toEqual(['duplicate-id']);
  });

  it('the demo is available synchronously, and stays the only member when demo-projects.json is 404', async () => {
    const { fetchImpl } = deploy({ [`${BASE}demo-realvirtual/project.json`]: manifest(DEMO_PROJECT_ID, DEMO_PROJECT_NAME) });
    const { registry, demo, published } = registryOver(fetchImpl);
    expect(registry.isReady).toBe(false);
    expect(registry.list().map(e => e.projectId)).toEqual([DEMO_PROJECT_ID]);
    expect(registry.get(DEMO_PROJECT_ID)?.backend).toBe(demo);
    await registry.ready;
    expect(registry.isReady).toBe(true);
    expect(registry.list().map(e => e.projectId)).toEqual([DEMO_PROJECT_ID]);
    expect(registry.errors()).toEqual([]);
    expect(published).toEqual([{ ready: true, roots: [] }]);
  });

  it('a list that does not settle within the timeout leaves the demo alone, with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchImpl } = standardDeploy({}, { hang: 'demo-projects.json' });
    const { registry, published } = registryOver(fetchImpl, { timeoutMs: 20 });
    await registry.ready;
    expect(registry.list().map(e => e.projectId)).toEqual([DEMO_PROJECT_ID]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/did not settle within 20 ms/));
    expect(published).toEqual([{ ready: true, roots: [] }]);
  });

  it('the fast paths (list present, list 404) settle long before the timeout and never warn about it (B12)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const timeoutMs = 10_000;
    for (const { fetchImpl } of [standardDeploy(), deploy({ [`${BASE}demo-realvirtual/project.json`]: manifest(DEMO_PROJECT_ID, DEMO_PROJECT_NAME) })]) {
      const { registry } = registryOver(fetchImpl, { timeoutMs });
      const started = performance.now();
      await registry.ready;
      expect(performance.now() - started).toBeLessThan(timeoutMs / 4);
    }
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/did not settle/));
  });

  it('reads demo-projects.json exactly once, however often ready/load are asked', async () => {
    const { fetchImpl, calls } = standardDeploy();
    const { registry } = registryOver(fetchImpl);
    await Promise.all([registry.ready, registry.load(), registry.ready]);
    await registry.load();
    expect(calls.filter(u => u.endsWith('demo-projects.json'))).toHaveLength(1);
  });
});

// ─── The store: open, restore target, ?project=, draft keys ─────────────────

async function storeOver(fetchImpl: typeof fetch) {
  const { registry, demo } = registryOver(fetchImpl);
  const store = new ProjectStore();
  store.setBundledRegistry(registry);
  // The store's demo singleton must be the registry's demo.
  (store as unknown as { _bundled: BundledBackend })._bundled = demo;
  return { store, registry, demo };
}

/** Resolve against THIS deploy only: the demo, a 404 root, no workspace branch. */
function resolveOpts(demo: BundledBackend) {
  const root = new BundledBackend({ baseUrl: BASE, basePath: '', id: 'bundled:root',
    fetchImpl: (async () => new Response('', { status: 404 })) as typeof fetch });
  return { bundledBackend: demo, rootBackend: root, workspaceDefault: false, migrateScenes: false };
}

function restoreFailureOf(store: ProjectStore): unknown {
  return (store as unknown as { _restoreFailure: unknown })._restoreFailure;
}

function grantedFolder(projectId: string): void {
  const root = new FakeDir(projectId);
  root.seedText('project.json', JSON.stringify(manifest(projectId, 'Local copy')));
  grantedHandles.set(projectHandleKey(projectId), asDirHandle(root));
}

describe('openBundledProject + restore target (§10.4.2, B2/B11)', () => {
  it('keeps the raw demo identity after adoption wraps its write surface', async () => {
    const documentId = 'doc_laserweldingassemblystation_1n66y05';
    const { store, demo, registry } = await storeOver(standardDeploy({
      [`${BASE}demo-realvirtual/project.json`]: manifest(DEMO_PROJECT_ID, DEMO_PROJECT_NAME, {
        relocated: [{ documentId, projectId: CELL_ID }],
      }),
    }).fetchImpl);
    expect(await store.openDemoProject()).toBe(true);
    expect(store.getBackend()).not.toBe(demo);
    expect(store.getReadProvider()).toBe(demo);
    expect(await relocatedBundledTarget(store.getReadProvider(), documentId, registry))
      .toEqual({ projectId: CELL_ID, documentId });
    await store.closeProject();
  });

  it('writes a folder restore pair and restores a local copy even when its id is bundled too', async () => {
    grantedFolder(CELL_ID);
    const dir = grantedHandles.get(projectHandleKey(CELL_ID))!;
    const { store, demo } = await storeOver(standardDeploy().fetchImpl);
    expect(await store.openProjectFolder(dir)).toBe(true);
    const saved = localStorage.getItem(LS_KEY_LAST_PROJECT)!;
    expect(JSON.parse(saved)).toEqual({ backend: 'folder', projectId: CELL_ID });
    await store.closeProject();
    localStorage.setItem(LS_KEY_LAST_PROJECT, saved);
    const resolved = await store.resolveActiveProject(resolveOpts(demo));
    expect(resolved.kind).toBe('folder');
    expect(resolved.project?.id).toBe(CELL_ID);
    expect(resolved.backend.writable).toBe(true);
  });

  it('opens a further bundled project in the app and records {bundled, id} as the restore target', async () => {
    const { store, registry } = await storeOver(standardDeploy().fetchImpl);
    expect(await store.openBundledProject(CELL_ID)).toBe(true);
    expect(store.getProject()?.id).toBe(CELL_ID);
    expect(store.getSnapshot().backendKind).toBe('bundled');
    expect(store.isWritable()).toBe(false);
    expect(store.getBackend() && registry.isMemberBackend((store as unknown as { _provider: object })._provider)).toBe(true);
    expect(parseLastProjectTarget(localStorage.getItem(LS_KEY_LAST_PROJECT)))
      .toEqual({ backend: 'bundled', projectId: CELL_ID });
    // Leaving it on purpose (the demo) forgets the target; the demo records nothing.
    expect(await store.openDemoProject()).toBe(true);
    expect(store.getProject()?.id).toBe(DEMO_PROJECT_ID);
    expect(localStorage.getItem(LS_KEY_LAST_PROJECT)).toBeNull();
    await store.closeProject();
  });

  it('an id the registry does not know throws by name and never opens the demo', async () => {
    const { store } = await storeOver(standardDeploy().fetchImpl);
    await expect(store.openBundledProject('prj_gone')).rejects.toThrow(/"prj_gone" is not a bundled project/);
    expect(store.getProject()).toBeNull();
  });

  it('a recorded {bundled, id} target restores THAT project on reload — no folder lookup', async () => {
    localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'bundled', projectId: CELL_ID }));
    const { store, demo } = await storeOver(standardDeploy().fetchImpl);
    const resolved = await store.resolveActiveProject(resolveOpts(demo));
    expect(resolved.project?.id).toBe(CELL_ID);
    expect(resolved.kind).toBe('bundled');
    expect(restoreFailureOf(store)).toBeNull();
  });

  it('a {bundled} target the deploy no longer ships falls through silently', async () => {
    localStorage.setItem(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'bundled', projectId: 'prj_gone' }));
    const { store, demo } = await storeOver(standardDeploy().fetchImpl);
    const resolved = await store.resolveActiveProject(resolveOpts(demo));
    expect(resolved.project?.id).not.toBe('prj_gone');
    expect(restoreFailureOf(store)).toBeNull();
  });

  it('an old bare id stays a FOLDER target; a linked writable copy with a bundled id stays local', async () => {
    grantedFolder(CELL_ID);
    localStorage.setItem(LS_KEY_LAST_PROJECT, CELL_ID);
    const { store, demo } = await storeOver(standardDeploy().fetchImpl);
    const resolved = await store.resolveActiveProject(resolveOpts(demo));
    expect(resolved.kind).toBe('folder');
    expect(resolved.project?.id).toBe(CELL_ID);
    expect(resolved.backend.writable).toBe(true);
  });

  it('parses both spellings of the restore target and rejects anything else', () => {
    expect(parseLastProjectTarget('prj_a')).toEqual({ backend: 'folder', projectId: 'prj_a' });
    expect(parseLastProjectTarget('{"backend":"bundled","projectId":"prj_b"}')).toEqual({ backend: 'bundled', projectId: 'prj_b' });
    expect(parseLastProjectTarget('{"backend":"folder","projectId":"prj_c"}')).toEqual({ backend: 'folder', projectId: 'prj_c' });
    // plan-2394 rework 2: explicitly selecting/saving the boot fallback remembers the
    // Browser project's stable id. An arbitrary browser id below is still unknown.
    expect(parseLastProjectTarget('{"backend":"browser","projectId":"workspace-default"}'))
      .toEqual({ backend: 'browser', projectId: 'workspace-default' });
    for (const raw of [null, '', '{"backend":"browser","projectId":"x"}', '{"backend":"bundled"}', '{broken']) {
      expect(parseLastProjectTarget(raw)).toBeNull();
    }
  });
});

describe('?project= names a bundled project (B3)', () => {
  it.each(['sample-cell', CELL_ID, 'SAMPLE-CELL'])('?project=%s opens the bundled project', async (named) => {
    const { store, demo } = await storeOver(standardDeploy().fetchImpl);
    const resolved = await store.resolveActiveProject({ ...resolveOpts(demo), projectId: named });
    expect(resolved.project?.id).toBe(CELL_ID);
    expect(resolved.kind).toBe('bundled');
    expect(restoreFailureOf(store)).toBeNull();
  });

  it('a granted folder with the same id wins over the bundled project', async () => {
    grantedFolder(CELL_ID);
    const { store, demo } = await storeOver(standardDeploy().fetchImpl);
    const resolved = await store.resolveActiveProject({ ...resolveOpts(demo), projectId: CELL_ID });
    expect(resolved.kind).toBe('folder');
  });
});

describe('draft keys per bundled project (§10.4.4, B6)', () => {
  it('two bundled projects with the same document path never share a draft slot; the demo keeps its keys', async () => {
    const { store } = await storeOver(standardDeploy().fetchImpl);
    const base = { kind: 'builtin' as const, url: DOC_PATH, label: 'cell' };
    await store.openBundledProject(CELL_ID);
    expect(getDraftScope()).toBe(CELL_ID);
    const cellKey = deadDraftKey(base);
    await store.openBundledProject(LINE_ID);
    expect(getDraftScope()).toBe(LINE_ID);
    const lineKey = deadDraftKey(base);
    await store.openDemoProject();
    expect(getDraftScope()).toBeNull();
    const demoKey = deadDraftKey(base);
    expect(new Set([cellKey, lineKey, demoKey]).size).toBe(3);
    expect(cellKey).toContain(`${CELL_ID}:`);
    expect(lineKey).toContain(`${LINE_ID}:`);
    expect(demoKey.startsWith('rv-scenes/draft/')).toBe(true);
    expect(demoKey).not.toContain(CELL_ID);
    await store.closeProject();
  });
});

// ─── Document pictures of a bundled project (orchestrator finding 2026-11-10) ──

describe('document thumbnails of a bundled project', () => {
  it('a row pointer resolves below the member folder, not the deploy root or the demo folder', async () => {
    const { registry } = registryOver(standardDeploy().fetchImpl);
    await registry.ready;
    const cell = registry.get(CELL_ID)!;
    const resolved = await resolveThumbnailUrl(cell.backend, '.thumbnails/doc_cell.png');
    expect(resolved?.url).toBe(`${BASE}projects/sample-cell/.thumbnails/doc_cell.png`);
  });

  it('a row without a thumbnail pointer is the placeholder — no guessed .thumbnails/<id> file (plan-776)', () => {
    const row = { id: 'doc_cell', name: 'cell', path: DOC_PATH } as never;
    expect(documentCardPicture({ path: DOC_PATH, name: 'cell', doc: row } as never).thumbnailPointer).toBeNull();
    const withPointer = { id: 'doc_cell', name: 'cell', path: DOC_PATH, thumbnail: '.thumbnails/doc_cell.png' } as never;
    expect(documentCardPicture({ path: DOC_PATH, name: 'cell', doc: withPointer } as never).thumbnailPointer)
      .toBe('.thumbnails/doc_cell.png');
  });
});

// ─── B13 — model-index snapshot of a bundled project ───────────────────────

describe('model index of bundled projects (B13)', () => {
  const CELL = manifest(CELL_ID, 'sample-cell') as unknown as RvProject;

  it('a bundled snapshot with manifestSha survives write → reload unchanged (roundtrip)', () => {
    const sha = bundledManifestSha(CELL);
    const snap = snapshotFromDocuments({ id: CELL_ID, name: 'sample-cell' }, 'bundled',
      [{ id: 'doc_cell', name: 'cell', path: DOC_PATH }], '2026-11-10T00:00:00.000Z', 'bundled', sha);
    const reloaded = parseSnapshot(JSON.parse(JSON.stringify(snap)));
    expect(reloaded).toEqual(snap);
    expect(reloaded?.source).toBe('bundled');
    expect(reloaded?.manifestSha).toBe(sha);
    expect(parseSnapshot({ ...snap, manifestSha: 'not-a-sha' })?.manifestSha).toBeUndefined();
  });

  it('a changed manifest replaces an old live (open) snapshot; an unchanged one writes nothing', async () => {
    const DEMO_BEFORE = {
      schemaVersion: 2, id: DEMO_PROJECT_ID, name: DEMO_PROJECT_NAME,
      documents: [
        { id: 'doc_station', name: 'Station', path: 'Station.glb' },
        { id: 'doc_moved', name: 'Moved cell', path: 'MovedCell.glb' },
      ],
    } as unknown as RvProject;
    const DEMO_AFTER = { ...DEMO_BEFORE, documents: [DEMO_BEFORE.documents![0]] } as RvProject;
    let stored: ModelIndexSnapshot | null = snapshotFromDocuments(
      { id: DEMO_PROJECT_ID, name: DEMO_PROJECT_NAME }, 'bundled', DEMO_BEFORE.documents as never,
      '2026-10-01T00:00:00.000Z', 'open');
    const deps = {
      read: async () => stored,
      put: async (s: ModelIndexSnapshot) => { stored = s; return true; },
      now: () => '2026-11-10T00:00:00.000Z',
    };
    await indexBundledProject({ readManifest: async () => DEMO_AFTER }, deps);
    expect(stored!.source).toBe('bundled');
    expect(stored!.docs.map(d => d.id)).toEqual(['doc_station']);
    const put = vi.fn(deps.put);
    await indexBundledProject({ readManifest: async () => DEMO_AFTER }, { ...deps, put });
    expect(put).not.toHaveBeenCalled();
  });
});
