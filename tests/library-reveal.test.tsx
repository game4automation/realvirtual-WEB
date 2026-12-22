// SPDX-License-Identifier: AGPL-3.0-only
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LayoutLibraryPanel, LIBRARY_RENDER_PAGE } from '../src/plugins/layout-planner/LayoutLibraryPanel';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { registerLibrarySourceProvider } from '../src/core/library/library-source-registry';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createLibraryCommandDescriptors, setLibraryCommandDepsForTests } from '../src/core/library/library-commands';
import { setLibraryProjectLoader } from '../src/core/library/library-project-loader';
import { getLibraryRevealSnapshot, requestLibraryReveal, subscribeLibraryReveal } from '../src/core/library/library-reveal-store';
vi.mock('../src/hooks/use-mobile-layout', async (original) => ({ ...await original<typeof import('../src/hooks/use-mobile-layout')>(), useMobileLayout: () => false }));
const backend = {};
let project: any;
let state: any;
const open = vi.fn();
const ctx: any = { viewer: { getPlugin: () => ({}), leftPanelManager: { open } } };
let impl: any;
beforeEach(async () => {
  vi.useFakeTimers();
  project = { id: 'workspace-default', libraries: [{ projectId: 'lib' }] };
  state = { kind: 'ready', project: { documents: [{ id: 'Part_A', name: 'Display name', collections: ['Robots', 'Other'] }] } };
  setLibraryCommandDepsForTests({ project: { getProject: () => project, getBackend: () => backend } } as any);
  setLibraryProjectLoader({ getNode: () => ({ state }), dispose: () => {} } as any);
  impl = await createLibraryCommandDescriptors().find(d => d.id === 'library.reveal')!.impl();
  open.mockClear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); setLibraryCommandDepsForTests(null); setLibraryProjectLoader(null); });
it('refuses unknown and unattached bundled libraries and absent planner', () => {
  expect(impl.enabled(ctx, { projectId: 'other' }).reason).toContain('not a library');
  expect(impl.enabled(ctx, { projectId: 'prj_realvirtual_library' }).reason).toContain('not a library');
  expect(impl.enabled({ viewer: { getPlugin: () => undefined } }, { projectId: 'lib' }).reason).toContain('Planner not available');
});
it('uses the exact manifest id and first collection; opens the panel', async () => {
  await expect(impl.run(ctx, { projectId: 'lib', documentId: 'Display name' })).rejects.toThrow('not found');
  await impl.run(ctx, { projectId: 'lib', documentId: 'Part_A' });
  expect(getLibraryRevealSnapshot()).toMatchObject({ projectId: 'lib', documentId: 'Part_A', collection: 'Robots' });
  expect(open).toHaveBeenCalledWith('layout-planner', 360, 'right');
});
it('publishes a fresh token on identical requests', () => {
  const listener = vi.fn(); const off = subscribeLibraryReveal(listener);
  const a = requestLibraryReveal({ projectId: 'lib' });
  const b = requestLibraryReveal({ projectId: 'lib' });
  expect(b.token).toBeGreaterThan(a.token); expect(listener).toHaveBeenCalledTimes(2); off();
});
it('waits for pending manifest before checking ids', async () => {
  const ready = state; state = { kind: 'pending' };
  const result = impl.run(ctx, { projectId: 'lib', documentId: 'Part_A' });
  expect(open).not.toHaveBeenCalled(); state = ready;
  await vi.advanceTimersByTimeAsync(25); await result;
  expect(open).toHaveBeenCalledOnce();
});
it('reports loader failure without claiming a missing part', async () => {
  state = { kind: 'error', reason: 'network' };
  await expect(impl.run(ctx, { projectId: 'lib', documentId: 'Part_A' })).rejects.toThrow('could not be loaded');
});
it('bounds pending loads to 15 seconds', async () => {
  state = { kind: 'pending' };
  const assertion = expect(impl.run(ctx, { projectId: 'lib' })).rejects.toThrow('could not be loaded');
  await vi.advanceTimersByTimeAsync(15000); await assertion;
});
it('aborts on project switch', async () => {
  state = { kind: 'pending' };
  const assertion = expect(impl.run(ctx, { projectId: 'lib' })).rejects.toThrow('cancelled');
  project = { id: 'other', libraries: [] };
  await vi.advanceTimersByTimeAsync(25); await assertion; expect(open).not.toHaveBeenCalled();
});

it('reveals a card beyond the first page, clears search, selects its collection, and repeats', async () => {
  vi.useRealTimers();
  const entries = Array.from({ length: LIBRARY_RENDER_PAGE + 5 }, (_, i) => ({
    id: `part-${i}`, documentId: `part-${i}`, name: `Part ${i}`, category: 'robot', collections: ['Robots'], virtual: true,
  }));
  const off = registerLibrarySourceProvider({ id: 'library-projects',
    listSources: () => [{ id: 'lib', label: 'Test library', kind: 'project', writable: false, loaded: true,
      direct: true, state: 'ready', listEntries: () => entries, getEntry: (id: string) => entries.find(e => e.id === id) ?? null,
      resolveAsset: async () => ({ url: '' }) } as any], subscribe: () => () => {},
  });
  const lpm = new LeftPanelManager();
  lpm.open('layout-planner', 360, 'right');
  const snapshot = { activeTabUrl: null, placed: [], placementMode: null, preparingEntryIds: [] };
  const plugin = { store: { subscribe: () => () => {}, getSnapshot: () => snapshot, setActiveTab: () => {} } };
  const viewer = { ...ctx.viewer, getPlugin: (id: string) => id === 'layout-planner' ? plugin : undefined, leftPanelManager: lpm };
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
  try {
    render(<RVViewerProvider value={viewer as any}><LayoutLibraryPanel /></RVViewerProvider>);
    fireEvent.change(screen.getByPlaceholderText('Search...'), { target: { value: 'no matches' } });
    const request = { projectId: 'lib', documentId: `part-${entries.length - 1}`, collection: 'Robots' };
    act(() => { requestLibraryReveal(request); });
    await waitFor(() => expect(document.querySelector('[data-library-revealed="true"]')).not.toBeNull());
    expect((screen.getByPlaceholderText('Search...') as HTMLInputElement).value).toBe('');
    expect(screen.getByText(`Part ${entries.length - 1}`)).toBeTruthy();
    expect(scroll).toHaveBeenCalledWith({ block: 'center' });
    const calls = scroll.mock.calls.length;
    act(() => { requestLibraryReveal(request); });
    await waitFor(() => expect(scroll.mock.calls.length).toBeGreaterThan(calls));
  } finally { off(); scroll.mockRestore(); }
});


it('reveals an offered app-wide source from idle and cancels when the offer ends', async () => {
  const { ONLINE_LIBRARY_APP_WIDE_GATE, ONLINE_LIBRARY_APP_WIDE_KEY, setOnlineLibraryAppWideSetting } = await import('../src/core/library/library-online-app-wide');
  const id = 'prj_realvirtual_hosted_library';
  vi.stubGlobal('__RV_RELEASED_GATES__', [ONLINE_LIBRARY_APP_WIDE_GATE]);
  localStorage.removeItem(ONLINE_LIBRARY_APP_WIDE_KEY);
  project.libraries = [];
  const ready = state;
  state = { kind: 'idle' };
  const ensureLoaded = vi.fn(() => { state = { kind: 'pending' }; });
  setLibraryProjectLoader({ getNode: () => ({ state, appWide: true }), dispose: () => {} } as any);
  const off = registerLibrarySourceProvider({ id: 'library-projects', listSources: () => [{ id, ensureLoaded } as any], subscribe: () => () => {} });
  try {
    expect(impl.enabled(ctx, { projectId: id })).toBe(true);
    const result = impl.run(ctx, { projectId: id });
    expect(ensureLoaded).toHaveBeenCalledWith('browse');
    expect(open).not.toHaveBeenCalled();
    state = ready;
    await vi.advanceTimersByTimeAsync(25); await result;
    expect(open).toHaveBeenCalledOnce();
    setOnlineLibraryAppWideSetting(false);
    expect(impl.enabled(ctx, { projectId: id }).reason).toContain('not a library');
  } finally { off(); localStorage.removeItem(ONLINE_LIBRARY_APP_WIDE_KEY); vi.unstubAllGlobals(); }
});

it('exposes the browser library setting in Model and applies it live', async () => {
  vi.useRealTimers();
  const { default: DocumentSettingsTab } = await import('../src/core/hmi/settings/DocumentSettingsTab');
  const policy = await import('../src/core/library/library-online-app-wide');
  vi.stubGlobal('__RV_RELEASED_GATES__', [policy.ONLINE_LIBRARY_APP_WIDE_GATE]);
  localStorage.removeItem(policy.ONLINE_LIBRARY_APP_WIDE_KEY);
  const { LibraryProjectLoader } = await import('../src/core/library/library-project-loader');
  const { createLibraryBackendFactory } = await import('../src/core/library/library-project-backends');
  const loader = new LibraryProjectLoader({ factory: createLibraryBackendFactory(), builtinBaseUrl: () => null, appWideMode: policy.onlineLibraryAppWideMode });
  loader.setProject({ id: 'plant', documents: [] } as any);
  const changed = vi.fn(() => loader.refreshAppWide()); const off = policy.subscribeOnlineLibraryAppWide(changed);
  const viewer = { currentModelRoot: null, documentOpenId: 1, on: () => () => {} };
  try {
    render(<RVViewerProvider value={viewer as any}><DocumentSettingsTab /></RVViewerProvider>);
    const toggle = screen.getByRole('switch', { name: 'Online library in every project' });
    expect(policy.onlineLibraryAppWideMode()).toBe('offered');
    fireEvent.click(toggle);
    expect(policy.onlineLibraryAppWideMode()).toBe('resolver-only');
    expect(changed).toHaveBeenCalledOnce();
    expect(loader.getNode('prj_realvirtual_hosted_library')?.placeable).toBe(false);
    fireEvent.click(toggle);
    expect(policy.onlineLibraryAppWideMode()).toBe('offered');
    const { FIXED_SETTINGS_SEARCH } = await import('../src/core/hmi/settings/settings-search-index');
    expect(FIXED_SETTINGS_SEARCH.document.some(entry => entry.anchor === 'document-libraries' && entry.keywords?.includes('online library'))).toBe(true);
  } finally { off(); loader.dispose(); cleanup(); localStorage.removeItem(policy.ONLINE_LIBRARY_APP_WIDE_KEY); vi.unstubAllGlobals(); }
});
