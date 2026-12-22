// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { bindFixture, autosaveClock, editScene, expectSceneKept, sceneState, settleEditor,
  seedRecoverableBindDraft, openBindSceneFromDeepLink, SCENE_ID } from './helpers/bind-admission-fixture';
import { getActiveAssetContext, sameDocumentBase } from '../src/core/editor/active-asset-store';
import { inventoryEditorDrafts } from '../src/core/editor/rv-editor-draft-recovery';
import { requestAssetEditorOpen } from '../src/core/editor/rv-open-asset-editor';
import { sharedDocumentFrame } from '../src/core/ops/rv-document-drafts';
import { readSceneGlbBody } from '../src/core/hmi/scene/rv-scene-glb-io';
import { getProblems } from '../src/core/hmi/problems-store';
import { setReceiverRestrictions, clearReceiverRestrictions, RECEIVER_EDIT_REFUSAL } from '../src/core/share/rv-receiver-restrictions';
import { setDialogAutoResponder, takeDialogAutoLog } from '@rv-private/plugins/asset-editor/editor-dialog-store';
import { peekPendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';

const boot = bindFixture();
const timings = ['early', 'late'] as const;
const paths = ['plain mode switch', 'session resume', 'Edit asset', 'deep link'] as const;
const drafts = ['none', 'own', 'foreign'] as const;
const cells = timings.flatMap(timing => paths.flatMap(path => drafts.map(draft => ({ timing, path, draft }))));

describe('plan-2640 / plan-2650 9.9: bind admission on every open branch', { timeout: 120_000 }, () => {
  // All 24 cells are constructible. An own crash frame is independent of the
  // living scene; a foreign draft is ignored by an explicit link, not forbidden.
  for (const cell of cells) {
  // #777 fixed (flush before non-bind takeover, orchestrator 06.12.): the foreign-resume cell proves the edit is
  // persisted BEFORE the editor puts the foreign tree into the viewer; the other 23 cells keep the 9.9 oracle.
  const test = it;
  test.each([cell])('$timing / $path / draft=$draft (late hook: first livingDocument() call)', async row => {
    const w = await boot();
    if (row.path === 'session resume') {
      // The bare-URL boot callers pass resume through the public open verb.
      await w.store.openDocument(SCENE_ID, { updateUrl: false, modeDecidedByCaller: true, intent: 'resume' });
      await w.viewer.whenSceneReady();
    } else if (row.path === 'deep link') await openBindSceneFromDeepLink(w);
    expect(w.store.documentOpenIntent()).toBe(row.path === 'session resume' ? 'resume' : 'explicit');
    expect(peekPendingAssetOpen()).toBeNull();
    await w.viewer.features.ensure('asset-editor', 'mode:editor');

    const clock = autosaveClock(w);
    const writer = vi.spyOn(w.store as unknown as { _autosaveBody(): Promise<void> }, '_autosaveBody');
    await editScene(w);
    const record = row.draft === 'none' ? null : await seedRecoverableBindDraft(w, row.draft);
    const inventory = await inventoryEditorDrafts(w.project.project().id, [], {
      live: sharedDocumentFrame(w.store.documentIdentity()), livingDoc: w.store.livingDocument(),
    });
    expect(inventory.root).toEqual(record ? {
      projectId: record.frame.projectId, rootDocumentId: record.frame.rootDocumentId,
    } : null);
    if (record) expect(inventory.base).toEqual(record.shell.base);

    const documentId = w.store.openDocumentId;
    if (!documentId) throw new Error('Matrix requires an open persistent document.');
    const slot = `draft/${documentId}`;
    const before = sceneState(w), handle = clock.handle()!;
    expect(handle).not.toBeNull();
    const callback = clock.pending.get(handle)!;
    const deadline = callback.deadline;
    expect(deadline).toBe(clock.now + 2000);
    expect(clock.fired).toEqual([]); expect(writer).not.toHaveBeenCalled();
    expect(await readSceneGlbBody(slot)).toBeNull();

    const foreignResume = row.timing === 'late' && row.path === 'session resume' && row.draft === 'foreign';
    const lockedRecord = foreignResume ? w.project.documents().find(entry => entry.id === documentId) : null;
    const lockedState = foreignResume ? {
      record: structuredClone(lockedRecord),
      bytes: lockedRecord && w.project.files.get(lockedRecord.path)?.slice(),
      writes: structuredClone(w.project.writes), changeSeq: before.document.changeSeq,
    } : null;
    const handover = vi.spyOn(w.store, 'beginProjectionHandover');
    const load = vi.spyOn(w.viewer, 'loadModel');
    const lock = () => setReceiverRestrictions({ edit: true, export: false });
    let injected = 0;
    const inject = () => { injected++; lock(); };
    // Let the real conflict branch finish on the red baseline instead of
    // waiting for a dialog forever. This is the product's automated responder;
    // open-requested preserves the draft on the shelf and chooses the pending A.
    const previousResponder = setDialogAutoResponder(dialog => dialog.kind === 'draft-conflict' ? 'open-requested' : undefined);
    takeDialogAutoLog();
    let restoreHook = () => {};
    try {
      if (row.timing === 'early') lock();
      else {
        // The first livingDocument() call in resolveOpenPlan is unconditional:
        // after mode preflight, before inventory and every open-branch decision.
        const livingDocument = w.store.livingDocument.bind(w.store);
        const hook = vi.spyOn(w.store, 'livingDocument').mockImplementationOnce(() => {
          inject(); return livingDocument();
        });
        restoreHook = () => hook.mockRestore();
      }

      // Edit asset uses the production pending-open handoff. The other paths
      // enter through the real mode API after their scene intent was installed.
      const switched = row.path === 'Edit asset'
        ? await requestAssetEditorOpen(w.viewer.modes, before.identity!)
        : await w.viewer.modes.setModeAsync('editor');
      await settleEditor(w);
      expect(injected, 'the first livingDocument() call must inject exactly once for late entry').toBe(row.timing === 'late' ? 1 : 0);

      if (foreignResume) {
        // Receiver lock scope (9.10): it protects the received document;
        // session resume may open another document's crash draft instead.
        expect(switched).toBe(true);
        expect(w.viewer.modes.activeMode).toBe('editor');
        const editor = getActiveAssetContext()?.doc;
        expect(editor).toBeDefined();
        expect(editor!.base).toEqual(record!.shell.base);
        expect(sameDocumentBase(editor!.base, before.identity)).toBe(false);
        expect(editor!.document).not.toBe(before.document);
        expect([...editor!.document.ops]).toEqual(record!.ops);
        expect(handover, 'foreign recovery never borrows the locked document').not.toHaveBeenCalled();
        expect(w.store.projectionSuspended).toBe(false);
        expect(w.store.document).toBe(before.document);
        expect(w.store.documentIdentity()).toEqual(before.identity);
        expect(w.store.openDocumentId).toBe(documentId);
        expect(w.store.document.ops).toBe(before.log);
        expect([...w.store.document.ops]).toEqual(before.ops);
        expect(w.store.document.changeSeq, 'no op recorded into the locked document').toBe(lockedState!.changeSeq);
        expect(lockedRecord).toBeDefined();
        expect(w.project.documents().find(entry => entry.id === documentId)).toBe(lockedRecord);
        expect(lockedRecord).toEqual(lockedState!.record);
        expect(lockedState!.bytes).toBeDefined();
        expect(w.project.files.get(lockedRecord!.path)).toEqual(lockedState!.bytes);
        expect(w.project.writes, 'editor recovery does not write or replace the locked document').toEqual(lockedState!.writes);
      } else {
        expectSceneKept(w, before);
        expect(handover, 'refusal precedes any scene loan').not.toHaveBeenCalled();
        expect(load, 'refusal precedes any replacement load').not.toHaveBeenCalled();
        expect(getActiveAssetContext()).toBeNull();
        expect(w.store.projectionSuspended).toBe(false);
        expect(w.viewer.modes.activeMode).toBe('hmi');
        if (row.timing === 'early') expect(switched).toBe(false);
        const reasons = [w.viewer.modes.lastRefusal, ...getProblems().map(p => `${p.title} ${p.detail ?? ''}`)];
        expect(reasons.some(reason => reason?.includes(RECEIVER_EDIT_REFUSAL)), 'canonical refusal reaches Problems or mode refusal').toBe(true);
      }

      if (foreignResume) {
        // #777 oracle: the takeover flushed the pending autosave against the scene's own tree. The original
        // handle is retired, exactly one write happened, the body is in the scene's own slot, and nothing
        // writes again later (no second write, no bake against the foreign tree past the old deadline).
        expect(clock.cancelled).toContain(handle);
        expect(clock.pending.size).toBe(0);
        expect(writer).toHaveBeenCalledTimes(1);
        expect(await readSceneGlbBody(slot), 'edit persisted before the foreign takeover').not.toBeNull();
        // Tab close while the foreign editor is open: nothing is owed any more, the body is already on disk.
        window.dispatchEvent(new Event('pagehide'));
        expect(await readSceneGlbBody(slot), 'tab close with the foreign editor open loses nothing').not.toBeNull();
        expect(getProblems().filter(p => p.code === 'scene-autosave-failed')).toEqual([]);
        clearReceiverRestrictions();
        await clock.advanceTo(deadline + 2000);
        expect(clock.fired).toEqual([]); expect(writer).toHaveBeenCalledTimes(1);
        expect(getProblems().filter(p => p.code === 'scene-autosave-failed')).toEqual([]);
        return;
      }
      // The complete 9.9 oracle, plus callback object identity: no cancellation,
      // replacement handle, new deadline, eager flush, or second write. Without a takeover
      // there is no flush either (#777 must not spread to refusals): nothing writes before the deadline.
      expect(clock.handle()).toBe(handle);
      expect(clock.pending.get(handle)).toBe(callback);
      expect(clock.pending.get(handle)?.deadline).toBe(deadline);
      expect(clock.pending.size).toBe(1); expect(clock.cancelled).not.toContain(handle);
      clearReceiverRestrictions(); // no edit and no replacement timer
      await clock.advanceTo(deadline - 1);
      expect(writer).not.toHaveBeenCalled(); expect(clock.fired).toEqual([]);
      await clock.advanceTo(deadline);
      expect(clock.fired).toEqual([handle]); expect(writer).toHaveBeenCalledTimes(1);
      expect(await readSceneGlbBody(slot), 'original callback wrote a real draft body').not.toBeNull();
      await clock.advanceTo(deadline + 2000);
      expect(writer).toHaveBeenCalledTimes(1);
    } finally {
      restoreHook();
      setDialogAutoResponder(previousResponder); takeDialogAutoLog();
      clearReceiverRestrictions();
    }
  });
  }

});

describe('LOP #777: a failed flush before a foreign takeover (a9 point 3)', { timeout: 120_000 }, () => {
  it("refuses the takeover, stays visible, re-arms and later writes against the scene's own tree", async () => {
    const w = await boot();
    await w.store.openDocument(SCENE_ID, { updateUrl: false, modeDecidedByCaller: true, intent: 'resume' });
    await w.viewer.whenSceneReady();
    await w.viewer.features.ensure('asset-editor', 'mode:editor');
    const clock = autosaveClock(w);
    await editScene(w);
    await seedRecoverableBindDraft(w, 'foreign');
    const documentId = w.store.openDocumentId!;
    const slot = `draft/${documentId}`;
    const before = sceneState(w), handle = clock.handle()!;
    const store = w.store as unknown as { _writeBody(...args: unknown[]): Promise<unknown> };
    const failing = vi.spyOn(store, '_writeBody').mockRejectedValueOnce(new Error('synthetic quota exceeded'));
    const load = vi.spyOn(w.viewer, 'loadModel');
    const previousResponder = setDialogAutoResponder(dialog => dialog.kind === 'draft-conflict' ? 'open-requested' : undefined);
    try {
      await w.viewer.modes.setModeAsync('editor');
      await settleEditor(w);
      expect(failing).toHaveBeenCalledTimes(1);
      // Refused: the scene stays on screen, nothing foreign was loaded, the editor is not active.
      expectSceneKept(w, before);
      expect(load).not.toHaveBeenCalled();
      expect(getActiveAssetContext()).toBeNull();
      expect(w.viewer.modes.activeMode).toBe('hmi');
      expect(getProblems().some(p => p.id === `scene-autosave-failed:${slot}`)).toBe(true);
      expect(getProblems().some(p => p.code === 'editor-takeover-unsaved')).toBe(true);
      // Re-armed against the scene's own tree: a NEW handle with a fresh deadline.
      expect(clock.cancelled).toContain(handle);
      const retry = clock.handle();
      expect(retry).not.toBeNull(); expect(retry).not.toBe(handle);
      await clock.advanceTo(clock.pending.get(retry!)!.deadline);
      await vi.waitFor(async () => expect(await readSceneGlbBody(slot)).not.toBeNull());
      await vi.waitFor(() => expect(getProblems().some(p => p.id === `scene-autosave-failed:${slot}`)).toBe(false));
      expect(failing).toHaveBeenCalledTimes(2);
    } finally {
      setDialogAutoResponder(previousResponder); takeDialogAutoLog();
    }
  });
});
