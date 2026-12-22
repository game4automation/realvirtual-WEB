// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { primitiveDefaults, registerPrimitiveComponent } from '../src/core/engine/rv-primitive';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { geometryRecipeRefusal, getGeometryRecipeWriter, isGeometryRecipeField, registerGeometryRecipeWriter, clearGeometryRecipeProblems, type GeometryRecipeWriter } from '../src/core/editor/rv-geometry-recipe';
import { getProblems } from '../src/core/hmi/problems-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { makeArenaViewerStub } from './helpers/editor-arena-fixture';

function fixture() {
  const scene = new Scene();
  const root = new Group(); root.name = 'Asset'; scene.add(root);
  const owner = new Object3D(); owner.name = 'Body'; root.add(owner);
  owner.userData.realvirtual = { Primitive: primitiveDefaults('Box'), Other: { Value: 1 } };
  const shape = new Object3D(); shape.name = '_Shape'; owner.add(shape);
  const registry = new NodeRegistry();
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const state = { state: 'detached' };
  const viewer = makeArenaViewerStub({ scene, registry, currentModelRoot: root, runtime: state, simTime: 0 }) as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer);
  return { viewer, doc, owner, root, state, path: 'Asset/Body' };
}
const documents: ReturnType<typeof fixture>['doc'][] = [];
function setup() { const f = fixture(); documents.push(f.doc); return f; }

beforeEach(() => { registerPrimitiveComponent(); registerGeometryRecipeWriter('primitive', null); clearGeometryRecipeProblems(); });
afterEach(() => { for (const doc of documents.splice(0)) doc.dispose(); registerGeometryRecipeWriter('primitive', null); clearGeometryRecipeProblems(); });

describe('generic geometry recipe write seam (plan-2347 R1/R2)', () => {
  it('resolves component instance keys and leaves non-recipe fields alone', () => {
    expect(isGeometryRecipeField('Primitive_2', 'Length')).toBe(true);
    expect(isGeometryRecipeField('Primitive', 'GeometryHash')).toBe(false);
    expect(isGeometryRecipeField('Other', 'Length')).toBe(false);
    expect(geometryRecipeRefusal(null, null, '', 'Other', 'Length')).toBeNull();
  });

  it('explains Community, HMI, placement, test-run and simulation refusals', () => {
    const f = setup();
    const reason = () => geometryRecipeRefusal(f.viewer, f.doc, f.path, 'Primitive', 'Length');
    expect(reason()?.reason).toBe('Shape editing is not available in this edition');
    expect(getGeometryRecipeWriter('primitive')).toBeNull();
    registerGeometryRecipeWriter('primitive', async () => {});
    expect(reason()).toBeNull();
    expect(geometryRecipeRefusal(f.viewer, null, f.path, 'Primitive', 'Length')?.reason).toBe('Shape is edited in the asset editor');
    const lock = f.doc.tryLock('test-run');
    expect(reason()?.reason).toBe('Stop the test run to change the shape');
    f.doc.unlock(lock);
    f.state.state = 'running';
    expect(reason()?.reason).toBe('Stop the test run to change the shape');
    f.state.state = 'detached';
    f.root.userData.realvirtual = { AssetReference: { assetId: 'placed', providerId: 'project', sourceId: 'local' } };
    expect(reason()?.code).toBe('primitive-override-refused');
    expect(reason()?.reason).toContain('open it (descend)');
  });

  it('routes setField, setFieldAwaited and unsetField to one writer; raw undo/redo/replay never do', async () => {
    const f = setup();
    const writer = vi.fn(async (req: Parameters<GeometryRecipeWriter>[0]) => {
      await req.doc.applyOp(req.reset
        ? { ...assetOpHeader(), kind: 'unsetField', nodePath: req.nodePath, componentType: req.componentType, fieldName: req.fieldName, prev: req.prev }
        : { ...assetOpHeader(), kind: 'setField', nodePath: req.nodePath, componentType: req.componentType, fieldName: req.fieldName, value: req.value, prev: req.prev });
    });
    registerGeometryRecipeWriter('primitive', writer);
    await f.doc.setField(f.path, 'Primitive', 'Length', 1100, 1000);
    await f.doc.setFieldAwaited(f.path, 'Primitive', 'Width', 600, 500);
    f.doc.unsetField(f.path, 'Primitive', 'Height', 500);
    await f.doc.whenIdle();
    expect(writer.mock.calls.map(([req]) => [req.fieldName, req.reset])).toEqual([['Length', false], ['Width', false], ['Height', true]]);
    await f.doc.setFieldAwaited(f.path, 'Other', 'Value', 2, 1);
    const ops = structuredClone(f.doc.toDraft().ops);
    await f.doc.undo(); await f.doc.redo();
    const replay = setup(); await replay.doc.replayOps(ops);
    expect(writer).toHaveBeenCalledTimes(3);
    expect(replay.owner.userData.realvirtual.Primitive.Length).toBe(1100);
  });

  it('refuses unavailable writes without changing extras, history or calling a writer', async () => {
    const f = setup();
    const before = JSON.stringify(f.owner.userData);
    await expect(f.doc.setField(f.path, 'Primitive', 'Length', 2000, 1000)).rejects.toThrow('not available');
    await expect(f.doc.setFieldAwaited(f.path, 'Primitive', 'Length', 2000, 1000)).rejects.toThrow('not available');
    f.doc.unsetField(f.path, 'Primitive', 'Length', 1000); await f.doc.whenIdle();
    expect(JSON.stringify(f.owner.userData)).toBe(before);
    expect(f.doc.ops).toHaveLength(0);
  });

  it('reports override refusal and refuses hand-attach on the declared generated child', async () => {
    const f = setup();
    registerGeometryRecipeWriter('primitive', vi.fn());
    f.owner.userData.realvirtual.AssetReference = { assetId: 'foreign', providerId: 'project', sourceId: 'local' };
    await expect(f.doc.setFieldAwaited(f.path, 'Primitive', 'Length', 2000, 1000)).rejects.toThrow('placed content');
    expect(getProblems().some(p => p.code === 'primitive-override-refused' && p.severity === 'warning')).toBe(true);
    delete f.owner.userData.realvirtual.AssetReference;
    await expect(f.doc.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath: `${f.path}/_Shape`, componentType: 'Sensor', fields: {} })).rejects.toThrow('Body');
    expect(getProblems().some(p => p.code === 'primitive-manual-attach')).toBe(true);
    expect(f.doc.ops).toHaveLength(0);
  });
});
