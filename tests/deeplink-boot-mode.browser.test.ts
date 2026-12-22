// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RvProject } from '../src/core/project/rv-project-types';
import { applyStartModel, openDeepLinkDocument } from '../src/boot/boot-start-model';
import { StorageNoticeBanner } from '../src/core/hmi/StorageNoticeBanner';
import { SaveDialogsPlugin } from '../src/core/hmi/scene/SaveDialogs';
import { SlotRenderer } from '../src/core/hmi/HMIShell';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { clearSceneSyncNotices, reportForeignEditorDraft, onSceneSyncEvent, type SceneSyncEvent } from '../src/core/hmi/scene/rv-scene-live-sync';
import { setDocumentMode, forgetDocumentModesOfProject } from '../src/core/project/rv-document-mode-store';
import { setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { writeDocumentAlias, clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { clearDocumentDraft, shelveDocumentDraft } from '../src/core/ops/rv-document-drafts';
import { resolveBootMode } from '../src/core/rv-boot-mode';
import { documentBase } from '../src/core/editor/active-asset-store';
import { __clearDraftStoresForTests, peekAllDocumentDrafts, saveDocumentDraft } from '../src/core/ops/rv-document-drafts';
import { trackEditorLifecycle } from '../src/core/editor/rv-editor-lifecycle';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import { peekPendingAssetOpen, takePendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';

const projectState = vi.hoisted(() => ({ project: { schemaVersion: 2 as const, id: 'plan-2640', name: 'Deep link',
  documents: [{ id: 'doc-a', name: 'A', path: 'a.glb' }] } as RvProject }));
vi.mock('@rv-private/custom/hmi-entry', () => ({ initHMI: vi.fn() }));
vi.mock('../src/core/library/library-store-singleton', () => ({ getLibraryStore: () => ({ applyProjectLibraries: async () => {} }) }));
vi.mock('../src/core/project/project-store', async original => ({
  ...await original<typeof import('../src/core/project/project-store')>(),
  getProjectStore: () => ({ getProject: () => projectState.project, getBackend: () => ({ kind: 'browser' }), hydrateProjectScenes: async () => {}, getReadProvider: () => null, getBundledRegistry: () => null }),
}));

let root: Root | null = null;
let container: HTMLDivElement;
let savedMode: string | null;
let savedUrl: string;
beforeEach(async () => {
  savedUrl = window.location.href;
  setDraftScope(null);
  clearAllDocumentAliases();
  projectState.project.settings = undefined;
  savedMode = localStorage.getItem('rv-active-mode');
  localStorage.setItem('rv-active-mode', 'editor');
  clearSceneSyncNotices();
  takePendingAssetOpen();
  await __clearDraftStoresForTests();
  await forgetDocumentModesOfProject('browser', projectState.project.id);
  container = document.createElement('div');
  document.body.appendChild(container);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  window.history.replaceState({}, '', savedUrl);
  setDraftScope(null);
  clearAllDocumentAliases();
  clearSceneSyncNotices();
  takePendingAssetOpen();
  await __clearDraftStoresForTests();
  await forgetDocumentModesOfProject('browser', projectState.project.id);
  if (savedMode === null) localStorage.removeItem('rv-active-mode');
  else localStorage.setItem('rv-active-mode', savedMode);
});

function bootContext() {
  const ensureForMode = vi.fn(async () => {});
  let openedBase: ReturnType<typeof documentBase> | null = null;
  const openDocument = vi.fn(async (id: string, opts?: { name?: string }) => {
    const row = projectState.project.documents?.find(row => row.id === id);
    openedBase = documentBase(id, opts?.name ?? row?.name ?? id, row?.path ?? '');
  });
  const modes = { has: (id: string) => ['planner', 'hmi', 'editor'].includes(id),
    lockedMode: null, setMode: vi.fn(),
    peekRestoreTarget: () => localStorage.getItem('rv-active-mode') ?? 'hmi' };
  const ctx = { viewer: { modes, features: { ensureForMode }, whenSceneReady: async () => {} },
    sceneStore: { openDocument, documentIdentity: () => openedBase, livingDocument: () => null },
    libraryProjectLoader: { getNodes: () => [] }, resumeBootMode: null as string | null };
  return { ctx, modes, ensureForMode, openDocument };
}
function fullBootContext(params: URLSearchParams) {
  const harness = bootContext();
  const ctx = Object.assign(harness.ctx, {
    runtime: { params, guardHeavyRestore: async () => true, hideLoadingOverlay: vi.fn(), showLoadingError: vi.fn(), LS_KEY_MODEL: 'rv-last-model' },
    appConfig: {}, shareBootParams: params, entries: [], connectEmbedEnabled: false,
    firebaseDemoName: null, urlGlb: null, servedProjectUrl: null as string | null, servedFromQuery: false,
    servedProjectManifestOk: true,
    librarySignatureOf: () => '', libraryProjectLoader: { getNodes: () => [], setProject() {} },
    hostedStartMode: null, publishedBootMode: null,
  });
  return { ...harness, ctx };
}
const target = (ctx: { resumeBootMode: string | null }, modes: ReturnType<typeof bootContext>['modes'], url: string | null = null) =>
  resolveBootMode({ locked: null, url, hostedStart: null, published: null, resume: ctx.resumeBootMode }, modes);

describe('plan-2640 document-link boot (real IndexedDB and notice DOM)', () => {
  it.each([true, false])('9.15 the notice Open button uses the guarded exact-root handoff (accepted=%s)', async accepted => {
    const resumeDraft = { projectId: projectState.project.id, rootDocumentId: 'session-b' };
    const base = documentBase('doc-b', 'B', 'b.glb');
    await saveDocumentDraft({ frame: { ...resumeDraft, occurrence: '' }, shell: { id: 'session-b', name: 'B', base, createdAt: 1 }, ops: [], savedAt: 1 });
    reportForeignEditorDraft({ ...resumeDraft, base, name: 'B' });
    let activeMode = 'editor';
    const modes = { get activeMode() { return activeMode; }, list: () => [{ id: 'hmi' }, { id: 'editor' }],
      requestMode: vi.fn(async (id: string) => {
        if (!accepted) return false;
        activeMode = id;
        return true;
      }) };
    await act(async () => {
      root = createRoot(container);
      root.render(createElement(RVViewerProvider, { value: { modes } as unknown as RVViewer }, createElement(StorageNoticeBanner)));
    });
    const open = [...container.querySelectorAll('button')].find(button => button.textContent === 'Open')!;
    expect(open).toBeDefined();
    await act(async () => open.click());
    await vi.waitFor(() => expect(modes.requestMode).toHaveBeenCalledTimes(accepted ? 2 : 1));
    expect(container.textContent).toContain('Your changes to "B" are kept and have not been opened.');
    if (accepted) expect(peekPendingAssetOpen()).toMatchObject({ ...base, resumeDraft });
    else {
      expect(peekPendingAssetOpen()).toBeNull();
      expect(activeMode).toBe('editor');
    }
  });

  it.each(['before', 'after'] as const)('9.6/9.7 shows foreign B with the banner mounted %s boot, without loading the editor', async mount => {
    await setDocumentMode('browser', projectState.project.id, 'doc-a', 'planner');
    await saveDocumentDraft({ frame: { projectId: projectState.project.id, rootDocumentId: 'session-b', occurrence: '' },
      shell: { id: 'session-b', name: 'B', base: documentBase('doc-b', 'B', 'b.glb'), createdAt: 1 },
      ops: [], savedAt: 1 });
    const before = await peekAllDocumentDrafts();
    const params = new URLSearchParams(`project=${projectState.project.id}&doc=doc-a`);
    window.history.replaceState({}, '', `?${params}`);
    const { ctx, modes, ensureForMode, openDocument } = fullBootContext(params);
    const uiRegistry = new UIPluginRegistry();
    uiRegistry.register(new SaveDialogsPlugin());
    const viewer = { ...ctx.viewer, uiRegistry } as unknown as RVViewer;
    const events: SceneSyncEvent[] = [];
    const stop = onSceneSyncEvent(event => events.push(event));
    const mountBanner = () => act(async () => {
      root = createRoot(container);
      root.render(createElement(RVViewerProvider, { value: viewer }, createElement(SlotRenderer, { slot: 'overlay' })));
    });
    if (mount === 'before') await mountBanner();
    // Ensure the late subscriber exercises replay, not just live event delivery.
    try {
      await act(async () => {
        await applyStartModel(ctx as never);
        await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
          type: 'notice', notice: expect.objectContaining({ kind: 'foreign-editor-draft' }),
        })));
      });
    } finally { stop(); }
    expect(target(ctx, modes)).toEqual({ mode: 'planner', source: 'resume' });
    expect(openDocument).toHaveBeenCalledWith('doc-a', expect.objectContaining({ modeDecidedByCaller: true }));
    if (mount === 'after') await mountBanner();
    await vi.waitFor(() => expect(container.textContent).toContain('The link opened "A". Your changes to "B" are kept and have not been opened.'));
    expect([...container.querySelectorAll('button')].map(b => b.textContent)).toContain('Open');
    expect([...container.querySelectorAll('button')].map(b => b.textContent)).not.toContain('Discard');
    expect(ensureForMode).toHaveBeenCalledExactlyOnceWith('planner');
    expect(modes.setMode).toHaveBeenCalledExactlyOnceWith('planner', { entryAdmission: false });
    expect(await peekAllDocumentDrafts()).toEqual(before);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click());
    // Dismissal loads rv-scene-sync-dismiss lazily (plan-2803, bundle budget), so the notice goes a tick after the click.
    await vi.waitFor(() => expect(container.textContent).not.toContain('Your changes to "B" are kept and have not been opened.'));
    expect(await peekAllDocumentDrafts()).toEqual(before);
  });

  it('9.9 an explicit mode wins over the document; an absent last mode retains global restore', async () => {
    const { ctx, modes } = bootContext();
    await setDocumentMode('browser', projectState.project.id, 'doc-a', 'planner');
    await openDeepLinkDocument(ctx as never, 'doc-a', projectState.project);
    expect(target(ctx, modes, 'hmi')).toEqual({ mode: 'hmi', source: 'url' });
    await forgetDocumentModesOfProject('browser', projectState.project.id);
    await openDeepLinkDocument(ctx as never, 'doc-a', projectState.project);
    expect(target(ctx, modes)).toEqual({ mode: 'editor', source: 'restore' });
  });
});

it('disables Open for the entire pending activation and ignores a double click', async () => {
  const resumeDraft = { projectId: projectState.project.id, rootDocumentId: 'session-b' };
  const base = documentBase('doc-b', 'B', 'b.glb');
  await saveDocumentDraft({ frame: { ...resumeDraft, occurrence: '' }, shell: { id: 'session-b', name: 'B', base, createdAt: 1 }, ops: [], savedAt: 1 });
  reportForeignEditorDraft({ ...resumeDraft, base, name: 'B' });
  let finish!: () => void;
  const activation = new Promise<void>(resolve => { finish = resolve; });
  const modes = { activeMode: 'hmi', requestMode: vi.fn(async () => { trackEditorLifecycle(activation); return true; }) };
  await act(async () => {
    root = createRoot(container);
    root.render(createElement(RVViewerProvider, { value: { modes } as unknown as RVViewer }, createElement(StorageNoticeBanner)));
  });
  const open = [...container.querySelectorAll('button')].find(button => button.textContent === 'Open')!;
  await act(async () => { open.click(); open.click(); });
  await vi.waitFor(() => expect(modes.requestMode).toHaveBeenCalledOnce());
  expect(open.disabled).toBe(true);
  const owned = peekPendingAssetOpen();
  expect(owned).toMatchObject({ ...base, resumeDraft });
  await act(async () => { finish(); });
  await vi.waitFor(() => expect(open.disabled).toBe(false));
  expect(peekPendingAssetOpen()).toBe(owned);
});

it.each(['project', 'clear', 'shelve'] as const)('withdraws a stale offer globally on %s and keeps it gone after remount', async action => {
  setDraftScope(projectState.project.id);
  const frame = { projectId: projectState.project.id, rootDocumentId: 'session-b', occurrence: '' };
  const base = documentBase('doc-b', 'B', 'b.glb');
  await saveDocumentDraft({ frame, shell: { id: 'session-b', name: 'B', base, createdAt: 1 }, ops: [], savedAt: 1 });
  reportForeignEditorDraft({ ...frame, base, name: 'B' });
  await act(async () => { root = createRoot(container); root.render(createElement(StorageNoticeBanner)); });
  expect(container.textContent).toContain('Your changes to "B"');
  await act(async () => {
    if (action === 'project') setDraftScope('next-project');
    else if (action === 'clear') await clearDocumentDraft(frame);
    else await shelveDocumentDraft((await peekAllDocumentDrafts())[0]);
  });
  expect(container.textContent).not.toContain('Your changes to "B"');
  await act(async () => { root!.unmount(); root = createRoot(container); root.render(createElement(StorageNoticeBanner)); });
  expect(container.textContent).not.toContain('Your changes to "B"');
  const replay: unknown[] = [];
  const stop = onSceneSyncEvent(e => replay.push(e)); stop();
  expect(replay).toEqual([]);
});

it('reads the row and its stored mode after alias resolution', async () => {
  writeDocumentAlias('scn-old', 'doc-a');
  await setDocumentMode('browser', projectState.project.id, 'doc-a', 'planner');
  const { ctx, openDocument } = bootContext();
  await openDeepLinkDocument(ctx as never, 'scn-old', projectState.project);
  expect(openDocument).toHaveBeenCalledExactlyOnceWith('doc-a', expect.objectContaining({ modeDecidedByCaller: true }));
  expect(ctx.resumeBootMode).toBe('planner');
});

it.each(['start', 'appliance', 'default'] as const)('uses resume intent for a %s boot without a document URL', async kind => {
  projectState.project.settings = kind === 'start'
    ? { start: { document: 'doc-a', mode: 'hmi' } } : { defaultModel: 'doc-a' };
  const params = new URLSearchParams();
  window.history.replaceState({}, '', window.location.pathname);
  const { ctx, modes, openDocument } = fullBootContext(params);
  if (kind !== 'default') ctx.servedProjectUrl = '/test-project/';
  if (kind === 'start') Object.assign(ctx.appConfig, { hostedDeploy: true });
  if (kind === 'appliance') Object.assign(modes, { lockedMode: 'hmi' });
  await applyStartModel(ctx as never);
  expect(openDocument).toHaveBeenCalledWith('doc-a', expect.objectContaining({ intent: 'resume' }));
  expect(ctx.runtime.showLoadingError).not.toHaveBeenCalled();
});
