// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { render } from '@testing-library/react';
import { Box3, Group, Object3D, Scene, Vector3 } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { findWebPivotMarker } from '../src/core/engine/rv-placement-pivot';
import { getCapabilities, getSchemaDefaults, getTypesWithCapability, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { placementExtras } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { setupPlanner, internals } from './_layout-planner-async-harness';
import { group, uberMesh } from './fixtures/bake-fixture';
import { documentBytes, referenceNode } from './helpers/nested-placement-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { ComponentSection } from '../src/core/hmi/rv-component-section';

const uber = new RVUberMaterial(false);
const entry = { id: 'mount-test', name: 'Mount test', category: 'robot' as const, glbUrl: 'blob:mount-test' };
const planners: ReturnType<typeof setupPlanner>[] = [];
afterEach(() => { for (const h of planners.splice(0)) h.plugin.dispose(); });

function asset(marked: boolean | 'root' = true): Group {
  const root = group('Robot');
  root.add(uberMesh(uber, 'Body', [3, -1, 4]));
  const marker = new Object3D();
  // Deliberately not a Snap-* node: only the component can claim this node for bake.
  marker.name = 'Mount';
  marker.position.set(2, 2, 5);
  if (marked === 'root') root.userData.realvirtual = { WebPivot: {} };
  else if (marked) marker.userData.realvirtual = { WebPivot: {} };
  root.add(marker);
  return root;
}

async function planner(marked: boolean | 'root' = true, loadAsset?: (url: string) => Group) {
  localStorage.clear();
  const h = setupPlanner();
  planners.push(h);
  const loader = { loadAsync: async (url: string) => ({ scene: loadAsset ? loadAsset(url) : asset(marked) }) } as unknown as GLTFLoader;
  h.plugin.placements.setModelCache(new ModelCache(loader, { uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }) }));
  const registry = new BakeRegistry();
  const result = await loadGLB('layout.glb', new Scene(), {
    data: await documentBytes([]), referenceResolver: (async () => null) as never,
    deferPlacements: true, bakeRegistry: registry,
    bakePickPort: createPickBuildPort({ createWorker: () => null }), loadKinematicsSidecar: false,
  });
  const v = h.viewer as unknown as Record<string, unknown>;
  h.viewer.scene.add(result.root);
  Object.assign(v, { currentModel: result.root, registry: result.registry, signalStore: result.signalStore,
    transportManager: result.transportManager, bakeRegistry: registry });
  h.plugin.onModelLoaded(result, h.viewer as never);
  h.viewer.getPlugin.mockImplementation((id?: string) => id === 'layout-planner' ? h.plugin as never : undefined);
  await h.plugin.whenPlacementsMaterialized();
  return { h, registry };
}

describe('WebPivot contact placement and compose (plan-2317)', () => {
  it.each([[0, 0], [2.5, 40]])('layout.place at y=%s, yaw=%s survives save and compose at the mounting point', async (y, ry) => {
    const { h, registry } = await planner();
    h.plugin.store.getSnapshot().catalogs.set('test', { entries: [entry] } as never);
    const commands = new CommandRegistry();
    ensurePlannerCommandsRegistered(commands);
    const placed = await commands.execute<{ id: string }>('layout.place', { catalogId: entry.id, x: 7, y, z: 9, ry }, { origin: 'mcp', viewer: h.viewer as never });
    expect(placed.ok, JSON.stringify(placed)).toBe(true);
    const record = h.plugin.store.getSnapshot().placed[0];
    const root = internals(h.plugin)._objectMap.get(record.id)!;
    root.updateMatrixWorld(true);
    const mount = findWebPivotMarker(root)!;
    expect(mount, 'component-only marker survives the bake').not.toBeNull();
    expect(registry.instanceOf(root)).not.toBeNull();
    expect(mount.getWorldPosition(new Vector3()).distanceTo(new Vector3(7, y, 9))).toBeLessThan(0.0001);
    const before = new Box3().setFromObject(root);

    const saved = group('Layout');
    const reference = new Object3D();
    reference.name = record.label!;
    setNodeId(reference, record.id);
    reference.position.fromArray(record.position);
    reference.rotation.set(...record.rotation.map((v) => v * Math.PI / 180) as [number, number, number]);
    reference.userData.realvirtual = placementExtras(record);
    saved.add(reference);
    const bytes = await objectToGlb(asset());
    const reloaded = await loadGLB('saved.glb', new Scene(), {
      data: await objectToGlb(saved),
      referenceResolver: (async () => ({ bytes, url: 'blob:mount-test', sha256: '', signatureState: 'none' })) as never,
      bakeRegistry: new BakeRegistry(), bakePickPort: createPickBuildPort({ createWorker: () => null }), loadKinematicsSidecar: false,
    });
    reloaded.root.updateMatrixWorld(true);
    const back = findWebPivotMarker(reloaded.root.getObjectByName(record.label!)!)!;
    expect(back).not.toBeNull();
    expect(back.getWorldPosition(new Vector3()).distanceTo(new Vector3(7, y, 9))).toBeLessThan(0.0001);
    const after = new Box3().setFromObject(reloaded.root);
    expect(after.min.distanceTo(before.min)).toBeLessThan(0.0001);
    expect(after.max.distanceTo(before.max)).toBeLessThan(0.0001);
  });

  it('direct marked placement honors Y; unmarked placement retains the legacy floor result', async () => {
    const { h } = await planner();
    const id = await h.plugin.placeComponent(entry, [7, 3, 9]);
    const root = internals(h.plugin)._objectMap.get(id)!;
    root.updateMatrixWorld(true);
    expect(findWebPivotMarker(root)!.getWorldPosition(new Vector3()).toArray()).toEqual([7, 3, 9]);
    const plain = await planner(false);
    const legacyId = await plain.h.plugin.placeComponent(entry, [7, 3, 9]);
    const legacy = internals(plain.h.plugin)._objectMap.get(legacyId)!;
    legacy.updateMatrixWorld(true);
    expect(new Box3().setFromObject(legacy).min.y).toBe(0);
    expect(legacy.position.toArray()).toEqual([7, 0, 9]);
  });

  it('a WebPivot authored on the asset root travels to the placement root', async () => {
    const { h } = await planner('root');
    const id = await h.plugin.placeComponent(entry, [7, 3, 9]);
    const root = internals(h.plugin)._objectMap.get(id)!;
    expect(findWebPivotMarker(root)).toBe(root);
    expect(root.position.toArray()).toEqual([7, 3, 9]);
  });

  it.each([false, true])('an unmarked assembly keeps its frame pose through place and compose (robot root marker=%s)', async (rootMarker) => {
    const assemblyEntry = { ...entry, id: 'assembly-test', name: 'Assembly', glbUrl: 'blob:assembly-test' };
    const robotUrl = 'blob:nested-robot';
    function robot(): Group {
      const root = group('Robot');
      root.add(uberMesh(uber, 'Body', [0, 0.5, 0]));
      if (rootMarker) root.userData.realvirtual = { WebPivot: {} };
      else {
        const mount = new Object3D();
        mount.name = 'Mount';
        mount.userData.realvirtual = { WebPivot: {} };
        root.add(mount);
      }
      return root;
    }
    function assembly(): Group {
      const root = group('Assembly');
      // Keep the frame node as a snap port so its world transform is observable
      // after both bakes. Its footprint contains the nested robot's geometry.
      const frame = uberMesh(uber, 'Snap-YN-frame', [0, 0.5, 0]);
      frame.geometry.scale(20, 1, 20);
      root.add(frame);
      root.add(referenceNode('NestedRobot', 'nid-nested-robot', robotUrl, true, [5, 2, 0]));
      return root;
    }
    const { h, registry } = await planner(false, (url) => url === robotUrl ? robot() : assembly());
    const id = await h.plugin.placeComponent(assemblyEntry, [7, 3, 9]);
    const record = h.plugin.store.getSnapshot().placed.find((p) => p.id === id)!;
    const placed = internals(h.plugin)._objectMap.get(id)!;
    placed.updateMatrixWorld(true);
    const nested = placed.getObjectByName('NestedRobot')!;
    expect(registry.instanceOf(nested), 'nested robot materialized through the instancer').not.toBeNull();
    expect(findWebPivotMarker(nested)).not.toBeNull();
    expect(findWebPivotMarker(placed), 'the robot mount belongs to the nested asset').toBeNull();
    // Unmarked direct placement keeps legacy Y, even after nested materialization.
    expect(placed.position.toArray()).toEqual([7, 0, 9]);
    const before = placed.getObjectByName('Snap-YN-frame')!.getWorldPosition(new Vector3());
    expect(before.toArray()).toEqual([7, 0.5, 9]);
    const boundsBefore = new Box3().setFromObject(placed);

    const saved = group('Layout');
    const reference = new Object3D();
    reference.name = record.label!;
    setNodeId(reference, record.id);
    reference.position.fromArray(record.position);
    reference.userData.realvirtual = placementExtras(record);
    saved.add(reference);
    const assemblyBytes = await objectToGlb(assembly());
    const robotBytes = await objectToGlb(robot());
    const reloaded = await loadGLB('saved-assembly.glb', new Scene(), {
      data: await objectToGlb(saved),
      referenceResolver: (async (ref: { assetId: string }) => ref.assetId === assemblyEntry.id
        ? { bytes: assemblyBytes, url: assemblyEntry.glbUrl, sha256: '', signatureState: 'none' }
        : { bytes: robotBytes, url: robotUrl, sha256: '', signatureState: 'none' }) as never,
      bakeRegistry: new BakeRegistry(), bakePickPort: createPickBuildPort({ createWorker: () => null }), loadKinematicsSidecar: false,
    });
    reloaded.root.updateMatrixWorld(true);
    const back = reloaded.root.getObjectByName(record.label!)!;
    expect(findWebPivotMarker(back)).toBeNull();
    expect(findWebPivotMarker(back.getObjectByName('NestedRobot')!)).not.toBeNull();
    expect(back.getObjectByName('Snap-YN-frame')!.getWorldPosition(new Vector3()).distanceTo(before)).toBeLessThan(0.0001);
    const boundsAfter = new Box3().setFromObject(back);
    expect(boundsAfter.min.distanceTo(boundsBefore.min)).toBeLessThan(0.0001);
    expect(boundsAfter.max.distanceTo(boundsBefore.max)).toBeLessThan(0.0001);
  });

  it('normal component authoring supports the empty Unity marker, undo, redo and GLB round trip', async () => {
    expect(getTypesWithCapability('authorable')).toContain('WebPivot');
    expect(getCapabilities('WebPivot').claimsNode).toBe(true);
    // plan-2592: the one (web-only) field is MountHeight, mm, default 0 = today's floor placement.
    expect(Object.keys(loadSchemaFromSpec('WebPivot'))).toEqual(['MountHeight']);
    expect(loadSchemaFromSpec('WebPivot').MountHeight).toMatchObject({ type: 'number', unit: 'mm', default: 0, min: 0, max: 20000 });
    const model = group('Asset');
    const mount = new Object3D();
    mount.name = 'Mount';
    model.add(mount);
    const scene = new Scene();
    scene.add(model);
    const registry = new NodeRegistry();
    model.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    const viewer = { scene, registry, signalStore: null, transportManager: null,
      get currentModelRoot() { return model; }, markRenderDirty() {}, markShadowsDirty() {}, emit() {}, rebuildGroupedBvh() {} };
    const doc = scratchAssetDocument(viewer);
    try {
      expect(doc.addComponent(NodeRegistry.computeNodePath(mount), 'WebPivot', getSchemaDefaults('WebPivot'))).toBe('WebPivot');
      await doc.whenIdle();
      expect(mount.userData.realvirtual.WebPivot).toEqual({ MountHeight: 0 });
      const header = render(createElement(ComponentSection, {
        nodePath: NodeRegistry.computeNodePath(mount), componentType: 'WebPivot',
        data: mount.userData.realvirtual.WebPivot, overriddenFields: new Set<string>(), consumedOnly: true,
        onFieldEdit() {}, onFieldReset() {}, onResetComponent() {}, viewer: null, signalStore: null,
      }));
      expect(header.container.textContent).toContain('WebPivot');
      header.unmount();
      await doc.undo();
      expect(findWebPivotMarker(model)).toBeNull();
      await doc.redo();
      const back = await gltfLoader.parseAsync(await objectToGlb(model), '');
      expect(findWebPivotMarker(back.scene)?.name).toBe('Mount');
    } finally { doc.dispose(); }
  });
});
