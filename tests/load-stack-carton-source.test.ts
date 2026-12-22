// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type InstancedMesh } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { RVLoadStack } from '../src/core/engine/rv-load-stack';
import { RVSource } from '../src/core/engine/rv-source';
import { LOAD_STACK_MESH_MARK } from '../src/core/engine/rv-load-stack-view';
import { getProblems, resetProblemsForTests, subscribeProblems } from '../src/core/hmi/problems-store';

let handle: TestViewerHandle | null = null;
let offProblemWait: (() => void) | null = null;
afterEach(() => {
  offProblemWait?.(); offProblemWait = null;
  handle?.dispose(); handle = null; resetProblemsForTests();
});
const CODE = 'load-stack-carton-source-not-mesh';
const problems = () => getProblems().filter(p => p.code === CODE);

/** Scene readiness precedes the lazy runtime's own scene-ready continuation.
 * Observe its regular diagnostic signal without rendering or spawning an MU.
 */
function whenSourceProblemReported(): Promise<void> {
  return new Promise(resolve => {
    const check = () => {
      if (problems().length === 0) return;
      offProblemWait?.(); offProblemWait = null;
      resolve();
    };
    offProblemWait = subscribeProblems(check);
    check();
  });
}

async function fixture(usePrimitiveBody = false): Promise<ArrayBuffer> {
  const cell = new Group(); cell.name = 'Cell';
  const pallet = new Group(); pallet.name = 'Pallet'; cell.add(pallet);
  const primitive = new Group(); primitive.name = 'CartonPrimitive'; pallet.add(primitive);
  const palletId = '24770000-0000-4000-8000-000000000011';
  const cartonId = '24770000-0000-4000-8000-000000000012';
  const bodyId = '24770000-0000-4000-8000-000000000013';
  pallet.userData.realvirtual = {
    NodeId: palletId, MU: {}, MUData: { Data: '{"sku":"A","qty":4}' },
    LoadStack: { CartonMesh: { type: 'ComponentReference', address: `#${usePrimitiveBody ? bodyId : cartonId}`, componentType: '' } },
  };
  // MU keep wins over Primitive's merge role: its body survives as a Mesh.
  // The Primitive concept node itself is still a Group with no mesh of its own.
  primitive.userData.realvirtual = { NodeId: cartonId, Primitive: { Shape: 'Box' } };
  const body = new Mesh(new BoxGeometry(.4, .25, .3), new MeshStandardMaterial());
  const shape = new Group(); shape.name = '_Shape'; primitive.add(shape);
  body.name = 'ShapeMesh'; body.userData.realvirtual = { NodeId: bodyId };
  body.visible = false; shape.add(body);
  const base = new Mesh(new BoxGeometry(1.2, .144, .8), new MeshStandardMaterial());
  base.name = 'PalletMesh'; pallet.add(base);
  const source = new Group(); source.name = 'Source'; cell.add(source);
  source.userData.realvirtual = { Source: { Enabled: true, AutomaticGeneration: false,
    ThisObjectAsMU: { type: 'ComponentReference', address: `#${palletId}`, componentType: '' } } };
  try { return await objectToGlb(cell); }
  finally { for (const mesh of [base, body]) { mesh.geometry.dispose(); mesh.material.dispose(); } }
}

describe('LoadStack non-mesh carton diagnostic through the production bake', () => {
  it('uses a Primitive _Shape/ShapeMesh inside the MU after loading without a diagnostic', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer; viewer.loop.stop(); resetProblemsForTests();
    await viewer.loadModel('primitive-body-carton.glb', { data: await fixture(true) });
    await viewer.whenSceneReady();
    const config = viewer.registry!.getAll<RVLoadStack>('LoadStack')[0].instance;
    const body = config.CartonMesh as Mesh;
    expect(body.isMesh).toBe(true);
    expect(body.name).toBe('ShapeMesh');
    expect(body.parent?.name).toBe('_Shape');
    expect(body.parent?.parent?.name).toBe('CartonPrimitive');
    const source = viewer.registry!.getAll<RVSource>('Source')[0].instance;
    const mu = source.spawnMU()!;
    expect(mu.isInstanced).toBe(false);
    viewer.transportManager!.mus.push(mu); viewer.renderFrameForCapture();
    const cartons = mu.node.children.find(n => n.userData[LOAD_STACK_MESH_MARK]) as InstancedMesh;
    expect(cartons).toBeTruthy(); expect(cartons.count).toBe(4);
    // Compare the actual source vertices, not just the generic geometry type.
    expect(Array.from(cartons.geometry.getAttribute('position').array))
      .toEqual(Array.from(body.geometry.getAttribute('position').array));
    expect(problems()).toEqual([]);
  }, 60_000);

  it('warns once per template, retains the fallback and retires on repair, removal and model change', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer; viewer.loop.stop(); resetProblemsForTests();
    await viewer.loadModel('non-mesh-carton.glb', { data: await fixture() });
    await viewer.whenSceneReady();
    await whenSourceProblemReported();
    const config = viewer.registry!.getAll<RVLoadStack>('LoadStack')[0].instance;
    const source = viewer.registry!.getAll<RVSource>('Source')[0].instance;
    const invalid = config.CartonMesh!;
    expect(invalid.name).toBe('CartonPrimitive');
    expect((invalid as Mesh).isMesh).not.toBe(true);
    expect(problems()).toHaveLength(1); // Also before any MU is spawned.
    const frame = () => viewer.renderFrameForCapture();
    const spawn = () => {
      const mu = source.spawnMU()!; expect(mu.isInstanced).toBe(false);
      viewer.transportManager!.mus.push(mu); frame();
      return mu;
    };
    const a = spawn(), b = spawn(); frame();
    expect(problems()).toHaveLength(1);
    expect(problems()[0]).toMatchObject({ severity: 'warning', componentType: 'LoadStack',
      nodePath: viewer.registry!.getPathForNode(invalid), detail: expect.stringContaining('Set LoadStack.CartonMesh') });
    expect(problems()[0].detail).toContain('_Shape/ShapeMesh');
    expect(problems()[0].detail).toContain('replaces that body');
    expect(getProblems().filter(p => p.code !== CODE)).toEqual([]);
    const finding = problems()[0];
    for (const mu of [a, b]) {
      const mesh = mu.node.children.find(n => n.userData[LOAD_STACK_MESH_MARK]) as InstancedMesh;
      expect(mesh).toBeTruthy(); expect(mesh.count).toBe(4); expect(mesh.visible).toBe(true);
      expect(mesh.geometry.type).toBe('BoxGeometry');
    }
    config.reapplyConfig('CartonMesh'); frame();
    expect(problems()).toEqual([finding]);
    config.CartonMesh = config.node.getObjectByName('PalletMesh')!;
    expect((config.CartonMesh as Mesh).isMesh).toBe(true);
    config.reapplyConfig('CartonMesh'); frame(); expect(problems()).toEqual([]);
    config.CartonMesh = invalid; config.reapplyConfig('CartonMesh'); frame();
    expect(problems()).toHaveLength(1);
    config.CartonMesh = null; config.reapplyConfig('CartonMesh'); frame();
    expect(problems()).toEqual([]); // An intentional fallback is valid.
    config.CartonMesh = invalid; config.reapplyConfig('CartonMesh'); frame();
    expect(problems()).toHaveLength(1);
    const plugin = viewer.getPlugin('load-stack-runtime')!;
    plugin.onDeactivate?.(viewer); expect(problems()).toEqual([]);
    plugin.onActivate?.(viewer); await viewer.whenSceneReady();
    await whenSourceProblemReported(); frame();
    expect(problems()).toHaveLength(1);
    const empty = new Group(); empty.name = 'NextModel';
    await viewer.loadModel('next.glb', { data: await objectToGlb(empty) });
    await viewer.whenSceneReady(); frame(); expect(problems()).toEqual([]);
  }, 60_000);
});
