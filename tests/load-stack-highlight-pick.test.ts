// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, Vector3 } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { RVSource } from '../src/core/engine/rv-source';
import type { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVHighlightManager } from '../src/core/engine/rv-highlight-manager';
import { isPickableMesh } from '../src/core/engine/rv-pick-utils';
import { LOAD_STACK_MESH_MARK } from '../src/core/engine/rv-load-stack-view';
import { LOAD_STACK_PLUGIN_ID } from '../src/features/load-stack.body';
import { getMUDataHandle } from '../src/features/mu-data.body';
import { MuReconciler } from '../src/core/engine/rv-mu-reconciler';
import { isRuntimeHelperNode } from '../src/core/editor/rv-runtime-helper-node';

let handle: TestViewerHandle | null = null;
let reconciler: MuReconciler | null = null;
let highlighter: RVHighlightManager | null = null;
const resources: Array<{ dispose(): void }> = [];
afterEach(() => {
  highlighter?.dispose(); highlighter = null;
  reconciler?.disposeAll(); reconciler = null;
  handle?.dispose(); handle = null;
  for (const resource of resources.splice(0)) resource.dispose();
  vi.restoreAllMocks();
});

async function rig(preplaced = false) {
  handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer; viewer.loop.stop();
  const root = new Group(); root.name = 'PickCell';
  const pallet = new Group(); pallet.name = 'Pallet';
  const id = '30000000-0000-4000-8000-000000000001';
  const cartonId = '30000000-0000-4000-8000-000000000002';
  pallet.userData.realvirtual = {
    NodeId: id, MU: {}, MUData: { Data: '{"qty":24}', Fields: [] },
    LoadStack: { CartonMesh: { type: 'ComponentReference', address: `#${cartonId}`, componentType: '' } },
  };
  const base = new Mesh(new BoxGeometry(1.2, .144, .8), new MeshStandardMaterial());
  base.name = 'PalletMesh';
  base.position.y = .072; pallet.add(base); root.add(pallet);
  const cartonSource = new Mesh(new BoxGeometry(.4, .25, .3), new MeshStandardMaterial());
  cartonSource.name = 'CartonSource';
  cartonSource.userData.realvirtual = { NodeId: cartonId, activeSelf: false };
  pallet.add(cartonSource);
  resources.push(base.geometry, base.material, cartonSource.geometry, cartonSource.material);
  if (!preplaced) {
    const emitter = new Group(); emitter.name = 'Source'; emitter.position.x = 4;
    emitter.userData.realvirtual = { Source: {
      Enabled: true, AutomaticGeneration: false, ThisObjectAsMU: { address: `#${id}` },
    } };
    root.add(emitter);
  }
  // Production loadModel includes prepare, destructive bake, placement and build.
  await viewer.loadModel('load-stack-pick.glb', { data: await objectToGlb(root) });
  await viewer.whenSceneReady();
  let mu: RVMovingUnit;
  if (preplaced) mu = viewer.transportManager!.preplacedMUs[0];
  else {
    const source = viewer.registry!.getByPath<RVSource>('Source', 'PickCell/Source')!;
    mu = source.spawnMU() as RVMovingUnit;
    expect(mu.isInstanced).toBe(false); viewer.transportManager!.mus.push(mu);
  }
  const store = getMUDataHandle(viewer)!.store;
  const frame = () => { expect(viewer.renderFrameForCapture()).toBe(true); };
  const write = (qty: number) => { expect(store.set(mu.id, 'qty', qty, 'test:pick')).toBe(true); frame(); };
  // Same reconciler used by commissioning and planner; register BEFORE the lazy
  // feature's first frame to prove the late hull does not need re-registration.
  reconciler = new MuReconciler({ viewer, getMUs: () => [mu] }); reconciler.reconcile();
  write(24);
  const cartons = mu.node.children.find(n => n.userData[LOAD_STACK_MESH_MARK] === true) as InstancedMesh;
  const hull = mu.node.children.find(n => n.userData[LOAD_STACK_MESH_MARK] === 'pick-hull') as Mesh;
  expect(cartons).toBeInstanceOf(InstancedMesh); expect(hull).toBeInstanceOf(Mesh);
  const path = viewer.registry!.getPathForNode(mu.node)!;
  const matrix = new Matrix4(); cartons.getMatrixAt(16, matrix);
  const local = new Vector3().setFromMatrixPosition(matrix);
  const point = () => { mu.node.updateWorldMatrix(true, true); return mu.node.localToWorld(local.clone()); };
  const pick = () => {
    const target = point();
    viewer.setCameraPose(target.clone().add(new Vector3(0, 0, 3)), target, { projection: 'perspective' });
    frame();
    const rect = viewer.renderer.domElement.getBoundingClientRect();
    return viewer.raycastManager!.raycastForRVNodeDetailed({ clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 });
  };
  const palette = mu.node.getObjectByName('PalletMesh') as Mesh;
  const sourceMesh = mu.node.getObjectByName('CartonSource') as Mesh;
  expect(palette).toBeInstanceOf(Mesh); expect(sourceMesh).toBeInstanceOf(Mesh);
  return { viewer, mu, cartons, hull, path, point, pick, write, frame, palette, sourceMesh };
}

describe('LoadStack highlight and picking through the shared pipeline (plan-2477 R2-5)', () => {
  it.each([false, true])('highlights the pallet but excludes cartons, their source and hull in every geometry-overlay channel (preplaced: %s)', async preplaced => {
    const h = await rig(preplaced);
    expect(isPickableMesh(h.cartons)).toBe(false); expect(isPickableMesh(h.hull)).toBe(false);
    expect(isPickableMesh(h.sourceMesh)).toBe(false); expect(h.sourceMesh.visible).toBe(false);
    expect(isRuntimeHelperNode(h.sourceMesh)).toBe(false); // The authored source must survive saving.
    expect(isRuntimeHelperNode(h.cartons)).toBe(true); expect(isRuntimeHelperNode(h.hull)).toBe(true);
    highlighter = new RVHighlightManager(h.viewer.scene);
    for (const highlight of [
      () => highlighter!.highlight(h.mu.node),
      () => highlighter!.highlightSelection([h.mu.node]),
      () => highlighter!.setAuxEmphasis('load-stack-test', [h.mu.node]),
    ]) {
      highlighter.clearAll();
      highlight();
      const overlays: Mesh[] = [];
      h.viewer.scene.traverse(node => { if ((node as Mesh).isMesh && node.userData._highlightOverlay) overlays.push(node as Mesh); });
      expect(overlays.some(mesh => mesh.geometry === h.palette.geometry)).toBe(true);
      for (const excluded of [h.cartons, h.sourceMesh, h.hull]) {
        expect(overlays.some(mesh => mesh.geometry === excluded.geometry)).toBe(false);
      }
    }
    expect(reconciler!.objectMap.get(h.mu)!.meshes).not.toContain(h.cartons);
    expect(reconciler!.objectMap.get(h.mu)!.meshes).not.toContain(h.hull);
  }, 60_000);

  it.each([false, true])('a click at carton height selects the carrier and obeys visibility/isolation/allow/block gates (preplaced: %s)', async preplaced => {
    const h = await rig(preplaced); const rm = h.viewer.raycastManager!;
    expect(h.pick()).toMatchObject({ path: h.path });
    expect(h.viewer.registry!.getNode(h.path)).toBe(h.mu.node);
    h.mu.node.visible = false; expect(h.pick()).toBeNull(); h.mu.node.visible = true;
    rm.setIsolationGate(() => false); expect(h.pick()).toBeNull(); rm.setIsolationGate(null);
    rm.setAllowFilter(() => false); expect(h.pick()).toBeNull(); rm.setAllowFilter(null);
    const blocked = rm.pickBlocked; rm.pickBlocked = () => true;
    expect(h.pick()).toBeNull(); rm.pickBlocked = blocked;
    const before = h.point(); h.mu.node.position.x += 2; h.frame();
    expect(h.point().x - before.x).toBeCloseTo(2, 6);
    expect(h.pick()).toMatchObject({ path: h.path });
    h.write(1); expect(h.pick()).toBeNull();
    h.write(0); expect(h.hull.visible).toBe(false); expect(h.pick()).toBeNull();
    h.write(24); expect(h.pick()).toMatchObject({ path: h.path });
    const removed = vi.spyOn(rm, 'removeAuxRaycastTarget');
    const geometry = vi.spyOn(h.hull.geometry, 'dispose'); const material = vi.spyOn(h.hull.material as MeshStandardMaterial, 'dispose');
    h.viewer.setPluginUserEnabled(LOAD_STACK_PLUGIN_ID, false);
    expect(removed).toHaveBeenCalledWith(h.hull); expect(geometry).toHaveBeenCalledTimes(1); expect(material).toHaveBeenCalledTimes(1);
    expect(h.hull.parent).toBeNull(); expect(h.pick()).toBeNull();
  }, 60_000);
});
