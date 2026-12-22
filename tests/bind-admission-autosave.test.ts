// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { bindFixture, autosaveClock, editScene, expectSceneKept, sceneState, settleEditor } from './helpers/bind-admission-fixture';
import { readSceneGlbBody } from '../src/core/hmi/scene/rv-scene-glb-io';
import { setReceiverRestrictions, clearReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
const boot = bindFixture();
describe('plan-2650 9.9: original persistent autosave survives refusal', { timeout: 120_000 }, () => {
  it.each(['early', 'late'] as const)('%s refusal keeps the callback until its original deadline', async when => {
    const w = await boot();
    // openDocument() owns a draft slot by document ID; its legacy saved scene is null.
    const documentId = w.store.openDocumentId;
    if (!documentId) throw new Error('Autosave fixture requires an open persistent document.');
    const slot = `draft/${documentId}`;
    await w.viewer.features.ensure('asset-editor', 'mode:editor');
    const clock = autosaveClock(w);
    const writer = vi.spyOn(w.store as unknown as { _autosaveBody(): Promise<void> }, '_autosaveBody');
    await editScene(w);
    const before = sceneState(w), handle = clock.handle()!;
    expect(handle).not.toBeNull();
    const deadline = clock.pending.get(handle)!.deadline;
    expect(clock.fired).toEqual([]); expect(writer).not.toHaveBeenCalled();
    expect(await readSceneGlbBody(slot)).toBeNull();
    if (when === 'early') setReceiverRestrictions({ edit: true, export: false });
    else {
      // plan-2640 removed _loadRecoverableDraft from the no-draft path.
      // resolveOpenPlan reads livingDocument() before inventory and every branch.
      const livingDocument = w.store.livingDocument.bind(w.store);
      vi.spyOn(w.store, 'livingDocument').mockImplementationOnce(() => {
        setReceiverRestrictions({ edit: true, export: false }); return livingDocument();
      });
    }
    const switched = await w.viewer.modes.setModeAsync('editor');
    await settleEditor(w);
    expectSceneKept(w, before);
    if (when === 'early') expect(switched).toBe(false);
    expect(clock.handle()).toBe(handle);
    expect(clock.pending.get(handle)?.deadline).toBe(deadline);
    expect(clock.pending.size).toBe(1); expect(clock.cancelled).not.toContain(handle);
    clearReceiverRestrictions(); // no new edit and no replacement timer
    await clock.advanceTo(deadline - 1);
    expect(writer).not.toHaveBeenCalled(); expect(clock.fired).toEqual([]);
    await clock.advanceTo(deadline);
    expect(clock.fired).toEqual([handle]); expect(writer).toHaveBeenCalledTimes(1);
    expect(await readSceneGlbBody(slot), 'original callback wrote a real draft body').not.toBeNull();
    await clock.advanceTo(deadline + 2000);
    expect(writer).toHaveBeenCalledTimes(1);
  });
});
