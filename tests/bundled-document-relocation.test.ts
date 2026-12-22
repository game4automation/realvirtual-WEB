// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BundledBackend, DEMO_PROJECT_ID } from '../src/core/project/backends/bundled-backend';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { BundledRegistry } from '../src/core/project/rv-bundled-registry';
import { relocatedBundledTarget } from '../src/core/project/rv-relocated-documents';
import { resolveBundledResumeTarget } from '../src/core/project/rv-bundled-document-routing';
import { __resetOpenRecentInFlight, openRecentEntry, type OpenRecentDeps } from '../src/core/hmi/projects/open-recent-entry';
import { readRememberedSession, rememberSession } from '../src/core/project/rv-project-resume-store';
import type { RecentBackend, RecentDocumentEntry } from '../src/core/project/rv-project-recents';
import type { RvProject } from '../src/core/project/rv-project-types';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

const LASER = 'doc_laserweldingassemblystation_1n66y05';
const OWNER = 'prj_mt0v529k_mq9glv';
const PATH = 'LaserWeldingAssemblyStation.glb';
const BASE = 'https://deploy.test/';
const row = { id: LASER, name: 'Laser Welding', path: PATH };
const demoManifest: RvProject = {
  schemaVersion: 2, id: DEMO_PROJECT_ID, name: 'Demo', kind: 'demo', documents: [],
  relocated: [{ documentId: LASER, projectId: OWNER }],
};
const ownerManifest: RvProject = { schemaVersion: 2, id: OWNER, name: 'Laser Welding', documents: [row] };

function world() {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), BASE).href;
    if (url.endsWith('demo-projects.json')) return new Response(JSON.stringify({ schemaVersion: 1,
      projects: [{ code: 'laser-welding', name: 'Laser Welding', href: 'projects/laser-welding/' }] }));
    if (url.endsWith('project.json')) return new Response(JSON.stringify(
      url.includes('/projects/') ? ownerManifest : demoManifest));
    return new Response(new Uint8Array([1, 2, 3]));
  }) as typeof fetch;
  const demo = new BundledBackend({ baseUrl: BASE, basePath: 'demo-realvirtual/', fetchImpl });
  const registry = new BundledRegistry({ demo: () => demo, fetchImpl, baseHref: () => BASE, publishRoots: () => {} });
  const state = { backend: demo as ProjectBackend, project: demoManifest };
  const calls: string[] = [];
  const openedBytes: Uint8Array[] = [];
  const deps: OpenRecentDeps = {
    currentProject: () => ({ id: state.project.id, backend: state.backend.kind }),
    isLinked: () => false,
    resolveLinkedOpen: async () => ({ kind: 'missing' }),
    store: {
      getReadProvider: () => state.backend,
      getBundledRegistry: () => registry,
      openBundledProject: async id => {
        calls.push(`project:${id}`);
        await registry.ready;
        const member = registry.get(id);
        if (!member) return false;
        state.backend = member.backend;
        state.project = (await member.backend.readManifest())!;
        return true;
      },
      openWorkspaceProject: async () => false,
      openRecentProject: async () => false,
      openProjectFolder: async () => false,
    },
    modes: {
      activeMode: 'hmi', has: id => id === 'hmi', list: () => [{ id: 'hmi' }],
      setMode: () => {}, runExitGuards: async () => true,
      acquireSwitchLock: () => Symbol('switch'), releaseSwitchLock: () => {},
    },
    isDemoProject: () => state.project.kind === 'demo',
    documents: () => state.project.documents ?? [],
    openDocument: async id => {
      calls.push(`document:${id}`);
      const doc = state.project.documents!.find(d => d.id === id)!;
      openedBytes.push((await state.backend.readDocument(doc.path))!.bytes);
      // The scene funnel's resume sink records against the live owning project.
      rememberSession(state.project.id, id, 'hmi');
    },
    forgetRecent: vi.fn(), notify: vi.fn(),
  };
  return { registry, state, deps, calls, openedBytes };
}

function recent(backend: RecentBackend): RecentDocumentEntry {
  return { backend, projectId: DEMO_PROJECT_ID, documentId: LASER,
    projectName: 'Demo', documentName: 'Laser Welding', documentPath: PATH,
    openedAt: '2026-11-01T12:00:00Z', mode: 'hmi' };
}

beforeEach(() => { localStorage.clear(); __resetOpenRecentInFlight(); });
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); __resetOpenRecentInFlight(); });

describe('old demo recents and resume state', () => {
  it('opens the relocated owner before discarding a recent, with its saved resume state', async () => {
    const w = world();
    rememberSession(DEMO_PROJECT_ID, LASER, 'hmi');
    const session = readRememberedSession(DEMO_PROJECT_ID)!;
    expect(session.asset).toBe(LASER);
    expect(await openRecentEntry(recent('bundled'), w.deps, { lastMode: session.mode })).toBe('opened');
    expect(w.calls).toEqual([`project:${OWNER}`, `document:${LASER}`]);
    expect(w.deps.forgetRecent).not.toHaveBeenCalled();
    expect(w.deps.notify).not.toHaveBeenCalled();
    expect(readRememberedSession(OWNER)?.asset).toBe(LASER);
  });

  it('resolves a remembered demo document before its missing-row check', async () => {
    const w = world();
    rememberSession(DEMO_PROJECT_ID, LASER, 'hmi');
    const session = readRememberedSession(DEMO_PROJECT_ID)!;
    const { target: resume, relocated: target } = await resolveBundledResumeTarget({
      search: '', remembered: session, demoProject: true, defaultModel: 'default.glb',
    }, w.state.backend, w.registry);
    expect(resume.source).toBe('remembered');
    expect(target).toEqual({ projectId: OWNER, documentId: LASER });
    await w.deps.store.openBundledProject(target!.projectId);
    await w.deps.openDocument(target!.documentId);
    expect(w.calls).toEqual([`project:${OWNER}`, `document:${LASER}`]);
  });

  it('keeps the demo start policy when the row still belongs to the demo', async () => {
    const w = world();
    vi.spyOn(w.state.backend, 'readManifest').mockResolvedValue({ ...demoManifest, documents: [row] });
    const result = await resolveBundledResumeTarget({ search: '', demoProject: true,
      remembered: { asset: LASER, mode: 'hmi' }, defaultModel: 'default.glb',
    }, w.state.backend, w.registry);
    expect(result.relocated).toBeNull();
    expect(result.target.source).toBe('defaultModel');
  });

  it('keeps a selected project on its dashboard instead of relocating a remembered demo document', async () => {
    const w = world();
    const result = await resolveBundledResumeTarget({
      search: `?project=${DEMO_PROJECT_ID}`, demoProject: true,
      remembered: { asset: LASER, mode: 'hmi' }, defaultModel: 'foreign.glb',
    }, w.state.backend, w.registry, demoManifest);
    expect(result).toEqual({ target: { asset: null, mode: null, source: 'none' }, relocated: null });
    expect(w.calls).toEqual([]);
  });

  it('opens a local folder copy with the same project id and leaves its file untouched', async () => {
    const w = world();
    const root = new FakeDir('local-demo');
    const localManifest = { ...demoManifest, documents: [row] };
    root.seedText('project.json', JSON.stringify(localManifest));
    root.seedText(PATH, 'local edited bytes');
    const backend = new FolderBackend(asDirHandle(root), { writable: true });
    w.state.backend = backend;
    w.state.project = (await backend.readManifest())!;
    expect(await relocatedBundledTarget(backend, LASER, w.registry)).toBeNull();
    expect(await openRecentEntry(recent('folder'), w.deps)).toBe('opened');
    expect(w.calls).toEqual([`document:${LASER}`]);
    expect(new TextDecoder().decode(w.openedBytes[0])).toBe('local edited bytes');
    expect(new TextDecoder().decode((await backend.readDocument(PATH))!.bytes)).toBe('local edited bytes');
    expect(backend.writable).toBe(true);
  });

  it('keeps a foreign remote project with the same id on its own row', async () => {
    const w = world();
    const remote = new BundledBackend({ baseUrl: 'https://foreign.test/', fetchImpl: async input =>
      String(input).endsWith('project.json')
        ? new Response(JSON.stringify({ ...demoManifest, documents: [row] }))
        : new Response('foreign bytes') });
    w.state.backend = remote;
    w.state.project = (await remote.readManifest())!;
    expect(await openRecentEntry(recent('bundled'), w.deps)).toBe('opened');
    expect(w.calls).toEqual([`document:${LASER}`]);
    expect(new TextDecoder().decode(w.openedBytes[0])).toBe('foreign bytes');
  });
});
