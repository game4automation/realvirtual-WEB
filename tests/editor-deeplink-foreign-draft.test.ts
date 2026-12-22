// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetEditorPlugin } from '@rv-private/plugins/asset-editor/index';
import { resolveOpenPlan } from '@rv-private/plugins/asset-editor/editor-document-open';
import { setPendingAssetOpen, takePendingAssetOpen, peekPendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';
import { getPendingDialog, subscribeEditorDialogs } from '@rv-private/plugins/asset-editor/editor-dialog-store';
import { clearLastEditedAsset } from '@rv-private/plugins/asset-editor/last-edited-asset-store';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { requestAssetEditorOpen } from '../src/core/editor/rv-open-asset-editor';
import { chooseRecoveryRoot, inventoryEditorDrafts } from '../src/core/editor/rv-editor-draft-recovery';
import * as drafts from '../src/core/ops/rv-document-drafts';
import { resolveSwitchChoice } from '../src/core/ops/rv-switch-choice';
import type { ProjectDirtyDocument } from '../src/core/project/project-store';
import { clearSceneSyncNotices, reportForeignEditorDraft, onSceneSyncEvent, type SceneSyncEvent } from '../src/core/hmi/scene/rv-scene-live-sync';
import type { AssetDraft } from '../src/core/editor/rv-asset-draft-storage';
import { AssetDocument, type AssetBase } from '../src/core/editor/rv-asset-document';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import * as saveFlow from '@rv-private/plugins/asset-editor/save-flow';
import { getProjectsDashboardSnapshot, closeProjectsDashboard } from '../src/core/hmi/projects/projects-dashboard-store';
import { getOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { ModeManager } from '../src/core/rv-mode-manager';
import { getPendingSaveDialog, subscribeSaveDialogs } from '../src/core/hmi/scene/save-dialog-store';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';

type OpenSceneStore = Pick<SceneStore, 'documentOpenIntent' | 'documentIdentity' | 'livingDocument'
  | 'projectionSuspended' | 'returnOwed' | 'replaceLockOwner' | 'beginProjectionHandover' | 'endProjectionHandover'>;
const scene = vi.hoisted(() => ({ store: null as OpenSceneStore | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => scene.store }));
// Browser ESM namespaces are sealed. Wrap the exports at module creation;
// keep the real IndexedDB implementation and observe calls through vi.fn.
vi.mock('../src/core/ops/rv-document-drafts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/ops/rv-document-drafts')>();
  return { ...actual, clearDocumentDraft: vi.fn(actual.clearDocumentDraft),
    shelveDocumentDraft: vi.fn(actual.shelveDocumentDraft), peekAllDocumentDrafts: vi.fn(actual.peekAllDocumentDrafts) };
});
vi.mock('@rv-private/plugins/asset-editor/save-flow', async importOriginal => {
  const actual = await importOriginal<typeof import('@rv-private/plugins/asset-editor/save-flow')>();
  return { ...actual, runSaveFlow: vi.fn(actual.runSaveFlow) };
});

const A = documentBase('doc-a', 'A', 'a.glb');
const B = documentBase('doc-b', 'B', 'b.glb');
const rootB = { projectId: null, rootDocumentId: 'session-b' };
const events: SceneSyncEvent[] = [];
let off: () => void;
let previousMode: string | null;

/** No living projection here; real shared handovers have their own suites. */
function fakeSceneStore(identity: AssetBase | null = A, intent: 'explicit' | 'resume' = 'explicit'): OpenSceneStore {
  return {
    documentOpenIntent: () => intent, documentIdentity: () => identity, livingDocument: () => null,
    projectionSuspended: false, returnOwed: false, replaceLockOwner: null,
    beginProjectionHandover: vi.fn<SceneStore['beginProjectionHandover']>(() => null),
    endProjectionHandover: vi.fn<SceneStore['endProjectionHandover']>(),
  };
}

/** Real activation and recovery selection; rendering and replay execution have their own suites. */
function activationHarness(plugin: AssetEditorPlugin) {
  const viewer = { scene: new Scene(), registry: new NodeRegistry(), modes: { activeMode: 'editor', list: () => [{ id: 'hmi' }, { id: 'editor' }], setMode: vi.fn() },
    checkSingleModelRoot: () => 1, markRenderDirty() {}, markShadowsDirty() {},
    loadModel: vi.fn(async () => {}), emit() {}, on: () => () => {} } as unknown as RVViewer;
  plugin.viewer = viewer;
  const body = plugin as unknown as {
    _activateInner(v: RVViewer, epoch: number, t0: number, overlayAt: number, previousMode: string | null): Promise<void>;
    _finishActivation(v: RVViewer, doc: AssetDocument): void;
    _exitGuard(): Promise<boolean>;
    _dirtyDocuments(): ProjectDirtyDocument[];
  };
  vi.spyOn(plugin, '_loadBase').mockResolvedValue(undefined);
  vi.spyOn(plugin.recovery, 'replayDraft').mockImplementation(async (_v, _epoch, doc) => doc);
  vi.spyOn(body, '_finishActivation').mockImplementation((_v, doc) => { plugin.doc = doc; });
  return { viewer, body, load: vi.mocked(plugin._loadBase), replay: vi.mocked(plugin.recovery.replayDraft), finish: vi.mocked(body._finishActivation), open: () => body._activateInner(viewer, plugin._activationEpoch, 0, 0, 'hmi') };
}

async function seed(rootDocumentId = 'session-b', base = B, savedAt = 20, occurrence = '', unreadable = false) {
  await drafts.saveDocumentDraft({
    frame: { projectId: null, rootDocumentId, occurrence },
    shell: { id: rootDocumentId, name: 'name' in base ? base.name : 'Draft', base, createdAt: 1 },
    ops: [{ id: `${rootDocumentId}-${occurrence}`, kind: unreadable ? 'futureEdit' : 'setField',
      nodePath: '#box', componentType: 'Drive', fieldName: 'TargetSpeed', value: 2, prev: 1 }] as unknown as AssetDraft['ops'],
    savedAt,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(drafts.peekAllDocumentDrafts).mockReset();
  vi.mocked(saveFlow.runSaveFlow).mockReset();
  previousMode = localStorage.getItem('rv-active-mode');
  await drafts.__clearDraftStoresForTests();
  clearSceneSyncNotices();
  clearLastEditedAsset();
  takePendingAssetOpen();
  setOpenDocumentBase(A);
  scene.store = fakeSceneStore();
  events.length = 0;
  off = onSceneSyncEvent(e => events.push(e));
});
afterEach(() => {
  off(); vi.restoreAllMocks(); setOpenDocumentBase(null); scene.store = null; takePendingAssetOpen();
  clearSceneSyncNotices();
  if (previousMode === null) localStorage.removeItem('rv-active-mode');
  else localStorage.setItem('rv-active-mode', previousMode);
});

describe('plan-2640 P1: explicit document wins before recovery', () => {
  it('9.1/9.3 keeps B byte-identical through A autosave and reports its exact root', async () => {
    await seed();
    const before = JSON.stringify(await drafts.peekAllDocumentDrafts());
    const plugin = new AssetEditorPlugin();
    plugin.recoveredFrame = { ...rootB, occurrence: '' };
    const load = vi.spyOn(plugin, '_loadRecoverableDraft');
    const plan = await resolveOpenPlan(plugin);
    expect(plan).toMatchObject({ base: A, draft: null });
    expect(plugin.recoveredFrame).toBeNull();
    expect(load).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'notice', notice: expect.objectContaining({
      kind: 'foreign-editor-draft', ...rootB, base: B, name: 'B',
    }) }));
    const activation = activationHarness(plugin);
    await activation.open();
    const doc = plugin.doc!;
    try {
      doc.renameDocument('A edited');
      await doc.flushDraft();
      expect((await drafts.peekAllDocumentDrafts()).some(d => d.frame.rootDocumentId === doc.draftFrame.rootDocumentId)).toBe(true);
    } finally { doc.dispose(); }
    expect(JSON.stringify((await drafts.peekAllDocumentDrafts()).filter(d => d.frame.rootDocumentId === 'session-b'))).toBe(before);
    expect(await drafts.listShelvedDocumentDrafts()).toEqual([]);
  });

  it.each([false, true])('9.2 leaves a foreign multi-frame stack untouched (unreadable=%s)', async unreadable => {
    await seed();
    await seed('session-b', B, 25, 'child', unreadable);
    const before = await drafts.peekAllDocumentDrafts();
    const clear = vi.mocked(drafts.clearDocumentDraft);
    const shelve = vi.mocked(drafts.shelveDocumentDraft);
    // This also observes the private setAsideUnreadableDraft path: shelving
    // cannot occur without opening a readwrite transaction on the real database.
    const transactions = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const dialog = vi.fn();
    const stop = subscribeEditorDialogs(dialog);
    try { expect((await resolveOpenPlan(new AssetEditorPlugin())).draft).toBeNull(); }
    finally { stop(); }
    expect(dialog).not.toHaveBeenCalled();
    expect(getPendingDialog()).toBeNull();
    expect(clear).not.toHaveBeenCalled();
    expect(shelve).not.toHaveBeenCalled();
    expect(transactions.mock.calls.some(call => call[1] === 'readwrite')).toBe(false);
    expect(await drafts.peekAllDocumentDrafts()).toEqual(before);
    expect(await drafts.listShelvedDocumentDrafts()).toEqual([]);
  });

  it('9.3 resumes a draft of the requested document', async () => {
    await seed('session-a', A);
    // No living projection: this is crash recovery, not a bind.
    scene.store = fakeSceneStore(null);
    expect((await resolveOpenPlan(new AssetEditorPlugin())).draft?.shell.base).toEqual(A);
  });

  it('9.4 restores exactly B even when A and C are newer; no conflict/recovery question', async () => {
    await seed();
    await resolveOpenPlan(new AssetEditorPlugin());
    await seed('session-b', B, 21, 'child');
    await seed('session-a', A, 40);
    await seed('session-c', documentBase('doc-c', 'C', 'c.glb'), 50);
    setPendingAssetOpen(B, rootB);
    const dialog = vi.fn();
    const stop = subscribeEditorDialogs(dialog);
    const plugin = new AssetEditorPlugin();
    const activation = activationHarness(plugin);
    try { await activation.open(); expect(plugin.doc?.base).toEqual(B); }
    finally { stop(); plugin.doc?.dispose(); }
    expect(plugin.recoveredFrame).toMatchObject({ ...rootB, occurrence: '' });
    expect(dialog).not.toHaveBeenCalled();
    expect(events).toContainEqual({ type: 'clear', id: 'foreign-editor-draft:null:session-b' });
  });

  it('9.15 resume without a document URL retains the foreign draft continuation', async () => {
    await seed();
    scene.store = fakeSceneStore(A, 'resume');
    expect((await resolveOpenPlan(new AssetEditorPlugin())).draft?.shell.base).toEqual(B);
  });

  it('9.4 never substitutes a newer draft when the requested root has disappeared', async () => {
    await seed('session-c', documentBase('doc-c', 'C', 'c.glb'), 50);
    const before = await drafts.peekAllDocumentDrafts();
    setPendingAssetOpen(B, rootB);
    await expect(resolveOpenPlan(new AssetEditorPlugin())).rejects.toThrow('no longer available');
    expect(await drafts.peekAllDocumentDrafts()).toEqual(before);
    expect(await drafts.listShelvedDocumentDrafts()).toEqual([]);
    expect(peekPendingAssetOpen()).toBeNull();
  });

  it('refuses a disappeared root at activation without replacing A or opening the dashboard', async () => {
    closeProjectsDashboard();
    reportForeignEditorDraft({ ...rootB, base: B, name: 'B', openedName: 'A' });
    const plugin = new AssetEditorPlugin();
    const activation = activationHarness(plugin);
    setPendingAssetOpen(B, rootB);
    await activation.open();
    expect(activation.viewer.loadModel).not.toHaveBeenCalled();
    expect(activation.load).not.toHaveBeenCalled();
    expect(activation.finish).not.toHaveBeenCalled();
    expect(activation.viewer.modes.setMode).toHaveBeenCalledWith('hmi');
    expect(getOpenDocumentBase()).toEqual(A);
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    expect(events).toContainEqual({ type: 'clear', id: 'foreign-editor-draft:null:session-b' });
  });

  it.each(['load', 'replay', 'finish'] as const)('keeps the notice after failed %s activation', async step => {
    await seed();
    await resolveOpenPlan(new AssetEditorPlugin());
    const plugin = new AssetEditorPlugin();
    const activation = activationHarness(plugin);
    activation[step].mockImplementationOnce(() => { throw new Error(`Failed ${step}`); });
    setPendingAssetOpen(B, rootB);
    // _finishActivation is outside the load catch and propagates its failure.
    await activation.open().catch(() => {});
    expect(events.filter(e => e.type === 'clear' && e.id.startsWith('foreign-editor-draft:'))).toEqual([]);
    const replay: SceneSyncEvent[] = [];
    const stop = onSceneSyncEvent(e => replay.push(e));
    stop();
    expect(replay).toContainEqual(expect.objectContaining({ type: 'notice', notice: expect.objectContaining({ kind: 'foreign-editor-draft' }) }));
    expect((await drafts.peekAllDocumentDrafts()).some(d => d.frame.rootDocumentId === 'session-b')).toBe(true);
    plugin.doc?.dispose();
  });

  it('resumes older readable C when newer B has an unreadable root', async () => {
    await seed('session-b', B, 50, '', true);
    const unreadableB = await drafts.peekAllDocumentDrafts();
    const C = documentBase('doc-c', 'C', 'c.glb');
    await seed('session-c', C, 20);
    scene.store = fakeSceneStore(A, 'resume');
    expect((await resolveOpenPlan(new AssetEditorPlugin())).draft?.shell.base).toEqual(C);
    expect((await drafts.peekAllDocumentDrafts()).filter(d => d.frame.rootDocumentId === 'session-b')).toEqual(unreadableB);
    expect(await drafts.listShelvedDocumentDrafts()).toEqual([]);
  });

  it('9.15 matching A recovery never sets aside an older unreadable B record', async () => {
    await seed('session-b', B, 10, '', true);
    const before = await drafts.peekAllDocumentDrafts();
    await seed('session-a', A, 30);
    scene.store = null;
    expect((await resolveOpenPlan(new AssetEditorPlugin())).draft?.shell.base).toEqual(A);
    expect((await drafts.peekAllDocumentDrafts()).filter(d => d.frame.rootDocumentId === 'session-b')).toEqual(before);
    expect(await drafts.listShelvedDocumentDrafts()).toEqual([]);
  });

  it('inventory is scoped and read-only, including unreadable records', async () => {
    await seed('session-b', B, 10, '', true);
    const before = await drafts.peekAllDocumentDrafts();
    expect(await inventoryEditorDrafts(null, [])).toMatchObject({ root: rootB, base: B, name: 'B', stamp: '10' });
    expect((await inventoryEditorDrafts('another-project', [])).root).toBeNull();
    expect(await drafts.peekAllDocumentDrafts()).toEqual(before);
    expect(await drafts.listShelvedDocumentDrafts()).toEqual([]);
  });
});

it('project Discard clears the open and recovered editor slots but preserves a foreign draft', async () => {
  await seed();
  await seed('old-a', A);
  const plugin = new AssetEditorPlugin();
  const { viewer, body } = activationHarness(plugin);
  const doc = new AssetDocument(viewer, { id: 'session-a', name: 'A', base: A });
  plugin.doc = doc;
  const recovered = drafts.rootFrame(null, 'old-a');
  plugin.recoveredFrame = recovered;
  try {
    doc.renameDocument('A edited');
    await doc.flushDraft();
    expect(await drafts.loadDocumentDraft(doc.draftFrame)).not.toBeNull();
    const documents = body._dirtyDocuments();
    expect(await resolveSwitchChoice('discard', { documents })).toBe(true);
    expect(doc.dirty).toBe(false);
    expect(await drafts.loadDocumentDraft(doc.draftFrame)).toBeNull();
    expect(await drafts.loadDocumentDraft(recovered)).toBeNull();
    expect(await drafts.loadDocumentDraft(drafts.rootFrame(null, 'session-b'))).not.toBeNull();
  } finally { doc.dispose(); }
});

describe('9.15 editor-to-editor notice handoff', () => {
  it.each(['save', 'discard', 'cancel'] as const)('protects dirty A through the real exit guard (%s)', async answer => {
    await seed();
    await resolveOpenPlan(new AssetEditorPlugin());
    const plugin = new AssetEditorPlugin();
    const activation = activationHarness(plugin);
    const modes = new ModeManager({ viewer: activation.viewer,
      pluginsForMode: () => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] }),
      enablePlugin() {}, disablePlugin() {}, callPlugin() {}, setContext() {}, emit() {},
    });
    modes.register({ id: 'hmi', label: 'HMI' }).register({ id: 'editor', label: 'Editor', runtime: 'detached' });
    await modes.setModeAsync('editor');
    Object.assign(activation.viewer, { modes });
    const docA = new AssetDocument(activation.viewer, { id: 'session-a', name: 'A', base: A });
    docA.document.restoreHistory({ ...docA.document.captureHistory(), metaDirty: true });
    plugin.doc = docA;
    expect(docA.dirty).toBe(true);
    await docA.flushDraft();
    expect(await drafts.loadDocumentDraft(docA.draftFrame)).not.toBeNull();
    const unregister = modes.registerExitGuard('editor', () => activation.body._exitGuard());
    const save = vi.mocked(saveFlow.runSaveFlow).mockImplementation(async () => { await docA.markSaved(A); return true; });
    const dialogs: string[] = [];
    const stop = subscribeSaveDialogs(() => {
      const dialog = getPendingSaveDialog();
      if (dialog?.kind === 'unsaved') { dialogs.push(dialog.documentName); dialog.resolve(answer); }
    });
    try {
      expect(await requestAssetEditorOpen(modes, B, { resumeDraft: rootB })).toBe(answer !== 'cancel');
      expect(dialogs).toEqual(['A']);
      expect(save).toHaveBeenCalledTimes(answer === 'save' ? 1 : 0);
      expect((await drafts.loadDocumentDraft(docA.draftFrame)) !== null).toBe(answer === 'cancel');
      if (answer !== 'cancel') {
        expect(peekPendingAssetOpen()).toMatchObject({ ...B, resumeDraft: rootB });
        await activation.open();
        expect(plugin.doc?.base).toEqual(B);
        expect(events).toContainEqual({ type: 'clear', id: 'foreign-editor-draft:null:session-b' });
      } else {
        expect(modes.activeMode).toBe('editor');
        expect(plugin.doc).toBe(docA);
        expect(docA.dirty).toBe(true);
        expect(peekPendingAssetOpen()).toBeNull();
        expect(events.filter(e => e.type === 'clear')).toEqual([]);
      }
    } finally { stop(); unregister(); docA.dispose(); if (plugin.doc !== docA) plugin.doc?.dispose(); }
  });
});

it('a dashboard caller re-enters an active editor without a resumeDraft option', async () => {
  const modes = { activeMode: 'editor', list: () => [{ id: 'hmi' }, { id: 'editor' }],
    requestMode: vi.fn(async (_id: string) => true) };
  expect(await requestAssetEditorOpen(modes, B)).toBe(true);
  expect(modes.requestMode.mock.calls.map(([id]) => id)).toEqual(['hmi', 'editor']);
  expect(peekPendingAssetOpen()).toEqual(B);
});

it('a rejected request cannot consume the pending entry owned by another request', async () => {
  let rejectFirst!: (accepted: boolean) => void;
  const first = requestAssetEditorOpen({ requestMode: () => new Promise(resolve => { rejectFirst = resolve; }) }, B);
  await vi.waitFor(() => expect(peekPendingAssetOpen()).toMatchObject(B));
  expect(await requestAssetEditorOpen({ requestMode: async () => true }, A)).toBe(true);
  rejectFirst(false);
  expect(await first).toBe(false);
  expect(peekPendingAssetOpen()).toEqual(A);
});

it('preflights the exact root before parking an intact active editor', async () => {
  const modes = { activeMode: 'editor', requestMode: vi.fn(async () => true) };
  expect(await requestAssetEditorOpen(modes, B, { resumeDraft: rootB })).toBe(false);
  expect(modes.requestMode).not.toHaveBeenCalled();
  expect(getOpenDocumentBase()).toEqual(A);
  expect(peekPendingAssetOpen()).toBeNull();
});

it('normalizes missing project ids on both sides of root and live comparisons', async () => {
  await seed();
  const record = (await drafts.peekAllDocumentDrafts())[0];
  const legacy = { ...record, frame: { ...record.frame, projectId: undefined } } as unknown as typeof record;
  expect(chooseRecoveryRoot([legacy], null, [], rootB)).toEqual(rootB);
  expect(chooseRecoveryRoot([record], undefined as unknown as null, [], { ...rootB, projectId: undefined } as unknown as typeof rootB)).toEqual(rootB);
  vi.mocked(drafts.peekAllDocumentDrafts).mockResolvedValueOnce([legacy]).mockResolvedValueOnce([legacy]);
  expect((await inventoryEditorDrafts(null, [], { preferredRoot: rootB })).root).toEqual(rootB);
  expect((await inventoryEditorDrafts(null, [], { live: { ...rootB, occurrence: '' } })).root).toBeNull();
});
