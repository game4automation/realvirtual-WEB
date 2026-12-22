// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, vi, beforeEach } from 'vitest';
const h = vi.hoisted(() => ({ guard: vi.fn(), execute: vi.fn(), fetch: vi.fn(), toast: vi.fn(), backend: { kind: 'browser' }, project: { id: 'workspace-default', documents: [], libraries: [] }, linkProject: null as string | null }));
vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => ({ subscribe: () => () => {}, guardPlannerArrival: h.guard, getBackend: () => h.backend, getProject: () => h.project }) }));
vi.mock('../src/core/project/rv-document-link-project', () => ({ documentLinkProjectId: () => h.linkProject }));
vi.mock('../src/core/hmi/rv-command-registry', () => ({ commandRegistry: { execute: h.execute } }));
vi.mock('../src/core/hmi/document-commands', () => ({ ensureDocumentCommandsRegistered: () => {} }));
vi.mock('../src/core/library/library-commands', () => ({ ensureLibraryCommandsRegistered: () => {} }));
vi.mock('../src/core/hmi/camera-commands', () => ({ ensureCameraCommandsRegistered: () => {} }));
vi.mock('../src/core/library/hosted-library-index', () => ({ fetchHostedLibraryIndex: h.fetch, HOSTED_LIBRARY_BASE_URL: 'https://library.realvirtual.io/' }));
vi.mock('../src/core/hmi/instruction-store', () => ({ showInstruction: h.toast }));
import { REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF as ONLINE } from '../src/core/project/rv-project-types';
import { ONLINE_LIBRARY_APP_WIDE_GATE, ONLINE_LIBRARY_APP_WIDE_KEY } from '../src/core/library/library-online-app-wide';
import { applyPlannerEntryArrival } from '../src/core/entry/planner-entry-arrival';
import type { RVViewer } from '../src/core/rv-viewer';
describe('planner arrival', () => {
  beforeEach(() => { vi.clearAllMocks(); h.guard.mockResolvedValue(true); h.execute.mockResolvedValue({ ok: true, value: { documentId: 'fresh', openId: 0 } }); history.replaceState({}, '', '/?entry=planner'); });
  const viewer = () => ({ documentOpenId: 0 }) as RVViewer;
  it('guards before fetch or write and cancellation writes nothing', async () => {
    h.guard.mockResolvedValue(false);
    await applyPlannerEntryArrival(viewer(), { library: 'known', invalid: [] });
    expect(h.execute).not.toHaveBeenCalled(); expect(h.fetch).not.toHaveBeenCalled();
    expect(h.toast.mock.calls[0][0].text).toContain('Could not create');
  });
  it('creates once and consumes the entry URL before reveal', async () => {
    const v = viewer();
    await applyPlannerEntryArrival(v, { invalid: [] });
    await applyPlannerEntryArrival(v, { invalid: [] });
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.execute.mock.calls[0][1].mintId).toBe(true);
    expect(location.search).toBe('?doc=fresh&mode=planner');
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it('plan-2589: the new document link names its project when the page may name one', async () => {
    h.linkProject = 'workspace-default';
    try {
      await applyPlannerEntryArrival(viewer(), { invalid: [] });
      expect(location.search).toBe('?doc=fresh&mode=planner&project=workspace-default');
    } finally { h.linkProject = null; }
  });
  it('supersession during create leaves the created document but no URL or library effects', async () => {
    const v = viewer();
    const exists: string[] = [];
    h.fetch.mockResolvedValue({ libraries: [{ slug: 'known', projectId: 'lib', name: 'Known' }] });
    h.execute.mockImplementationOnce(async () => {
      exists.push('fresh');
      (v as unknown as { documentOpenId: number }).documentOpenId++;
      return { ok: true, value: { documentId: 'fresh', opened: false } };
    });
    await applyPlannerEntryArrival(v, { library: 'known', invalid: [] });
    expect(exists).toEqual(['fresh']);
    expect(location.search).toBe('?entry=planner');
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.toast).not.toHaveBeenCalled();
  });
  it('unknown libraries never attach', async () => {
    h.fetch.mockResolvedValue({ libraries: [] });
    await applyPlannerEntryArrival(viewer(), { library: 'unknown', invalid: [] });
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.toast.mock.calls[0][0].text).toContain('not available here');
  });
  const LIBRARY = { libraries: [{ slug: 'known', projectId: 'lib', name: 'Known' }] };
  const CREATED = { ok: true, value: { documentId: 'fresh', openId: 0 } };
  const ids = () => h.execute.mock.calls.map(call => call[0]);
  const byId = (results: Record<string, unknown>) => async (id: string) => results[id] ?? { ok: true, value: {} };
  const placingViewer = () => ({ documentOpenId: 0,
    getPlugin: () => ({ getPlacedRootById: (id: string) => (id === 'p1' ? { name: 'Roller' } : null) }),
    registry: { getPathForNode: () => 'Layout/Roller' } }) as unknown as RVViewer;
  it('a part link places exactly that part once at the origin of the new document and frames it', async () => {
    h.fetch.mockResolvedValue(LIBRARY);
    h.execute.mockImplementation(byId({ 'document.create': CREATED, 'layout.place': { ok: true, value: { id: 'p1' } } }));
    await applyPlannerEntryArrival(placingViewer(), { library: 'known', part: 'roller', invalid: [] });
    expect(ids()).toEqual(['document.create', 'library.attach', 'library.reveal', 'layout.place', 'camera.fit']);
    const place = h.execute.mock.calls.find(call => call[0] === 'layout.place')!;
    // plan-2592 K4: no `y` — the part's default height (WebPivot.MountHeight) applies.
    expect(place[1]).toEqual({ catalogId: 'roller', x: 0, z: 0, libraryProjectId: 'lib' });
    expect('y' in place[1]).toBe(false);
    expect(place[2].origin).toBe('ui');
    expect(h.execute.mock.calls.find(call => call[0] === 'camera.fit')![1]).toEqual({ paths: ['Layout/Roller'] });
    expect(h.toast).not.toHaveBeenCalled();
  });
  it('a library link without a part places nothing', async () => {
    h.fetch.mockResolvedValue(LIBRARY);
    h.execute.mockImplementation(byId({ 'document.create': CREATED }));
    await applyPlannerEntryArrival(placingViewer(), { library: 'known', invalid: [] });
    expect(ids()).toEqual(['document.create', 'library.attach', 'library.reveal']);
  });
  it('an unknown part keeps its toast and places nothing', async () => {
    h.fetch.mockResolvedValue(LIBRARY);
    let reveals = 0;
    h.execute.mockImplementation(async (id: string) => {
      if (id === 'document.create') return CREATED;
      if (id === 'library.reveal' && reveals++ === 0) return { ok: false, reason: 'Part "nope" was not found in library "lib".' };
      return { ok: true, value: {} };
    });
    await applyPlannerEntryArrival(placingViewer(), { library: 'known', part: 'nope', invalid: [] });
    expect(ids()).not.toContain('layout.place');
    expect(ids()).not.toContain('camera.fit');
    expect(h.toast.mock.calls[0][0].text).toContain('was not found in Known');
  });
  it('a refused placement is named and not framed', async () => {
    h.fetch.mockResolvedValue(LIBRARY);
    h.execute.mockImplementation(byId({ 'document.create': CREATED, 'layout.place': { ok: false, reason: 'No catalog entry "roller".' } }));
    await applyPlannerEntryArrival(placingViewer(), { library: 'known', part: 'roller', invalid: [] });
    expect(ids()).not.toContain('camera.fit');
    expect(h.toast.mock.calls[0][0].text).toContain('could not be placed');
  });
  it.each([true, false])('online arrival offered=%s: reveal and placement preserve qualification', async offered => {
    vi.stubGlobal('__RV_RELEASED_GATES__', offered ? [ONLINE_LIBRARY_APP_WIDE_GATE] : []);
    localStorage.removeItem(ONLINE_LIBRARY_APP_WIDE_KEY);
    h.fetch.mockResolvedValue({ libraries: [{ slug: 'realvirtual', projectId: ONLINE, name: 'Online' }] });
    h.execute.mockImplementation(byId({ 'document.create': CREATED }));
    try {
      await applyPlannerEntryArrival(placingViewer(), { library: 'realvirtual', part: 'part', invalid: [] });
      expect(ids().includes('library.attach')).toBe(!offered);
      expect(ids()).toContain('library.reveal');
      expect(h.execute.mock.calls.find(call => call[0] === 'layout.place')![1]).toMatchObject({ libraryProjectId: ONLINE });
    } finally { vi.unstubAllGlobals(); localStorage.removeItem(ONLINE_LIBRARY_APP_WIDE_KEY); }
  });

});
