// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getNodeId } from '../src/core/engine/rv-node-id';
import { materialise, opsAfterBaseSwitch } from '../src/core/hmi/scene/rv-scene-edits';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { loadAuthoringModel } from '../src/core/editor/rv-authoring-load';
import { recomposeProjection } from '../src/core/ops/rv-document-projection';
import {
  bindingInFile, componentSaveWorld, header, loadedBinding, POINT_ID,
  resetComponentSaveStorage, SOURCE_ID, SOURCE_PATH, type ComponentSaveWorld,
} from './helpers/scene-component-save-fixture';

let world: ComponentSaveWorld | undefined;
let urlBefore: string;
beforeEach(async () => { urlBefore = location.href; await resetComponentSaveStorage(); });
afterEach(async () => {
  world?.dispose(); world = undefined;
  await resetComponentSaveStorage();
  history.replaceState(history.state, '', urlBefore);
});

// Match bindToSt: component edits enter the scene log through the unified document API.
const add = (w: ComponentSaveWorld) => w.store.document.applyOp({ ...header(), kind: 'addComponent',
  nodePath: w.path(), componentType: 'MotionTarget', fields: { Group: null, Variable: 'P1' } });
const removeOp = (w: ComponentSaveWorld): Extract<RvOp, { kind: 'removeComponent' }> => ({ ...header(), kind: 'removeComponent',
  nodePath: w.path(), componentType: 'MotionTarget', prevFields: structuredClone(w.point().userData.realvirtual.MotionTarget) });
const BASE_REASON = 'A component from the base GLB cannot be removed in a scene.';

async function assertEmptyRoundtrip(w: ComponentSaveWorld) {
  await w.store.applyOp({ ...header(), kind: 'unsetField', nodePath: w.path(), componentType: 'MotionTarget', fieldName: 'Group', prev: null });
  await w.store.applyOp({ ...header(), kind: 'unsetField', nodePath: w.path(), componentType: 'MotionTarget', fieldName: 'Variable', prev: 'P1' });
  expect(materialise(opsAfterBaseSwitch(w.store.document.ops)).overlay.nodes[w.path()]).toEqual({ MotionTarget: {} });
  expect(await w.store.save()).toBe('saved');
  const finalBytes = w.bytes();
  expect(bindingInFile(finalBytes), 'no resurrection of P1 from the intermediate save').toEqual({});
  expect(await loadedBinding(finalBytes)).toEqual({});
  await w.reopen();
  expect(w.store.document.ops).toEqual([]);
  expect(w.point().userData.realvirtual.MotionTarget).toEqual({});
  expect(Object.hasOwn(w.point().userData.realvirtual.MotionTarget, 'Group')).toBe(false);
  expect(Object.hasOwn(w.point().userData.realvirtual.MotionTarget, 'Variable')).toBe(false);
  // exportSceneGlb forces another real bake even if a clean save is a no-op.
  expect(await w.store.exportSceneGlb()).toEqual(finalBytes);
  await w.store.save();
  expect(w.bytes()).toEqual(finalBytes);
}

describe('plan-2646 §9.4 real component save transitions', { timeout: 120_000 }, () => {
  it('12: first save adopts a document while retaining the base/log pair for subsequent unsets', async () => {
    // §9.4 row 12 — RED now at intermediate MotionTarget; fold-only fix still resurrects P1 at final save.
    const w = world = await componentSaveWorld('first-save');
    expect(w.project.documents()).toEqual([]);
    expect(w.point().userData.realvirtual.MotionTarget).toBeUndefined();
    await add(w);
    const log = structuredClone(w.store.document.ops);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ kind: 'addComponent', nodePath: w.path(), fields: { Group: null, Variable: 'P1' } });
    const row = await w.transition();
    expect(w.project.documents()).toHaveLength(1);
    expect(w.store.openDocumentId).toBe(row.id);
    expect(w.project.writes[0].relPath).toBe(row.path);
    expect(w.store.document.ops).toEqual(log);
    expect(bindingInFile(w.bytes())).toEqual({ Variable: 'P1' });
    expect(await loadedBinding(w.bytes())).toEqual({ Variable: 'P1' });
    await assertEmptyRoundtrip(w);
  });

  it('13: Save As with lazy root bytes preserves the source and does not reuse baked output as the log base', async () => {
    // §9.4 row 13 — independent SaveAs branch; RED at intermediate block, then at P1 resurrection after fold alone.
    const w = world = await componentSaveWorld('save-as');
    const sourceBefore = w.project.files.get(SOURCE_PATH)!.slice();
    await add(w);
    const log = structuredClone(w.store.document.ops);
    // Reproduce the supported lazy-cache state, preserving the eager P1 component-origin snapshot.
    // No bake/fold/loader is mocked. Only the optional root-byte cache is evicted.
    (w.store as unknown as { _baseBytes: unknown })._baseBytes = null;
    expect((w.store as unknown as { _baseBytes: unknown })._baseBytes).toBeNull();
    const row = await w.transition();
    expect(row.id).not.toBe(SOURCE_ID);
    expect(row.path).not.toBe(SOURCE_PATH);
    expect(w.store.document.ops).toEqual(log);
    expect(w.project.files.get(SOURCE_PATH)).toEqual(sourceBefore);
    expect(bindingInFile(w.bytes())).toEqual({ Variable: 'P1' });
    expect(await loadedBinding(w.bytes())).toEqual({ Variable: 'P1' });
    await assertEmptyRoundtrip(w);
    expect(w.project.files.get(SOURCE_PATH)).toEqual(sourceBefore);
    expect(w.project.writes.every(write => write.relPath === row.path)).toBe(true);
  });

  it('14: SaveAs removal uses the editorReturn base and active suffix instead of an older addComponent', async () => {
    // §9.4 row 14 — RED initially at the real handover bake; after the fold fix this is a marker/provenance control.
    const w = world = await componentSaveWorld('save-as');
    expect(bindingInFile(w.source)).toBeUndefined();
    await add(w);
    await w.store.baseSwitch();
    const handover = w.store.beginProjectionHandover()!;
    expect(handover).not.toBeNull();
    const editor = new AssetDocument(w.viewer, { id: 'component-editor', name: 'Cell', base: handover.base, adopt: handover.document });
    try {
      const reload = async () => {
        const bytes = await handover.bakeBytes();
        expect(bytes).not.toBeNull();
        expect(bindingInFile(bytes!)).toEqual({ Variable: 'P1' });
        const url = URL.createObjectURL(new Blob([bytes! as unknown as BlobPart], { type: 'model/gltf-binary' }));
        try {
          expect((await loadAuthoringModel(w.viewer as never, url, { preserveDocumentOpen: true, identity: { label: 'Cell' }, keepBaked: true })).ok).toBe(true);
        } finally { URL.revokeObjectURL(url); }
      };
      editor.setReprojectTree(async () => { await reload(); return {}; });
      const exportAuthored = () => exportAssetGlb(w.viewer.currentModelRoot!, 'Cell', undefined, undefined, { registry: w.viewer.registry ?? null });
      handover.setAuthoredSource(exportAuthored);
      expect((await recomposeProjection({ doc: handover.document, projection: 'asset', reload, label: 'Cell' })).status).toBe('ok');
      expect(handover.returnAuthored).toBeDefined();
      if (!handover.returnAuthored) throw new Error('The scene handover must support returning authored bytes');
      expect(await handover.returnAuthored(await exportAuthored())).toBeNull();
    } finally { editor.dispose(); handover.release(); }
    expect((await recomposeProjection({ doc: handover.document, projection: 'scene', replay: 'none', label: 'Cell', reload: () => w.store.reprojectFromBaseBytes() })).status).toBe('ok');
    await w.viewer.whenSceneReady();
    const sw = await w.store.baseSwitch(); await sw.bases.settled();
    expect(w.store.document.ops[0].kind).toBe('addComponent');
    const marker = w.store.document.ops.at(-1)!;
    expect(marker.kind).toBe('editorReturn');
    expect(opsAfterBaseSwitch(w.store.document.ops)).toEqual([]);
    expect(sw.componentKeysOf(marker.id)?.get(POINT_ID)?.has('MotionTarget')).toBe(true);
    const log = structuredClone(w.store.document.ops);
    await w.transition();
    expect(w.store.document.ops).toEqual(log);
    const binding = bindingInFile(w.bytes());
    // D11 (RFC 7396): null fields on base nodes are equivalent to missing fields.
    expect(binding && Object.fromEntries(Object.entries(binding).filter(([, value]) => value !== null))).toEqual({ Variable: 'P1' });
    await assertAtomicBaseRefusal(w);
  });

  for (const kind of ['first-save', 'save-as'] as const) {
    it(`14: ${kind} keeps log-added components removable until a fresh open`, async () => {
      // §9.4 row 14 — RED at saved intermediate block or, after fold alone, its resurrection on removal.
      const w = world = await componentSaveWorld(kind);
      await add(w);
      const log = structuredClone(w.store.document.ops);
      await w.transition();
      expect(bindingInFile(w.bytes())).toEqual({ Variable: 'P1' });
      expect(w.store.document.ops).toEqual(log);
      expect(getNodeId(w.point())).toBe(POINT_ID);
      expect(opsAfterBaseSwitch(w.store.document.ops)).toEqual(w.store.document.ops);
      await expect(w.store.document.applyOp(removeOp(w))).resolves.toBeUndefined();
      expect(w.point().userData.realvirtual).not.toHaveProperty('MotionTarget');
      expect(materialise(opsAfterBaseSwitch(w.store.document.ops)).overlay.nodes).toEqual({});
      await w.store.save();
      expect(bindingInFile(w.bytes())).toBeUndefined();
      await w.reopen();
      expect(w.point().userData.realvirtual).not.toHaveProperty('MotionTarget');
    });

    it(`14: ${kind} freshly opened intermediate file treats MotionTarget as a base component`, async () => {
      // §9.4 row 14 — RED at lost intermediate block; refusal itself is a P1 positive control.
      const w = world = await componentSaveWorld(kind);
      await add(w); await w.transition();
      expect(bindingInFile(w.bytes())).toEqual({ Variable: 'P1' });
      await w.reopen();
      expect(w.store.document.ops).toEqual([]);
      await assertAtomicBaseRefusal(w);
    });

    it(`14: ${kind} preserves genuine base provenance even with a same-name log add and in composites (positive control)`, async () => {
      // §9.4 row 14 — GREEN P1 control: origin comes from base bytes, never just the log or live block.
      const w = world = await componentSaveWorld(kind, { Group: null, Variable: 'BasePoint' });
      await add(w);
      await w.transition();
      await assertAtomicBaseRefusal(w);
    });
  }
});

async function assertAtomicBaseRefusal(w: ComponentSaveWorld) {
  const historyBefore = w.store.document.captureHistory();
  const liveBefore = structuredClone(w.point().userData.realvirtual);
  const bytesBefore = w.bytes();
  const writesBefore = w.project.writes.length;
  const path = w.path();
  expect(getNodeId(w.viewer.registry!.getNodeExact(path)!)).toBe(POINT_ID);
  for (const composite of [false, true]) {
    const remove = removeOp(w);
    const op: RvOp = composite ? { ...header(), kind: 'composite', label: 'Atomic base refusal', ops: [
      { ...header(), kind: 'setField', nodePath: path, componentType: 'IKTarget', fieldName: 'Probe', value: 1, prev: undefined },
      remove,
    ] } : remove;
    await expect(w.store.document.applyOp(op)).rejects.toMatchObject({ message: BASE_REASON, nodePath: path, componentType: 'MotionTarget' });
    expect(w.point().userData.realvirtual).toEqual(liveBefore);
    expect(w.store.document.captureHistory()).toEqual(historyBefore);
    expect(w.bytes()).toEqual(bytesBefore);
    expect(w.project.writes).toHaveLength(writesBefore);
  }
  expect(await w.store.exportSceneGlb()).toEqual(bytesBefore);
  await w.store.save();
  expect(w.bytes()).toEqual(bytesBefore);
}
