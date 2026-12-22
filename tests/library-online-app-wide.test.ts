// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2535 9.2 — the realvirtual Online Library is offered in EVERY project,
 * lazily, as one implicit loader node (F1/F2/F7/F8/F10/F11).
 *
 * Real production backend factory (`BundledBackend` over `fetch`), a fetch
 * stub that counts every request, the real policy (`isReleased` overridden
 * through `__RV_RELEASED_GATES__`, the user setting in localStorage) and the
 * real library-projects provider + source registry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REALVIRTUAL_HOSTED_LIBRARY_HINT,
  REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF as ONLINE,
  newProject,
  type RvProject,
} from '../src/core/project/rv-project-types';
import { LibraryProjectLoader, type LibraryProjectLoaderDeps } from '../src/core/library/library-project-loader';
import { createLibraryBackendFactory } from '../src/core/library/library-project-backends';
import { installLibraryProjectsProvider, uninstallLibraryProjectsProvider } from '../src/core/library/library-projects-provider';
import {
  ensureLibrarySource,
  getLibrarySource,
  hasPendingLibrarySources,
  listBrowsableLibrarySources,
  listLibrarySources,
  resetLibrarySourceRegistryForTests,
} from '../src/core/library/library-source-registry';
import {
  LIBRARY_PROJECTS_PROVIDER_ID,
  entryOriginOf,
  findQualifiedOrigin,
  qualifiedSourceState,
  resolveDocumentRef,
  resolveDocumentRefSettled,
} from '../src/core/library/library-origin';
import {
  ONLINE_LIBRARY_APP_WIDE_GATE,
  ONLINE_LIBRARY_APP_WIDE_KEY,
  isOnlineLibraryAppWideActive,
  onlineLibraryAppWideMode,
  setOnlineLibraryAppWideSetting,
  subscribeOnlineLibraryAppWide,
} from '../src/core/library/library-online-app-wide';
import { fakeLibraryProject } from './helpers/fake-document-project';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered, noCatalogEntry } from '../src/plugins/layout-planner/planner-commands';
import type { RVViewer } from '../src/core/rv-viewer';

const ONLINE_BASE = 'https://library.realvirtual.io/realvirtual/';
const ONLINE_MANIFEST = `${ONLINE_BASE}project.json`;
const RELATIVE_HINT = `libraries/${ONLINE}/project.json`;
const NOW = '2026-11-28T00:00:00.000Z';

function project(id: string, libraries?: unknown[]): RvProject {
  return {
    schemaVersion: 3, id, name: id, canonicalName: id, createdAt: NOW, modifiedAt: NOW, documents: [],
    ...(libraries ? { libraries } : {}),
  } as unknown as RvProject;
}

const onlineManifest = {
  schemaVersion: 3, id: ONLINE, name: 'realvirtual Online Library', createdAt: NOW, modifiedAt: NOW,
  documents: [{ id: 'conveyor-1m', path: 'models/conveyor-1m.glb', name: 'Conveyor 1m', aliases: ['old-conveyor-1m'] }],
};

interface FetchStub {
  calls: string[];
  /** Hold the next manifest answer until `release()`. */
  hold(): { release(): void };
  offline(on: boolean): void;
}

function stubFetch(): FetchStub {
  const calls: string[] = [];
  let held: Promise<void> | null = null;
  let offline = false;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (held) await held;
    if (offline) throw new TypeError('Failed to fetch');
    if (url === ONLINE_MANIFEST) return new Response(JSON.stringify(onlineManifest), { headers: { 'content-type': 'application/json' } });
    return new Response('not found', { status: 404 });
  }));
  return {
    calls,
    hold() {
      let release!: () => void;
      held = new Promise<void>((r) => { release = r; });
      return { release: () => { held = null; release(); } };
    },
    offline(on) { offline = on; },
  };
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const onlineFetches = (f: FetchStub): number => f.calls.filter((u) => u.startsWith(ONLINE_BASE)).length;
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

function makeLoader(over: Partial<LibraryProjectLoaderDeps> = {}): LibraryProjectLoader {
  const loader = new LibraryProjectLoader({
    factory: createLibraryBackendFactory(),
    builtinBaseUrl: () => null,
    appWideMode: () => onlineLibraryAppWideMode(),
    ...over,
  });
  installLibraryProjectsProvider(loader);
  subscriptions.push(subscribeOnlineLibraryAppWide(() => loader.refreshAppWide()));
  return loader;
}

const subscriptions: Array<() => void> = [];
let fetchStub: FetchStub;

beforeEach(() => {
  resetLibrarySourceRegistryForTests();
  localStorage.removeItem(ONLINE_LIBRARY_APP_WIDE_KEY);
  vi.stubGlobal('__RV_RELEASED_GATES__', [ONLINE_LIBRARY_APP_WIDE_GATE]);
  fetchStub = stubFetch();
});

afterEach(() => {
  for (const off of subscriptions.splice(0)) off();
  uninstallLibraryProjectsProvider();
  resetLibrarySourceRegistryForTests();
  localStorage.removeItem(ONLINE_LIBRARY_APP_WIDE_KEY);
  vi.unstubAllGlobals();
});

describe('plan-2535 F8/F7 — policy', () => {
  it('gate released + setting default on = offered; setting off = resolver-only; gate not released = off', () => {
    expect(isOnlineLibraryAppWideActive()).toBe(true);
    expect(onlineLibraryAppWideMode()).toBe('offered');
    setOnlineLibraryAppWideSetting(false);
    expect(localStorage.getItem(ONLINE_LIBRARY_APP_WIDE_KEY)).toBe('0');
    expect(onlineLibraryAppWideMode()).toBe('resolver-only');
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(onlineLibraryAppWideMode()).toBe('off');
    expect(isOnlineLibraryAppWideActive()).toBe(false);
  });
});

describe('plan-2535 9.2 — every project sees it, lazily', () => {
  it('three projects without an entry: one browsable app-wide source each time, zero fetches', async () => {
    const loader = makeLoader();
    for (const id of ['prj_one', 'prj_two', 'prj_three']) {
      loader.setProject(project(id));
      const offered = listBrowsableLibrarySources().filter((s) => s.source.id === ONLINE);
      expect(offered).toHaveLength(1);
      const source = offered[0].source as unknown as { appWide: boolean; direct: boolean; state: string; demandOnly?: boolean };
      expect(source).toMatchObject({ appWide: true, direct: false, state: 'idle', demandOnly: true });
      await loader.whenSettled();
      await flush();
    }
    expect(onlineFetches(fetchStub)).toBe(0);
    expect(hasPendingLibrarySources()).toBe(false);
    loader.dispose();
  });

  it('a project that lists it: exactly ONE node, direct, still marked app-wide, located as today', async () => {
    const loader = makeLoader();
    loader.setProject(newProject('Fresh'));
    expect(loader.getNodes().filter((n) => n.projectId === ONLINE)).toHaveLength(1);
    expect(loader.getNode(ONLINE)).toMatchObject({ direct: true, appWide: true, placeable: true });
    expect(listLibrarySources().filter((s) => s.source.id === ONLINE)).toHaveLength(1);
    await loader.whenSettled();
    expect(loader.getNode(ONLINE)?.state.kind).toBe('ready');
    expect(onlineFetches(fetchStub)).toBeGreaterThan(0);
    loader.dispose();
  });

  it('first fetch only on demand and only after the usage gate; a project switch does not fetch again (F10)', async () => {
    const usage = deferred();
    const loader = makeLoader({ whenUsageGranted: () => usage.promise });
    loader.setProject(project('prj_one'));
    await flush();   // the built-in library node settles (no location in this test)
    expect(hasPendingLibrarySources()).toBe(false);
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE, 'browse');
    expect(loader.getNode(ONLINE)?.state.kind).toBe('pending');
    // pending for that source, never for the registry (F3)
    expect(hasPendingLibrarySources()).toBe(false);
    await flush();
    expect(onlineFetches(fetchStub)).toBe(0);
    usage.resolve();
    await loader.whenSettled();
    expect(loader.getNode(ONLINE)?.state.kind).toBe('ready');
    const afterFirst = onlineFetches(fetchStub);
    expect(afterFirst).toBeGreaterThan(0);
    expect(loader.getNode(ONLINE)?.modelDemand).toBeUndefined();

    loader.setProject(project('prj_two'));
    expect(loader.getNode(ONLINE)?.state.kind).toBe('ready');
    await flush();
    expect(onlineFetches(fetchStub)).toBe(afterFirst);
    loader.dispose();
  });

  it('switch off live: not offered any more, still resolves a placed part; listed projects keep theirs; on again offers it', async () => {
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
    await loader.whenSettled();
    const ref = { catalogId: 'conveyor-1m', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE };
    expect('hit' in resolveDocumentRef(ref, null)).toBe(true);

    setOnlineLibraryAppWideSetting(false);
    expect(listBrowsableLibrarySources().some((s) => s.source.id === ONLINE)).toBe(false);
    expect(loader.getNode(ONLINE)).toMatchObject({ placeable: false, appWide: true, direct: false });
    const r = resolveDocumentRef(ref, null);
    expect('hit' in r && r.hit.qualified).toBe(true);
    expect(findQualifiedOrigin({ assetId: 'conveyor-1m', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE })).not.toBeNull();

    loader.setProject(newProject('Listed'));
    expect(listBrowsableLibrarySources().some((s) => s.source.id === ONLINE)).toBe(true);
    expect(loader.getNode(ONLINE)?.direct).toBe(true);

    loader.setProject(project('prj_two'));
    expect(listBrowsableLibrarySources().some((s) => s.source.id === ONLINE)).toBe(false);
    setOnlineLibraryAppWideSetting(true);
    expect(listBrowsableLibrarySources().some((s) => s.source.id === ONLINE)).toBe(true);
    loader.dispose();
  });

  it('a saved model reloaded while the switch is off still resolves its qualified online reference', async () => {
    setOnlineLibraryAppWideSetting(false);
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    expect(loader.getNode(ONLINE)).toMatchObject({ placeable: false, state: { kind: 'idle' } });
    const ref = { catalogId: 'conveyor-1m', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE };
    const first = resolveDocumentRef(ref, null);
    expect('pending' in first).toBe(true);
    const settled = await resolveDocumentRefSettled(ref, null);
    expect('hit' in settled && settled.hit.entry.id).toBe('conveyor-1m');
    loader.dispose();
  });

  it('gate not released: no implicit node at all (pre-2535 behaviour)', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    expect(loader.getNode(ONLINE)).toBeNull();
    expect(getLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE)).toBeNull();
    const r = resolveDocumentRef({ catalogId: 'conveyor-1m', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE }, null);
    expect('missing' in r && r.code).toBe('library-unavailable');
    loader.dispose();
  });

  it('a qualified reference without a libraries[] entry resolves (before plan-2535: library-unavailable)', async () => {
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    const ref = { catalogId: 'conveyor-1m', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE };
    const r = await resolveDocumentRefSettled(ref, null);
    expect('hit' in r).toBe(true);
    if (!('hit' in r)) return;
    expect(r.hit).toMatchObject({ qualified: true, via: 'qualified', assetId: 'conveyor-1m' });
    expect(loader.getNode(ONLINE)?.modelDemand).toBe(true);
    loader.dispose();
  });

  it('placing from the app-wide source stores the qualified origin, unchanged format (F11)', async () => {
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
    await loader.whenSettled();
    const entry = getLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE)!.listEntries()[0];
    expect(entryOriginOf(entry)).toEqual({ assetId: 'conveyor-1m', providerId: 'library-projects', sourceId: ONLINE });
    loader.dispose();
  });
});

describe('plan-2535 F10 — state keyed by project id AND location', () => {
  function relativeCopy(): { calls: number; openRelative: NonNullable<LibraryProjectLoaderDeps['openRelative']> } {
    const copy = fakeLibraryProject({
      id: ONLINE, name: 'Delivered online copy',
      documents: [{ id: 'conveyor-1m', path: 'models/conveyor-1m.glb' }],
    });
    const out = {
      calls: 0,
      openRelative: async (relDir: string) => {
        out.calls++;
        return relDir === `libraries/${ONLINE}` ? { backend: copy.backend as ProjectBackend, via: 'folder' as const } : null;
      },
    };
    return out;
  }

  it('implicit ready state is not carried into a project with a relative (delivered) copy, nor back', async () => {
    const rel = relativeCopy();
    const loader = makeLoader({ openRelative: rel.openRelative });
    loader.setProject(project('prj_implicit'));
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
    await loader.whenSettled();
    const implicitReady = loader.getNode(ONLINE)!.state;
    expect(implicitReady.kind === 'ready' && implicitReady.via).toBe('hosted');

    loader.setProject(project('prj_delivered', [{ projectId: ONLINE, hint: RELATIVE_HINT }]));
    expect(loader.getNode(ONLINE)?.state.kind).toBe('pending');   // not the hosted state
    await loader.whenSettled();
    const delivered = loader.getNode(ONLINE)!.state;
    expect(delivered.kind === 'ready' && delivered.delivered).toBe(true);
    expect(rel.calls).toBe(1);

    loader.setProject(project('prj_other_implicit'));
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');   // the delivered copy stays with its project
    loader.dispose();
  });

  it('a project switch during a running fetch never publishes the stale result', async () => {
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    const gate = fetchStub.hold();
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
    await flush();
    expect(onlineFetches(fetchStub)).toBe(1);
    loader.setProject(project('prj_two'));
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    gate.release();
    await flush();
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    // A new demand in the new project fetches for it.
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
    await loader.whenSettled();
    expect(loader.getNode(ONLINE)?.state.kind).toBe('ready');
    loader.dispose();
  });

  it('a project switch to one that lists it with ANOTHER hint drops the running implicit fetch', async () => {
    const rel = relativeCopy();
    const loader = makeLoader({ openRelative: rel.openRelative });
    loader.setProject(project('prj_one'));
    const gate = fetchStub.hold();
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
    await flush();
    loader.setProject(project('prj_delivered', [{ projectId: ONLINE, hint: RELATIVE_HINT }]));
    await loader.whenSettled();
    gate.release();
    await flush();
    const s = loader.getNode(ONLINE)!.state;
    expect(s.kind === 'ready' && s.delivered).toBe(true);
    loader.dispose();
  });
});

describe('plan-2535 — usage-gate race', () => {
  it('demand before the grant, then the switch goes off, then the grant: no request, no publish', async () => {
    const usage = deferred();
    const loader = makeLoader({ whenUsageGranted: () => usage.promise });
    loader.setProject(project('prj_one'));
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
    setOnlineLibraryAppWideSetting(false);
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    usage.resolve();
    await flush();
    expect(onlineFetches(fetchStub)).toBe(0);
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    loader.dispose();
  });

  it('demand before the grant, then a project switch, then the grant: no request, no publish', async () => {
    const usage = deferred();
    const loader = makeLoader({ whenUsageGranted: () => usage.promise });
    loader.setProject(project('prj_one'));
    ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE, 'reference');
    expect(loader.getNode(ONLINE)?.modelDemand).toBe(true);
    loader.setProject(project('prj_two'));
    expect(loader.getNode(ONLINE)?.modelDemand).toBeUndefined();
    usage.resolve();
    await flush();
    expect(onlineFetches(fetchStub)).toBe(0);
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    loader.dispose();
  });
});

describe('plan-2535 review #1 — a waiting resolver never makes demand in the next project', () => {
  const ref = { catalogId: 'conveyor-1m', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE };

  it('A waits before the usage grant, switch to B (no online reference), grant: B stays idle, no demand, no request', async () => {
    const usage = deferred();
    const loader = makeLoader({ whenUsageGranted: () => usage.promise });
    loader.setProject(project('prj_a'));
    // A real resolver, really waiting (the initial lookup is the demand).
    let settled: Awaited<ReturnType<typeof resolveDocumentRefSettled>> | null = null;
    const waiting = resolveDocumentRefSettled(ref, null).then((r) => { settled = r; });
    expect(loader.getNode(ONLINE)).toMatchObject({ state: { kind: 'pending' }, modelDemand: true });
    await flush();
    expect(settled).toBeNull();

    loader.setProject(project('prj_b'));
    // The subscription of the old wait saw B's idle node: it must only watch.
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    expect(loader.getNode(ONLINE)?.modelDemand).toBeUndefined();
    await waiting;   // superseded at once, not at its 30 s timeout
    expect(settled !== null && 'pending' in settled!).toBe(true);

    usage.resolve();
    await flush();
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    expect(loader.getNode(ONLINE)?.modelDemand).toBeUndefined();
    expect(onlineFetches(fetchStub)).toBe(0);
    loader.dispose();
  });

  it('a new model while the resolver waits supersedes it; the fetch of the project continues without model demand', async () => {
    const usage = deferred();
    const loader = makeLoader({ whenUsageGranted: () => usage.promise });
    loader.setProject(project('prj_a'));
    const waiting = resolveDocumentRefSettled(ref, null);
    expect(loader.getNode(ONLINE)?.modelDemand).toBe(true);
    loader.resetModelDemand();
    const r = await waiting;
    expect('pending' in r).toBe(true);
    expect(loader.getNode(ONLINE)?.modelDemand).toBeUndefined();
    usage.resolve();
    await loader.whenSettled();
    await flush();
    expect(loader.getNode(ONLINE)?.state.kind).toBe('ready');
    expect(loader.getNode(ONLINE)?.modelDemand).toBeUndefined();
    loader.dispose();
  });

  it('status checks are side-effect free: qualifiedSourceState and a demand:false lookup leave an idle node idle', async () => {
    const loader = makeLoader();
    loader.setProject(project('prj_a'));
    expect(qualifiedSourceState(ref)).toBe('unavailable');
    const r = resolveDocumentRef(ref, null, { demand: false });
    expect('missing' in r && r.code).toBe('library-unavailable');
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    await flush();
    expect(onlineFetches(fetchStub)).toBe(0);
    loader.dispose();
  });
});

describe('plan-2535 — a library that names the online library', () => {
  it('canonical hint: the implicit node gets neededBy and is fetched (a manifest dependency is a demand)', async () => {
    const lib = fakeLibraryProject({ id: 'prj_lib_b', documents: [], libraries: [{ projectId: ONLINE, hint: REALVIRTUAL_HOSTED_LIBRARY_HINT }] });
    const factory = createLibraryBackendFactory();
    const loader = makeLoader({ factory: { ...factory, browser: (id) => (id === 'prj_lib_b' ? lib.backend : null) } });
    loader.setProject(project('prj_one', [{ projectId: 'prj_lib_b' }]));
    await loader.whenSettled();
    await loader.whenSettled();
    const node = loader.getNode(ONLINE)!;
    expect(node).toMatchObject({ appWide: true, direct: false, neededBy: ['prj_lib_b'] });
    expect(node.state.kind).toBe('ready');
    expect(loader.getNodes().filter((n) => n.projectId === ONLINE)).toHaveLength(1);
    loader.dispose();
  });
});

describe('plan-2535 review #2 — layout.place starts the lazy source itself', () => {
  function placeViewer(placed: Array<{ id: string; sourceId?: string }>): RVViewer {
    const planner = {
      store: { getSnapshot: () => ({ catalogs: new Map() }) },
      getPlacedRootById: () => null,
      placeComponent: async (entry: { id: string; libraryOrigin?: { sourceId: string } }) => {
        placed.push({ id: entry.id, sourceId: entry.libraryOrigin?.sourceId });
        return `placed-${placed.length}`;
      },
      moveById: async () => {},
    };
    return {
      modes: { activeMode: 'planner' },
      getPlugin: (id: string) => (id === 'layout-planner' ? planner : undefined),
      selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    } as unknown as RVViewer;
  }
  const args = { catalogId: 'conveyor-1m', libraryProjectId: ONLINE, x: 0, y: 0, z: 0 };

  it('no panel, no listing before: place requests the source (browse), waits, validates, places', async () => {
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    const placed: Array<{ id: string; sourceId?: string }> = [];
    const reg = new CommandRegistry();
    ensurePlannerCommandsRegistered(reg);
    const r = await reg.execute<Record<string, unknown>>('layout.place', args, { origin: 'mcp', viewer: placeViewer(placed) });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(placed).toEqual([{ id: 'conveyor-1m', sourceId: ONLINE }]);
    expect(r.ok && r.value.libraryProjectId).toBe(ONLINE);
    expect(loader.getNode(ONLINE)?.state.kind).toBe('ready');
    // A browse demand, not a stored-model dependency.
    expect(loader.getNode(ONLINE)?.modelDemand).toBeUndefined();
    loader.dispose();
  });

  it('an id the online library does not hold is refused with the same string as before, after the wait', async () => {
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    const placed: Array<{ id: string }> = [];
    const reg = new CommandRegistry();
    ensurePlannerCommandsRegistered(reg);
    const r = await reg.execute('layout.place', { ...args, catalogId: 'no-such-part' }, { origin: 'mcp', viewer: placeViewer(placed) });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toBe(noCatalogEntry('no-such-part'));
    expect(placed).toHaveLength(0);
    loader.dispose();
  });

  it('a project switch while it waits aborts the place: nothing placed, no fetch for the next project', async () => {
    const usage = deferred();
    const loader = makeLoader({ whenUsageGranted: () => usage.promise });
    loader.setProject(project('prj_one'));
    const placed: Array<{ id: string }> = [];
    const reg = new CommandRegistry();
    ensurePlannerCommandsRegistered(reg);
    const running = reg.execute('layout.place', args, { origin: 'mcp', viewer: placeViewer(placed) });
    await flush();
    expect(loader.getNode(ONLINE)?.state.kind).toBe('pending');
    loader.setProject(project('prj_two'));
    const r = await running;
    expect(r.ok).toBe(false);
    expect(!r.ok && r.kind).toBe('aborted');
    usage.resolve();
    await flush();
    expect(placed).toHaveLength(0);
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    expect(onlineFetches(fetchStub)).toBe(0);
    loader.dispose();
  });

  it('resolver-only (setting off): place is refused at once and requests nothing', async () => {
    setOnlineLibraryAppWideSetting(false);
    const loader = makeLoader();
    loader.setProject(project('prj_one'));
    const reg = new CommandRegistry();
    ensurePlannerCommandsRegistered(reg);
    const r = await reg.execute('layout.place', args, { origin: 'mcp', viewer: placeViewer([]) });
    expect(!r.ok && r.reason).toBe(noCatalogEntry('conveyor-1m'));
    expect(loader.getNode(ONLINE)?.state.kind).toBe('idle');
    loader.dispose();
  });
});
