// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { bindFixture, enterEditor, editScene, expectSceneKept, readOnly, sceneState, seedSharedFrame, settleEditor } from './helpers/bind-admission-fixture';
import { listAllDocumentDrafts } from '../src/core/ops/rv-document-drafts';
import { setReceiverRestrictions, RECEIVER_EDIT_REFUSAL, clearReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
import { makeDraftScene } from '../src/core/hmi/scene/rv-scene-types';
import { innerDataUrl } from './helpers/nested-placement-fixture';
import { getActiveAssetContext, getOpenDocumentBase } from '../src/core/editor/active-asset-store';

const boot = bindFixture();
describe('plan-2650 9.1: read-only projects bind; receiver edit locks refuse', { timeout: 120_000 }, () => {
  it('a read-only project enters the editor and binds the same document', async () => {
    const w = await boot();
    await editScene(w);
    const records = await seedSharedFrame(w);
    const before = sceneState(w);
    readOnly(w, false);
    const handover = vi.spyOn(w.store, 'beginProjectionHandover');
    expect(await w.viewer.modes.requestMode('editor')).toBe(true);
    await settleEditor(w);
    expect(w.viewer.modes.activeMode).toBe('editor');
    expect(w.viewer.modes.lastRefusal).toBeNull();
    expect(handover).toHaveBeenCalledTimes(1);
    expect(getActiveAssetContext()?.doc.document).toBe(before.document);
    expect(w.store.document).toBe(before.document);
    expect([...w.store.document.ops]).toEqual(before.ops);
    expect(w.store.projectionSuspended).toBe(true);
    expect(await listAllDocumentDrafts()).toEqual(records);
  });

  it.each([
    { receiver: true, writable: true, reason: RECEIVER_EDIT_REFUSAL },
    { receiver: true, writable: false, reason: RECEIVER_EDIT_REFUSAL },
  ])('refuses before commit: $reason ($receiver/$writable), then binds after unlock', async ({ receiver, writable, reason }) => {
    const w = await boot();
    await w.viewer.features.ensure('asset-editor', 'mode:editor');
    await editScene(w);
    const records = await seedSharedFrame(w);
    const before = sceneState(w);
    readOnly(w, writable);
    setReceiverRestrictions({ edit: receiver, export: false });
    const changing = vi.fn(); w.viewer.on('mode-changing', changing);
    const activate = vi.spyOn(w.editor(), 'onModeActivate');
    const deactivate = vi.spyOn(w.planner, 'onModeDeactivate');
    const handover = vi.spyOn(w.store, 'beginProjectionHandover');
    const gen = (w.viewer.modes as unknown as { _modeRequestGen: number })._modeRequestGen;
    expect(await w.viewer.modes.requestMode('editor')).toBe(false);
    await settleEditor(w);
    expect(w.viewer.modes.lastRefusal).toBe(reason);
    expect(w.viewer.modes.activeMode).toBe('hmi');
    expect(changing).not.toHaveBeenCalled(); expect(activate).not.toHaveBeenCalled();
    expect(deactivate).not.toHaveBeenCalled(); expect(handover).not.toHaveBeenCalled();
    expect((w.viewer.modes as unknown as { _modeRequestGen: number })._modeRequestGen).toBe(gen);
    expectSceneKept(w, before);
    expect(await listAllDocumentDrafts()).toEqual(records);
    clearReceiverRestrictions(); readOnly(w, true);
    const doc = await enterEditor(w);
    expect(handover).toHaveBeenCalledTimes(1);
    expect(doc.document).toBe(before.document);
    expect(w.viewer.modes.lastRefusal).toBeNull();
  });

  it('transient foreign URL remains a non-binding builtinModel copy', async () => {
    const w = await boot();
    // Only stable URLs publish builtinModel. blob:/data: are deliberately
    // excluded by SceneStore; serve real GLB bytes at the foreign HTTP seam.
    const url = 'https://foreign.example.test/2650/Cell.glb';
    const bytes = await (await fetch(await innerDataUrl())).arrayBuffer();
    const nativeFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const requested = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (requested === url.replace('.glb', '.kin.json')) return Promise.resolve(new Response(null, { status: 404 }));
      return requested === url ? Promise.resolve(new Response(bytes, { headers: { 'Content-Type': 'model/gltf-binary' } }))
        : nativeFetch(input, init);
    });
    await w.store.openTransient(makeDraftScene({ kind: 'builtin', url, label: 'Foreign' }, 'Foreign'));
    await w.viewer.whenSceneReady();
    expect(w.store.documentIdentity()).toBeNull();
    expect(getOpenDocumentBase()).toEqual({ kind: 'builtinModel', url, name: 'Foreign' });
    const doc = w.store.document, ops = [...doc.ops];
    const handover = vi.spyOn(w.store, 'beginProjectionHandover');
    const cancel = vi.spyOn(w.store as unknown as { _cancelAutosave(): void }, '_cancelAutosave');
    const copy = await enterEditor(w);
    expect(handover).not.toHaveBeenCalled();
    expect(w.store.projectionSuspended).toBe(false);
    expect(w.store.document).toBe(doc); expect([...doc.ops]).toEqual(ops);
    expect(cancel).not.toHaveBeenCalled();
    expect(copy.document).not.toBe(doc); expect(copy.base.kind).toBe('builtinModel');
  });
});
