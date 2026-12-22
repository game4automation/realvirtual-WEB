// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { getComponentInstances } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVWebStartLayout } from '../src/core/engine/rv-web-start-layout';
import { DOCUMENT_ROOT_COMPONENT_REFUSAL } from '../src/core/engine/rv-placed-content';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { materialise, inverseOp, editsBeyondAuthoredTree } from '../src/core/hmi/scene/rv-scene-edits';
import { rootComponentsBeforeOps, type SetRootComponentFieldOp } from '../src/core/hmi/scene/rv-root-component-edits';
import { bakeIntoGlb } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { defaultSceneExtras, parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import { projectedOps } from '../src/core/ops/rv-document-projection';
import type { RvCompositeOp } from '../src/core/ops/rv-unified-ops';
import '../src/core/engine/rv-showcase';

let seq = 0;
const header = () => ({ id: `root_op_${++seq}`, ts: seq, schemaV: 1 as const });
const fieldOp = (field: string, value: unknown, prev: unknown): SetRootComponentFieldOp => ({
  ...header(), kind: 'setRootComponentField', component: 'WebStartLayout', field, value, prev,
});

function fixture() {
  const scene = new Scene(), root = new Group();
  root.name = 'Document'; scene.add(root);
  root.userData.realvirtual = { WebStartLayout: { Mode: 'commissioning' } };
  const registry = new NodeRegistry();
  registry.registerNode('Document', root);
  registry.registerDocument(root);
  const live = new RVWebStartLayout(root);
  live.init();
  registry.register('WebStartLayout', 'Document', live);
  const viewer = {
    scene, currentModelRoot: root, registry, documentOpenId: 1,
    signalStore: null, transportManager: null,
    currentModelUrl: 'root-component-op.glb', getPlugin() {},
    on: () => () => {}, emit() {}, markRenderDirty() {},
  } as unknown as RVViewer;
  return { root, live, registry, store: new SceneStore(viewer) };
}

describe('root component field op (plan-2523)', () => {
  it('reconstructs first prev through composites and bakes it over bytes already containing the results', async () => {
    const first = fieldOp('SpeedFactor', 2, undefined);
    const second = fieldOp('SpeedFactor', 3, 2);
    const mode = fieldOp('Mode', 'hmi', 'commissioning');
    const command: RvCompositeOp = { ...header(), kind: 'composite', label: 'Set fields', ops: [first, second, mode] };
    const basis = rootComponentsBeforeOps([command]);
    expect(rootComponentsBeforeOps(JSON.parse(JSON.stringify([command])))).toEqual(basis);
    expect(basis.WebStartLayout).toHaveProperty('SpeedFactor', undefined);
    expect(basis.WebStartLayout?.Mode).toBe('commissioning');
    expect(materialise([command]).rootComponents).toEqual({ WebStartLayout: { SpeedFactor: 3, Mode: 'hmi' } });
    expect(editsBeyondAuthoredTree(materialise([command])).rootComponents).toEqual(materialise([command]).rootComponents);
    expect(projectedOps([command], 'asset')).toEqual([command]);
    expect(inverseOp(first)).toMatchObject({ kind: first.kind, value: undefined, prev: 2 });

    const json = { asset: { version: '2.0' }, scene: 1, scenes: [{ nodes: [] }, {
      nodes: [], extras: { realvirtual: { WebStartLayout: { SpeedFactor: 3, Mode: 'hmi', Enabled: false }, Other: { keep: true } } },
    }] };
    const bytes = rebuildGlbWithJson({ json, bytes: new Uint8Array(), restOffset: 0 });
    const { glb } = await bakeIntoGlb(bytes, materialise([]), { locate: () => null }, { rootComponentBase: basis });
    const saved = defaultSceneExtras(parseGlbChunks(glb).json)?.realvirtual as Record<string, unknown>;
    expect(saved.WebStartLayout).toEqual({ Mode: 'commissioning', Enabled: false });
    expect(saved.Other).toEqual({ keep: true });
    const applied = await bakeIntoGlb(bytes, materialise([command]), { locate: () => null }, { rootComponentBase: basis });
    const appliedRv = defaultSceneExtras(parseGlbChunks(applied.glb).json)?.realvirtual as Record<string, unknown>;
    expect(appliedRv.WebStartLayout).toEqual({ SpeedFactor: 3, Mode: 'hmi', Enabled: false });
    expect(appliedRv.Other).toEqual({ keep: true });
  });

  it('routes root fields into one history step and undo removes an absent field and restores the live default', async () => {
    const { root, live, store } = fixture();
    const defaultSpeed = live.SpeedFactor;
    try {
      await store.withTransaction('Set fields', async () => {
        await store.applyOp({ ...header(), kind: 'setField', nodePath: 'Document', componentType: 'WebStartLayout', fieldName: 'SpeedFactor', value: 2, prev: undefined });
        await store.applyOp({ ...header(), kind: 'setField', nodePath: 'Document', componentType: 'WebStartLayout', fieldName: 'Mode', value: 'hmi', prev: 'commissioning' });
      });
      expect(store.document.opCount).toBe(1);
      expect(materialise(store.document.ops).overlay.nodes).toEqual({});
      expect(live.SpeedFactor).toBe(2); expect(live.Mode).toBe('hmi');
      await store.document.undo();
      expect(root.userData.realvirtual.WebStartLayout).toEqual({ Mode: 'commissioning' });
      expect(live.SpeedFactor).toBe(defaultSpeed); expect(live.Mode).toBe('commissioning');
      await store.document.redo();
      expect(live.SpeedFactor).toBe(2); expect(live.Mode).toBe('hmi');
    } finally { store.dispose(); }
  });

  it('keeps the exact refusal for a non-root-scoped component before mutation or recording', async () => {
    const { root, store } = fixture();
    try {
      const before = structuredClone(root.userData.realvirtual);
      await expect(store.applyOp({ ...header(), kind: 'setField', nodePath: 'Document', componentType: 'RobotIK', fieldName: 'TCP', value: null, prev: undefined }))
        .rejects.toThrow(DOCUMENT_ROOT_COMPONENT_REFUSAL);
      expect(store.document.opCount).toBe(0);
      expect(root.userData.realvirtual).toEqual(before);
    } finally { store.dispose(); }
  });
});

it('routes Showcase root edits with undo and redo', async () => {
  const { root, store } = fixture();
  try {
    await store.applyOp({ ...header(), kind: 'setField', nodePath: 'Document', componentType: 'Showcase', fieldName: 'Category', value: 'robotics', prev: undefined });
    expect(store.document.ops[0]?.kind).toBe('setRootComponentField');
    expect(root.userData.realvirtual.Showcase.Category).toBe('robotics');
    await store.document.undo();
    expect(root.userData.realvirtual.Showcase?.Category).toBeUndefined();
    await store.document.redo();
    expect(root.userData.realvirtual.Showcase.Category).toBe('robotics');
  } finally { store.dispose(); }
});

it('adds an absent root component in one step and removes its live instance on undo', async () => {
  const { root, registry, store } = fixture();
  try {
    await store.withTransaction('Add Showcase', async () => {
      for (const [field, value] of Object.entries({ Category: '', Order: 100, Featured: false, TryThis: [] })) {
        await store.applyOp({ ...header(), kind: 'setRootComponentField', component: 'Showcase',
          field, value, prev: undefined, componentWasAbsent: true });
      }
    });
    expect(store.document.opCount).toBe(1);
    expect(root.userData.realvirtual.Showcase.Order).toBe(100);
    expect(registry.getComponentsAt('Document').some(([type]) => type === 'Showcase')).toBe(true);
    expect(getComponentInstances(root)).toContain(registry.getComponentsAt('Document').find(([type]) => type === 'Showcase')?.[1]);
    await store.document.undo();
    expect(root.userData.realvirtual).not.toHaveProperty('Showcase');
    expect(registry.getComponentsAt('Document').some(([type]) => type === 'Showcase')).toBe(false);
    await store.document.redo();
    expect(root.userData.realvirtual.Showcase.Order).toBe(100);
    expect(registry.getComponentsAt('Document').some(([type]) => type === 'Showcase')).toBe(true);
  } finally { store.dispose(); }
});
