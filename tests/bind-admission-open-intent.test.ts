// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { bindFixture, enterEditor, readOnly, sceneState, settleEditor,
  OTHER_ID, SCENE_ID, LIBRARY_ID, PLACEMENT_ID } from './helpers/bind-admission-fixture';
import { setReceiverRestrictions, clearReceiverRestrictions, RECEIVER_EDIT_REFUSAL } from '../src/core/share/rv-receiver-restrictions';
import { documentBase, getActiveAssetContext, getOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { McpEditorTools } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { setPendingAssetOpen, peekPendingAssetOpen, takePendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';
import { registerSelectionAssetResolver, _clearSelectionAssetResolvers } from '@rv-private/plugins/asset-editor/shared/selection-asset-resolver';
import { innerDataUrl } from './helpers/nested-placement-fixture';
import { saveDocumentDraft, loadDocumentDraft } from '../src/core/ops/rv-document-drafts';
import { inventoryEditorDrafts } from '../src/core/editor/rv-editor-draft-recovery';

// Browser ESM exports are sealed; wrap only the inventory read and call through.
vi.mock('../src/core/editor/rv-editor-draft-recovery', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/editor/rv-editor-draft-recovery')>();
  return { ...actual, inventoryEditorDrafts: vi.fn(actual.inventoryEditorDrafts) };
});

const boot = bindFixture();
const other = () => documentBase(OTHER_ID, 'Other2650', 'Other2650.glb', 'prj_2650');

describe('plan-2650 9.10: real opening intent before and after feature loading', { timeout: 120_000 }, () => {
  it.each([false, true])('foreign library selection works, feature already loaded=%s', async eager => {
    const w = await boot();
    await w.viewer.modes.setModeAsync('planner');
    if (eager) await w.viewer.features.ensure('asset-editor', 'mode:editor');
    await (w.planner as unknown as { _catalogsLoaded: Promise<void> })._catalogsLoaded;
    w.planner.store.addCatalogDirect('test://2650', { version: '1.0', name: 'Test', entries: [{
      id: 'cat:cell', name: 'Cell2650', category: 'custom', glbUrl: await innerDataUrl(),
      thumbnailUrl: '', footprintMm: [1000, 1000], localPath: 'Cell2650.glb',
    }] });
    const placement = w.planner.getPlacedRootById(PLACEMENT_ID)!;
    expect(placement).not.toBeNull();
    w.viewer.selectionManager.selectPaths([w.viewer.registry!.getPathForNode(placement)!]);
    expect(w.viewer.selectionManager.count).toBe(1);
    const before = sceneState(w); readOnly(w, false); setReceiverRestrictions({ edit: true, export: false });
    expect(await w.viewer.modes.requestMode('editor')).toBe(true);
    await settleEditor(w);
    expect(getActiveAssetContext()?.doc.base).toMatchObject({ kind: 'document', documentId: LIBRARY_ID });
    expect(w.store.projectionSuspended).toBe(false);
    expect(w.store.document).toBe(before.document); expect([...w.store.document.ops]).toEqual(before.ops);
    await w.viewer.modes.setModeAsync('hmi'); await settleEditor(w);
    w.viewer.selectionManager.clear(); readOnly(w, false); setReceiverRestrictions({ edit: true, export: false });
    expect(await w.viewer.modes.requestMode('editor')).toBe(false);
    expect(w.viewer.modes.lastRefusal).toBe(RECEIVER_EDIT_REFUSAL);
  });

  it.each([false, true])('first entry with no selection refuses, feature loaded=%s', async eager => {
    const w = await boot();
    if (eager) await w.viewer.features.ensure('asset-editor', 'mode:editor');
    readOnly(w, false); setReceiverRestrictions({ edit: true, export: false });
    const changed = vi.fn(); w.viewer.on('mode-changing', changed);
    expect(await w.viewer.modes.requestMode('editor')).toBe(false);
    expect(w.viewer.modes.lastRefusal).toBe(RECEIVER_EDIT_REFUSAL);
    expect(changed).not.toHaveBeenCalled();
  });

  it('rechecks the gate after the actual feature await, before any commit', async () => {
    const w = await boot();
    let release!: () => void, loading!: () => void;
    const entered = new Promise<void>(r => { loading = r; });
    const gate = new Promise<void>(r => { release = r; });
    // Keep the production body and loader; delay only the chunk delivery seam.
    w.viewer.features.define({ id: 'asset-editor', label: 'Editor', origin: 'commercial', activation: ['mode:editor'],
      load: async () => { loading(); await gate; return import('@rv-private/features/asset-editor.body'); } });
    const changed = vi.fn(); w.viewer.on('mode-changing', changed);
    const entry = w.viewer.modes.setModeAsync('editor');
    await entered; readOnly(w, false); setReceiverRestrictions({ edit: true, export: false }); release();
    expect(await entry).toBe(false); await settleEditor(w);
    expect(w.viewer.modes.lastRefusal).toBe(RECEIVER_EDIT_REFUSAL);
    expect(changed).not.toHaveBeenCalled();
  });

  it.each([
    { count: 0, path: null, pending: false, throws: false, foreign: false },
    { count: 1, path: 'Cell', pending: false, throws: false, foreign: true },
    { count: 2, path: 'Cell', pending: false, throws: false, foreign: false },
    { count: 1, path: null, pending: false, throws: false, foreign: false },
    { count: 0, path: null, pending: true, throws: false, foreign: true },
    { count: 1, path: 'Cell', pending: false, throws: true, foreign: true },
  ])('candidate parity: %j', async row => {
    const w = await boot(); await w.viewer.features.ensure('asset-editor', 'mode:editor');
    // This table owns its resolver order. The real planner already resolves
    // Cell before a later test resolver; its integration is covered above.
    _clearSelectionAssetResolvers();
    vi.spyOn(w.viewer.selectionManager, 'count', 'get').mockReturnValue(row.count);
    vi.spyOn(w.viewer.selectionManager, 'primaryPath', 'get').mockReturnValue(row.path);
    const offThrow = registerSelectionAssetResolver(() => { if (row.throws) throw new Error('test resolver'); return null; });
    const off = registerSelectionAssetResolver(() => other());
    try {
      if (row.pending) setPendingAssetOpen(other());
      const pending = peekPendingAssetOpen(); readOnly(w, false); setReceiverRestrictions({ edit: true, export: false });
      const reason = w.viewer.modes.refusalReason('editor');
      expect(peekPendingAssetOpen(), 'preflight only reads pending').toBe(pending);
      w.viewer.emit('mode-changing', { from: 'hmi', to: 'editor' });
      expect(peekPendingAssetOpen() ?? getOpenDocumentBase()).toEqual(row.foreign ? other() : w.store.documentIdentity());
      expect(reason).toBe(row.foreign ? null : RECEIVER_EDIT_REFUSAL);
    } finally { off(); offThrow(); }
  });
});

describe('plan-2650 9.10: MCP pending ownership and stale draft awaits', { timeout: 120_000 }, () => {
  it('web_editor_open returns the canonical reason, clears its pending, and leaves no stale intent', async () => {
    const w = await boot(); readOnly(w, false); setReceiverRestrictions({ edit: true, export: false });
    const tools = new McpEditorTools(() => w.viewer);
    const answer = JSON.parse(await tools.webEditorOpen('library', SCENE_ID, 'fail'));
    expect(answer.error).toBe(RECEIVER_EDIT_REFUSAL);
    expect(w.viewer.modes.lastRefusal).toBe(RECEIVER_EDIT_REFUSAL);
    expect(peekPendingAssetOpen()).toBeNull();
    clearReceiverRestrictions();
    expect((await enterEditor(w)).document).toBe(w.store.document);
    expect(peekPendingAssetOpen()).toBeNull();
  });

  it('web_editor_open of a foreign document ignores the old scene bind gate', async () => {
    const w = await boot(); readOnly(w, false); setReceiverRestrictions({ edit: true, export: false });
    const bind = vi.spyOn(w.store, 'beginProjectionHandover');
    const answer = JSON.parse(await new McpEditorTools(() => w.viewer).webEditorOpen('library', OTHER_ID, 'fail'));
    expect(answer.error).toBeUndefined(); await settleEditor(w);
    expect(getActiveAssetContext()?.doc.base).toEqual(other());
    expect(bind).not.toHaveBeenCalled(); expect(w.store.projectionSuspended).toBe(false);
  });

  it('a delayed refused MCP request never clears a newer foreign pending request', async () => {
    const w = await boot();
    await w.viewer.features.ensure('asset-editor', 'mode:editor');
    let release!: (ok: boolean) => void, entered!: () => void;
    const atGuard = new Promise<void>(r => { entered = r; });
    const guard = new Promise<boolean>(r => { release = r; });
    const off = w.viewer.modes.registerEnterGuard('editor', () => { entered(); return guard; });
    try {
      const request = new McpEditorTools(() => w.viewer).webEditorOpen('library', SCENE_ID, 'fail');
      await atGuard;
      const newer = other(); setPendingAssetOpen(newer); release(false);
      expect(JSON.parse(await request).error).toBeTruthy();
      expect(peekPendingAssetOpen()).toBe(newer);
    } finally { off(); }
  });

  it('same candidate refuses before searching a foreign crash draft, and retains that record', async () => {
    const w = await boot();
    const frame = { projectId: 'prj_2650', rootDocumentId: OTHER_ID, occurrence: '' };
    await saveDocumentDraft({ frame, shell: { id: OTHER_ID, name: 'Other2650', base: other(), createdAt: 1 },
      ops: [{ id: 'foreign2650', ts: 1, schemaV: 1, kind: 'createNode', nodePath: 'Other2650/Kept',
        transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] } }] });
    const record = await loadDocumentDraft(frame); expect(record).not.toBeNull();
    await w.viewer.features.ensure('asset-editor', 'mode:editor');
    const search = vi.spyOn(w.editor(), '_loadRecoverableDraft');
    readOnly(w, false); setReceiverRestrictions({ edit: true, export: false });
    expect(await w.viewer.modes.requestMode('editor')).toBe(false);
    expect(search).not.toHaveBeenCalled(); expect(await loadDocumentDraft(frame)).toEqual(record);
    expect(w.viewer.modes.lastRefusal).toBe(RECEIVER_EDIT_REFUSAL);
  });

  it('an identity change during the open await cannot lend the new scene under the old identity', async () => {
    const w = await boot(); await w.viewer.features.ensure('asset-editor', 'mode:editor');
    const inventoryRead = vi.mocked(inventoryEditorDrafts);
    const readInventory = inventoryRead.getMockImplementation()!;
    const old = w.store.documentIdentity()!; setPendingAssetOpen(old);
    let resume!: () => void, inventoried!: () => void;
    const pause = new Promise<void>(r => { resume = r; });
    const atInventory = new Promise<void>(r => { inventoried = r; });
    // Every open awaits inventory after capturing the scene identity. Since
    // plan-2640, the no-draft path skips _loadRecoverableDraft entirely.
    inventoryRead.mockClear();
    inventoryRead.mockImplementationOnce(async (...args) => {
      const inventory = await readInventory(...args); inventoried(); await pause; return inventory;
    });
    const bind = vi.spyOn(w.store, 'beginProjectionHandover');
    try {
      await w.viewer.modes.setModeAsync('editor'); await atInventory;
      await w.store.openDocument(OTHER_ID, { updateUrl: false, modeDecidedByCaller: true });
      expect(w.store.documentIdentity()).toEqual(other()); resume();
      await settleEditor(w);
      expect(inventoryRead, 'the awaited inventory hook must fire exactly once').toHaveBeenCalledTimes(1);
      expect(bind, 'never bind using identity captured before the await').not.toHaveBeenCalled();
    } finally { resume(); inventoryRead.mockRestore(); takePendingAssetOpen(); }
  });
});
