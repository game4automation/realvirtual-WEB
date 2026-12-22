// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a (R2, §9) — `SceneSettings.fixedTimeStepHz` survives every save path.
 *
 *  - 250 Hz saved → reloaded → another setting changed and saved → reloaded: still 250,
 *    stored as a NUMBER (documents-projects 3, 6, 7);
 *  - undo / redo of the `setSceneSetting` op fold into the bake exactly like the live
 *    edit (commands-mcp 3: one history step);
 *  - the asset-editor path: `editsBeyondAuthoredTree` carries the setting (the authored
 *    tree has no place for it) and `exportAssetGlb` keeps a root block verbatim;
 *  - unknown fields of the block survive the block writer
 *    (documents-projects 5);
 *  - the Hz display: schema unit `Hz` and the standard number-options editor
 *    (component-model 3, inspector-editors 1, 2, 11).
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { readSceneSettingsFromScene } from '../src/core/hmi/scene/rv-scene-glb-read';
import {
  parseGlbChunks, defaultSceneExtras, ensureDefaultSceneExtras, rebuildGlbWithJson,
} from '../src/core/persistence/rv-glb-chunks';
import { bakeIntoGlb, bakeIsEmpty, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import {
  editsBeyondAuthoredTree, inverseOp, materialise, type SetSceneSettingOp,
} from '../src/core/hmi/scene/rv-scene-edits';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { describeRvOp } from '../src/core/ops/rv-unified-ops';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { getFieldDescriptor } from '../src/core/engine/rv-component-registry';
import { getFieldUnit } from '../src/core/hmi/rv-inspector-helpers';
import { FieldEditor, NumberOptionsEditor } from '../src/core/hmi/rv-field-editors';
import { getSceneSettings, mergeSceneSettingsBlock, writeSceneSettingField } from '../src/core/engine/rv-asset-reference';

const material = new MeshStandardMaterial({ color: 0x445566 });

function buildPlant(): Group {
  const plant = new Group();
  plant.name = 'Plant';
  const floor = new Mesh(new BoxGeometry(1, 1, 1), material);
  floor.name = 'Floor';
  floor.userData.realvirtual = { Conveyor: { Speed: 100 } };
  plant.add(floor);
  return plant;
}

/** The same bytes with an authored `SceneSettings` block in the default scene extras. */
function withSceneSettings(bytes: ArrayBuffer, block: Record<string, unknown>): Uint8Array {
  const chunks = parseGlbChunks(bytes);
  const extras = ensureDefaultSceneExtras(chunks.json as Record<string, unknown>);
  const rv = (extras.realvirtual ??= {}) as Record<string, unknown>;
  rv.SceneSettings = block;
  return rebuildGlbWithJson(chunks);
}

let plantBytes: ArrayBuffer;
beforeEach(async () => { plantBytes = await objectToGlb(buildPlant()); });

async function load(bytes: ArrayBuffer | Uint8Array): Promise<LoadResult> {
  const data = bytes instanceof Uint8Array
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    : bytes.slice(0);
  return loadGLB('plant.glb', new Scene(), { data, preserveHierarchy: true, loadKinematicsSidecar: false });
}

async function bake(bytes: ArrayBuffer | Uint8Array, ops: RvOp[], settings: NonNullable<Parameters<typeof bakeIntoGlb>[3]>['settings']) {
  const source = bytes instanceof Uint8Array
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer : bytes;
  const loaded = await load(source);
  const resolver = makeRegistryBakeResolver(loaded.registry, loaded.composition?.frames ?? []);
  return bakeIntoGlb(source, materialise(ops), resolver, {
    expectedNames: loaded.registry.getGltfNodeNames(), settings,
  });
}

/** The raw `SceneSettings` block of a GLB (the file's own shape, not a reader's view). */
function storedBlock(glb: Uint8Array | ArrayBuffer): Record<string, unknown> | undefined {
  const bytes = glb instanceof Uint8Array ? glb : new Uint8Array(glb);
  const json = parseGlbChunks(bytes).json;
  const rv = defaultSceneExtras(json)?.realvirtual as Record<string, unknown> | undefined;
  return rv?.SceneSettings as Record<string, unknown> | undefined;
}

let n = 0;
function stepOp(value: number | null, prev: number | null): SetSceneSettingOp {
  return { id: `op_step_${++n}`, ts: Date.now(), schemaV: 1, kind: 'setSceneSetting', field: 'fixedTimeStepHz', value, prev };
}

const BASE = { catalogUrls: [] as string[], gridSizeMm: 500 };

describe('fixedTimeStepHz persistence (plan-2330 R2)', () => {
  it('250 Hz save → reload → other setting changed → save → reload keeps 250, stored as a number', async () => {
    const first = await bake(plantBytes, [stepOp(250, null)], { ...BASE });
    expect(first.settingsWritten).toBe(true);
    const block = storedBlock(first.glb);
    expect(block?.fixedTimeStepHz).toBe(250);
    expect(typeof block?.fixedTimeStepHz).toBe('number');

    const reloaded = await load(first.glb);
    const settings = readSceneSettingsFromScene(reloaded.root);
    expect(settings).toMatchObject({ fixedTimeStepHz: 250 });

    // The scene store writes back what it read (+ the grid the user changed): no op.
    const second = await bake(first.glb, [], { ...BASE, ...settings, gridSizeMm: 1000 });
    expect(storedBlock(second.glb)).toMatchObject({ gridSizeMm: 1000, fixedTimeStepHz: 250 });
    const again = await load(second.glb);
    expect(readSceneSettingsFromScene(again.root)).toMatchObject({ gridSizeMm: 1000, fixedTimeStepHz: 250 });
  });

  it('a bake without a settings opinion leaves a stored step alone', async () => {
    const first = await bake(plantBytes, [stepOp(500, null)], { ...BASE });
    const second = await bake(first.glb, [], undefined);
    expect(second.settingsWritten).toBe(false);
    expect(storedBlock(second.glb)?.fixedTimeStepHz).toBe(500);
  });

  it('undo removes the field again, redo restores it (one op, one inverse)', async () => {
    const forward = stepOp(250, null);
    const undo = inverseOp(forward);
    expect(undo).toMatchObject({ kind: 'setSceneSetting', field: 'fixedTimeStepHz', value: null, prev: 250 });
    expect(materialise([forward]).sceneSettings).toEqual({ fixedTimeStepHz: 250 });
    expect(materialise([forward, undo]).sceneSettings).toEqual({ fixedTimeStepHz: null });

    const undone = await bake(plantBytes, [forward, undo], { ...BASE });
    expect(storedBlock(undone.glb)).toBeDefined();
    expect('fixedTimeStepHz' in (storedBlock(undone.glb) ?? {})).toBe(false);
    const redone = await bake(plantBytes, [forward, undo, inverseOp(undo)], { ...BASE });
    expect(storedBlock(redone.glb)?.fixedTimeStepHz).toBe(250);
  });

  it('undo of a change back to the file value writes the file value (prev wins over the base)', async () => {
    const first = await bake(plantBytes, [stepOp(100, null)], { ...BASE });
    const loaded = await load(first.glb);
    const fileSettings = { ...BASE, ...readSceneSettingsFromScene(loaded.root) };
    const change = stepOp(1000, 100);
    const back = await bake(first.glb, [change, inverseOp(change)], fileSettings);
    expect(storedBlock(back.glb)?.fixedTimeStepHz).toBe(100);
  });

  it('a log holding only a step edit is not an empty bake', () => {
    expect(bakeIsEmpty(materialise([stepOp(250, null)]))).toBe(false);
    expect(bakeIsEmpty(materialise([]))).toBe(true);
  });

  it('keeps unknown fields of the block through the block writer', async () => {
    const authored = withSceneSettings(plantBytes, { futureSetting: true, gridSizeMm: 250 });
    const baked = await bake(authored, [stepOp(250, null)], { ...BASE });
    expect(storedBlock(baked.glb)).toMatchObject({ futureSetting: true, fixedTimeStepHz: 250, gridSizeMm: 500 });
    expect(mergeSceneSettingsBlock({ futureSetting: false, fixedTimeStepHz: 100, extra: 1 }, { gridSizeMm: 10 }))
      .toEqual({ futureSetting: false, extra: 1, gridSizeMm: 10 });
  });

  it('asset-editor path: the residue carries the step, the authored export keeps the root block', async () => {
    const residue = editsBeyondAuthoredTree(materialise([stepOp(250, null)]));
    expect(residue.sceneSettings).toEqual({ fixedTimeStepHz: 250 });

    // The editor exports the LOADED root (gltf.scene), whose userData are the scene extras.
    const loaded = await load(withSceneSettings(plantBytes, { gridSizeMm: 500 }));
    writeSceneSettingField(loaded.root, 'fixedTimeStepHz', 250);
    expect(getSceneSettings(loaded.root)).toMatchObject({ gridSizeMm: 500, fixedTimeStepHz: 250 });
    const exported = await exportAssetGlb(loaded.root, 'Plant');
    const reloaded = await load(exported);
    expect(getSceneSettings(reloaded.root)?.fixedTimeStepHz).toBe(250);
    expect(readSceneSettingsFromScene(reloaded.root)).toMatchObject({ fixedTimeStepHz: 250, gridSizeMm: 500 });
  });

  it('labels the history step with the rate', () => {
    expect(describeRvOp(stepOp(250, null))).toBe('Set simulation step to 250 Hz');
  });
});

describe('fixedTimeStepHz display (component-model 3, inspector-editors 1/2/11)', () => {
  it('is a number field in Hz with the schema option list, default 60, bounds 60..1000', () => {
    const d = getFieldDescriptor('SceneSettings', 'fixedTimeStepHz')!;
    expect(d).toMatchObject({ type: 'number', unit: 'Hz', default: 60, min: 60, max: 1000 });
    expect(d.options).toEqual([60, 100, 250, 500, 1000]);
    expect(d.enumMap).toBeUndefined();
    expect(getFieldUnit('SceneSettings', 'fixedTimeStepHz')).toBe('Hz');
  });

  it('renders through the standard number-options editor, also without a stored value', () => {
    const d = getFieldDescriptor('SceneSettings', 'fixedTimeStepHz')!;
    for (const value of [250, undefined, null]) {
      const el = FieldEditor({
        value, onChange() {}, fieldType: 'number', fieldName: 'fixedTimeStepHz', editable: true,
        unit: 'Hz', numberOptions: d.options,
      });
      expect(el?.type).toBe(NumberOptionsEditor);
    }
  });
});
