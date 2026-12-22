// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { bindFixture, editScene, run, PLACEMENT_ID, SCENE_ID } from './helpers/bind-admission-fixture';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { getAssetOverrides, setAssetOverrides, setAssetReference, type AssetOverrides } from '../src/core/engine/rv-asset-reference';

import { removePlannerPlacements } from '../src/plugins/layout-planner/point-delete';
import { Group, Vector3 } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { computeCodeHash } from '../src/core/engine/rv-parametric-hash';
import { buildVariant } from '../src/core/engine/rv-parametric-family';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { registerLocalInputUrl } from '../src/core/engine/rv-script-trust';
import { jsonNodes, makeInner, makeOuter, innerDataUrl, CELL_REF_NODE_ID, dataUrlOf } from './helpers/nested-placement-fixture';
import { initSceneStore } from '../src/core/hmi/scene/scene-store-singleton';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { bakeIntoGlb } from '../src/core/hmi/scene/rv-scene-glb-bake';
import type { ProblemInput } from '../src/core/hmi/problems-store';

let parametricUrl: string | null = null;
const boot = bindFixture(root => {
  if (parametricUrl) setAssetReference(root.children[0], { assetId: 'cat:cell', path: parametricUrl });
});

it.each(['missing', 'not-a-reference'] as const)('2675 C: save skips a recordless placement patch whose base target is %s', async target => {
  const root = new Group(); root.name = 'Layout2675';
  const placementId = 'nid-2675-session';
  setNodeId(root, target === 'missing' ? 'nid-2675-layout' : placementId);
  const edits = materialise([{ id: 'op2675-session-patch', ts: 1, schemaV: 1, kind: 'setField',
    nodePath: 'Session2675', componentType: 'Drive', fieldName: 'TargetSpeed', value: 450, prev: 200 }]);
  expect(edits.placements).toEqual([]);
  const problems: ProblemInput[] = [];
  const result = await bakeIntoGlb(await objectToGlb(root), edits, {
    locate: () => null,
    livePlacementIdOf: path => path === 'Session2675' ? placementId : null,
  }, { integrationProblems: problems });
  expect(result.placementsUpdated).toBe(0);
  if (target === 'not-a-reference') {
    expect(problems).toContainEqual(expect.objectContaining({ code: 'override-orphaned', detail: expect.stringContaining(placementId) }));
    expect(result.warnings).toContainEqual(expect.stringContaining(placementId));
  } else expect(problems).toEqual([]);
  expect(jsonNodes(result.glb).some(node =>
    (node.extras as { realvirtual?: { Drive?: unknown } } | undefined)?.realvirtual?.Drive !== undefined)).toBe(false);
});

it('9.2 A / 9.3 / 9.4: delete history preserves the live block separately from the original record', { timeout: 180_000 }, async () => {
  const w = await boot();
  await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
  ensurePlannerCommandsRegistered();
  await editScene(w);
  const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!);
  const root = () => w.planner.getPlacedRootById(PLACEMENT_ID)!;
  const block = structuredClone(getAssetOverrides(root()));
  expect(block).not.toBeNull();
  const n = w.store.document.opCount;
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  const capturedOps = [...w.store.document.ops];
  const snapshot = structuredClone(capturedOps);
  expect(w.store.document.opCount).toBe(n + 1);
  for (let i = 0; i < 3; i++) {
    await w.store.undo(); await w.viewer.whenSceneReady();
    expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(record);
    expect(getAssetOverrides(root())).toEqual(block);
    expect(getAssetOverrides(root())?.byAddress).not.toBe(block?.byAddress);
    let speed: unknown;
    root().traverse(node => { if (node.name === 'Slide') speed = node.userData.realvirtual?.Drive?.TargetSpeed; });
    expect(speed).toBe(450);
    if (i < 2) { await w.store.redo(); expect(root()).toBeNull(); }
  }
  expect(capturedOps).toEqual(snapshot);
  expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(record);
});

it('9.5: explicit null suppresses stale record overrides; missing payload uses the record', { timeout: 180_000 }, async () => {
  const w = await boot();
  await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
  await editScene(w);
  const root = w.planner.getPlacedRootById(PLACEMENT_ID)!;
  const overrides = structuredClone(getAssetOverrides(root)) as AssetOverrides;
  const record = { ...w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!, assetOverrides: overrides };
  w.planner.removePlacementById(PLACEMENT_ID);
  await w.planner.placeFromRecord(record, null);
  expect(getAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!)).toBeNull();
  expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(record);
  w.planner.removePlacementById(PLACEMENT_ID);
  await w.planner.placeFromRecord(record);
  expect(getAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!)).toEqual(overrides);
  setAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!, null);
  expect(record.assetOverrides).toEqual(overrides);
});

it('9.8: record restore owns an independent block and preserves it through delete/undo', { timeout: 180_000 }, async () => {
  const w = await boot();
  await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
  ensurePlannerCommandsRegistered();
  await editScene(w);
  const record = {
    ...structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!),
    assetOverrides: structuredClone(getAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!))!,
  };
  const before = structuredClone(record);
  w.planner.removePlacementById(PLACEMENT_ID);
  const apply = w.planner.placements._applyOverrides.bind(w.planner.placements);
  const spy = vi.spyOn(w.planner.placements, '_applyOverrides').mockImplementation((instance, spec) => {
    expect(getAssetOverrides(instance.root)).toEqual(before.assetOverrides);
    expect(instance.root.userData.realvirtual.AssetOverrides.byAddress['#nid-slide'].Drive)
      .not.toBe(record.assetOverrides.byAddress['#nid-slide'].Drive);
    expect(instance.root.userData.realvirtual.AssetOverrides.byAddress['#nid-slide'].Drive)
      .not.toBe(spec.overrides!.byAddress['#nid-slide'].Drive);
    apply(instance, spec);
  });
  // Boot/layout restore has only the record, with no separate live payload.
  try {
    await w.planner.placeFromRecord(record);
    expect(spy).toHaveBeenCalledOnce();
  } finally { spy.mockRestore(); }
  await w.viewer.whenSceneReady();
  const root = w.planner.getPlacedRootById(PLACEMENT_ID)!;
  const own = getAssetOverrides(root)!;
  expect(own).toEqual(record.assetOverrides);
  expect(own.byAddress).not.toBe(record.assetOverrides.byAddress);
  expect(root.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(450);
  expect(record).toEqual(before);
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  await w.store.undo(); await w.viewer.whenSceneReady();
  const restored = w.planner.getPlacedRootById(PLACEMENT_ID)!;
  expect(getAssetOverrides(restored)).toEqual(own);
  expect(getAssetOverrides(restored)?.byAddress).not.toBe(own.byAddress);
  expect(restored.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(450);
  expect(record).toEqual(before);
  expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(before);
});

for (const restore of ['delete/undo', 'record restore'] as const) {
  const test = restore === 'record restore' ? it.fails : it;
  test(
  `${restore === 'record restore' ? 'pre-existing (LOP #771): ' : ''}field edit after undo reaches the own block before the next delete (${restore})`,
  { timeout: 180_000 }, async () => {
    const w = await boot();
    await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
    ensurePlannerCommandsRegistered();
    await editScene(w);
    const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!);
    if (restore === 'record restore') {
      const stored = { ...record,
        assetOverrides: structuredClone(getAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!))! };
      w.planner.removePlacementById(PLACEMENT_ID);
      await w.planner.placeFromRecord(stored);
      await w.viewer.whenSceneReady();
    }
    await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
    await w.store.undo(); await w.viewer.whenSceneReady();
    await editScene(w, 650);
    await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
    await w.store.undo(); await w.viewer.whenSceneReady();
    const root = w.planner.getPlacedRootById(PLACEMENT_ID)!;
    // Undo must retain the reference so subsequent edits reach the own block.
    expect(getAssetOverrides(root)?.byAddress['#nid-slide'].Drive.TargetSpeed).toBe(650);
    expect(root.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(650);
  },
  );
}

for (const savedFirst of [false, true]) {
  it(`9.7: ${savedFirst ? 'file' : 'session'} override survives delete/undo, written bytes and fresh store`, { timeout: 180_000 }, async () => {
    const w = await boot();
    await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
    ensurePlannerCommandsRegistered();
    await editScene(w);
    if (savedFirst) {
      expect(await w.store.save()).toBe('saved');
      await w.store.openDocument(SCENE_ID, { updateUrl: false });
      await w.viewer.whenSceneReady();
    }
    const block = getAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!);
    await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
    await w.store.undo(); await w.viewer.whenSceneReady();
    expect(await w.store.save()).toBe('saved');
    const placement = jsonNodes(w.project.files.get('Layout2650.glb')!).find(node =>
      (node.extras as { realvirtual?: { AssetOverrides?: unknown } } | undefined)?.realvirtual?.AssetOverrides);
    expect(placement).toBeDefined();
    expect((placement!.extras as { realvirtual: { AssetOverrides: unknown } }).realvirtual.AssetOverrides).toEqual(block);
    w.store.dispose();
    setSceneStore(null as unknown as SceneStore);
    w.store = initSceneStore(w.viewer);
    await w.store.openDocument(SCENE_ID, { updateUrl: false }); await w.viewer.whenSceneReady();
    const root = w.planner.getPlacedRootById(PLACEMENT_ID)!;
    expect(getAssetOverrides(root)).toEqual(block);
    let speed: unknown;
    root.traverse(node => { if (node.name === 'Slide') speed = node.userData.realvirtual?.Drive?.TargetSpeed; });
    expect(speed).toBe(450);
  });
}

for (const afterUndo of [false, true]) {
  it(`9.6: copy ${afterUndo ? 'after delete/undo' : 'baseline'} saves and reloads the same no-original fallback`, { timeout: 180_000 }, async () => {
    const w = await boot();
    await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
    ensurePlannerCommandsRegistered();
    await editScene(w); expect(await w.store.save()).toBe('saved');
    await w.store.openDocument(SCENE_ID, { updateUrl: false }); await w.viewer.whenSceneReady();
    if (afterUndo) {
      await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
      await w.store.undo(); await w.viewer.whenSceneReady();
    }
    const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!);
    w.viewer.selectionManager.selectPaths([w.viewer.registry!.getPathForNode(w.planner.getPlacedRootById(PLACEMENT_ID)!)!]);
    expect(w.planner.copySelected()).toBe(1);
    await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
    const fieldOps = () => w.store.document.ops.flatMap(op => op.kind === 'composite' ? op.ops : [op])
      .filter(op => op.kind === 'setField' || op.kind === 'unsetField');
    const fieldsBeforePaste = structuredClone(fieldOps());
    const ids = await w.planner.pasteClipboard(); expect(ids).toHaveLength(1);
    const copy = w.planner.store.getSnapshot().placed.find(p => p.id === ids[0])!;
    expect(copy.assetOverrides ?? null).toEqual(record.assetOverrides ?? null);
    expect(copy).not.toHaveProperty('liveAssetOverrides');
    const assertCopy = () => {
      const root = w.planner.getPlacedRootById(ids[0])!;
      expect(getAssetOverrides(root)).toBeNull();
      expect(root.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(200);
    };
    assertCopy();
    // The fallback copies no ordinary field edits to the new placement address.
    expect(fieldOps()).toEqual(fieldsBeforePaste);
    expect(await w.store.save()).toBe('saved');
    const savedCopy = jsonNodes(w.project.files.get('Layout2650.glb')!).find(node =>
      (node.extras as { realvirtual?: { NodeId?: string } } | undefined)?.realvirtual?.NodeId === ids[0]);
    expect(savedCopy).toBeDefined();
    expect((savedCopy!.extras as { realvirtual: Record<string, unknown> }).realvirtual.AssetOverrides).toBeUndefined();
    w.store.dispose();
    setSceneStore(null as unknown as SceneStore);
    w.store = initSceneStore(w.viewer);
    await w.store.openDocument(SCENE_ID, { updateUrl: false }); await w.viewer.whenSceneReady();
    assertCopy();
    expect(fieldOps()).toEqual([]);
  });
}

it('9.5: multi-delete captures all roots before mutation and restores in one step', { timeout: 180_000 }, async () => {
  const w = await boot();
  await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
  await editScene(w);
  const first = w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!;
  const own = getAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!);
  const second = { ...first, id: 'nid-2670-second', label: 'Second2670' };
  await w.planner.placeFromRecord(second, own);
  const ids = [first.id, second.id];
  const roots = ids.map(id => w.planner.getPlacedRootById(id)!);
  const n = w.store.document.opCount;
  await removePlannerPlacements(w.viewer, w.planner.store, ids, roots,
    id => { // Removing the first must not corrupt the already captured second block.
      if (id === first.id) setAssetOverrides(roots[1], null);
      w.planner.removePlacementById(id);
    }, () => {}, true);
  expect(w.store.document.opCount).toBe(n + 1);
  await w.store.undo(); await w.viewer.whenSceneReady();
  expect(w.store.document.opCount).toBe(n);
  for (const id of ids) expect(getAssetOverrides(w.planner.getPlacedRootById(id)!)).toEqual(own);
});

it('9.5: unavailable root omits the live payload and retains record fallback', { timeout: 180_000 }, async () => {
  const w = await boot();
  await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
  await editScene(w);
  const own = getAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!)!;
  w.planner.store.updateAssetOverrides(PLACEMENT_ID, own);
  const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!);
  await removePlannerPlacements(w.viewer, w.planner.store, [PLACEMENT_ID], [],
    id => w.planner.removePlacementById(id), () => {}, true);
  const last = w.store.document.ops[w.store.document.ops.length - 1];
  expect(JSON.stringify(last)).not.toContain('liveAssetOverrides');
  await w.store.undo(); await w.viewer.whenSceneReady();
  expect(getAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!)).toEqual(own);
  expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(record);
});

for (const kind of ['B', 'C-parametric-store', 'C-full-store'] as const) {
  it(`9.2 ${kind}: original record and live parametric variant remain separate across new deletions`, { timeout: 180_000 }, async () => {
    const asset = makeInner();
    const family = new Group(); family.name = 'Family2670'; setNodeId(family, 'fam2670');
    const parts = new Group(); parts.name = '_Parts'; parts.scale.setScalar(0.001); family.add(parts); asset.add(family);
    // A snap node survives the destructive bake; an unreferenced empty marker does not.
    const markerName = 'Snap-XP-conv';
    const code = `function generate(v, parts) { return { instances: [], nodes: [{name:'${markerName}',positionMm:[v.L,0,0]}], components: [], messages: [] }; }`;
    // Keep the family NodeId written above: assembly requires it for named generated nodes.
    family.userData.realvirtual.ParametricComponent = { ApiVersion: 1,
      Params: [{ Name: 'L', Type: 'number', Min: 0, Max: 1000, Default: 100 }],
      Values: { L: 100 }, Code: code, CodeHash: await computeCodeHash(code) };
    const base = await buildVariant(family);
    expect(base).toMatchObject({ ok: true });
    if (!base.ok) throw new Error(JSON.stringify(base.error));
    family.add(base.root);
    family.userData.realvirtual.ParametricComponent.BakedInputHash = base.inputs.inputHash;
    parametricUrl = dataUrlOf(await objectToGlb(asset));
    const release = registerLocalInputUrl(parametricUrl);
    try {
      const w = await boot();
      await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
      ensurePlannerCommandsRegistered();
      const parameter: AssetOverrides = { byAddress: { '#fam2670': { ParametricComponent: { Values: { L: 300 } } } } };
      const live: AssetOverrides = kind === 'B' ? structuredClone(parameter) : {
        byAddress: { ...structuredClone(parameter.byAddress), '#nid-slide': { Drive: { TargetSpeed: 450 } } },
      };
      w.planner.store.updateAssetOverrides(PLACEMENT_ID, kind === 'C-full-store' ? structuredClone(live) : structuredClone(parameter));
      const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!);
      setAssetOverrides(w.planner.getPlacedRootById(PLACEMENT_ID)!, structuredClone(live));
      for (let i = 0; i < 2; i++) {
        await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
        await w.store.undo(); await w.viewer.whenSceneReady();
        const root = w.planner.getPlacedRootById(PLACEMENT_ID)!;
        expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(record);
        expect(getAssetOverrides(root)).toEqual(live);
        const restoredFamily = root.getObjectByName('Family2670')!;
        expect(restoredFamily).toBeDefined();
        const marker = restoredFamily.getObjectByName(markerName)!;
        expect(marker).toBeDefined();
        // Generated nodes use the PartsRoot mm frame; measure metres in the family frame.
        expect(restoredFamily.worldToLocal(marker.getWorldPosition(new Vector3())).x).toBeCloseTo(0.3);
        expect(root.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(kind === 'B' ? 200 : 450);
      }
    } finally { release(); parametricUrl = null; }
  });
}

for (const format of ['byNodeId', 'byPath'] as const) {
  it(`9.8: legacy ${format} survives two independent delete/undo commands`, { timeout: 180_000 }, async () => {
    const w = await boot();
    await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
    ensurePlannerCommandsRegistered();
    const legacy = { [format]: { [format === 'byNodeId' ? 'nid-slide' : 'Slide']: { Drive: { TargetSpeed: 450 } } } };
    const record = { ...structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!),
      assetOverrides: legacy as unknown as AssetOverrides };
    const before = structuredClone(record);
    w.planner.removePlacementById(PLACEMENT_ID);
    const apply = w.planner.placements._applyOverrides.bind(w.planner.placements);
    const spy = vi.spyOn(w.planner.placements, '_applyOverrides').mockImplementation((instance, spec) => {
      const own = getAssetOverrides(instance.root)!;
      if (format === 'byNodeId') expect(own.byAddress['#nid-slide'].Drive.TargetSpeed).toBe(450);
      else expect(own.legacyByPath?.Slide.Drive.TargetSpeed).toBe(450);
      const stored = instance.root.userData.realvirtual.AssetOverrides[format === 'byNodeId' ? 'byAddress' : 'byPath'];
      const source = (spec.overrides as unknown as typeof legacy)[format];
      expect(stored).not.toBe(legacy[format]);
      expect(stored).not.toBe(source);
      expect(stored[format === 'byNodeId' ? '#nid-slide' : 'Slide'].Drive)
        .not.toBe(source[format === 'byNodeId' ? 'nid-slide' : 'Slide'].Drive);
      apply(instance, spec);
    });
    try {
      await w.planner.placeFromRecord(record);
      expect(spy).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
    await w.viewer.whenSceneReady();
    for (let i = 0; i < 3; i++) {
      const root = w.planner.getPlacedRootById(PLACEMENT_ID)!;
      expect(root.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(450);
      expect(getAssetOverrides(root)?.byAddress['#nid-slide'].Drive.TargetSpeed).toBe(450);
      expect(getAssetOverrides(root)?.legacyByPath).toBeUndefined();
      expect(record).toEqual(before);
      expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(before);
      if (i < 2) {
        await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
        await w.store.undo(); await w.viewer.whenSceneReady();
      }
    }
  });
}

it('9.5: outer routed value wins while the nested own block survives outer delete/undo', { timeout: 180_000 }, async () => {
  const innerOwn: AssetOverrides = { byAddress: { '#nid-slide': { Drive: { TargetSpeed: 300 } } } };
  const outer = makeOuter('Machine2670', [{ name: 'Cell_1', id: CELL_REF_NODE_ID,
    url: await innerDataUrl(), planner: true, assetId: 'cat:inner2670' }]);
  setAssetOverrides(outer.getObjectByName('Cell_1')!, structuredClone(innerOwn));
  parametricUrl = dataUrlOf(await objectToGlb(outer));
  const release = registerLocalInputUrl(parametricUrl);
  try {
    const w = await boot();
    await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
    ensurePlannerCommandsRegistered();
    const outerOwn: AssetOverrides = { byAddress: { [`${CELL_REF_NODE_ID}#nid-slide`]: { Drive: { TargetSpeed: 450 } } } };
    const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!);
    w.planner.removePlacementById(PLACEMENT_ID);
    await w.planner.placeFromRecord(record, outerOwn);
    await w.viewer.whenSceneReady();
    for (let i = 0; i < 2; i++) {
      const root = w.planner.getPlacedRootById(PLACEMENT_ID)!;
      const inner = root.getObjectByName('Cell_1')!;
      expect(inner.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(450);
      expect(getAssetOverrides(root)).toEqual(outerOwn);
      expect(getAssetOverrides(inner)).toEqual(innerOwn);
      expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(record);
      if (i === 0) {
        await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
        await w.store.undo(); await w.viewer.whenSceneReady();
      }
    }
  } finally { release(); parametricUrl = null; }
});
