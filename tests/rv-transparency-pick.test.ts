// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Raycaster, Scene, Vector3 } from 'three';
import '../src/core/engine/rv-scene-loader';
import { RVTransparency } from '../src/core/engine/rv-transparency';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { materialBlocks } from '../src/core/engine/rv-pick-utils';
import { RaycastManager, RAYCAST_BLOCKED } from '../src/core/engine/rv-raycast-manager';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { bakeAndPlace, group, withComponent } from './fixtures/bake-fixture';

registerComponentSchema('TransparencyPickOwner', {}, { pick: 'select' });
registerComponentSchema('TransparencyPickTarget', {}, { pick: 'select', bake: 'keep' });
registerComponentSchema('TransparencyPickKeep', {}, { pick: 'none', bake: 'keep' });

describe('Transparency and baked picking (bake-picking 17)', () => {
  it.each([
    [false, false], [true, false], [false, true], [true, true],
  ])('preserves pick ownership in both signal states (cloned: %s, inherited owner: %s)', async (cloned, inherited) => {
    const root = group('Root');
    const shell = withComponent(group('Shell'), 'Transparency');
    const cover = new Mesh(new BoxGeometry(), new MeshStandardMaterial()); cover.name = 'Cover'; shell.add(cover);
    if (inherited) {
      const parent = withComponent(group('PickParent'), 'TransparencyPickOwner'); parent.add(shell); root.add(parent);
    } else root.add(shell);
    const behind = withComponent(new Mesh(new BoxGeometry(), new MeshStandardMaterial()), 'TransparencyPickTarget');
    behind.name = 'Behind'; behind.position.z = -3; root.add(behind);
    const bakeRegistry = new BakeRegistry(); const placed = await bakeAndPlace(root, bakeRegistry);
    const instance = cloned ? bakeRegistry.instantiate(placed.baked, group('Placement')) : placed.instance;
    const liveNode = (name: string) => cloned ? instance.nodeOf.get(placed.node(name))! : placed.node(name);
    if (cloned) bakeRegistry.release(placed.instance);
    const scene = new Scene(); scene.add(instance.root); scene.updateMatrixWorld(true);
    const registry = new NodeRegistry(); instance.root.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    const signalStore = new SignalStore(); signalStore.register('Transparent', 'Signals/Transparent', false, 'PLCOutputBool');
    const component = new RVTransparency(liveNode('Shell')); component.SignalTransparent = 'Signals/Transparent';
    const ctx = { registry, signalStore, scene, root: instance.root, transportManager: new RVTransportManager() };
    component.init(ctx); component.onSceneReady(ctx);
    const manager = new RaycastManager(
      { domElement: document.createElement('canvas') }, () => new PerspectiveCamera(), scene, registry,
      { highlight() {}, highlightInstancedMU() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
      { emit() {} },
    );
    manager.addBackend(new PickBackend(bakeRegistry));
    manager.enableHoverType('TransparencyPickOwner', true); manager.enableHoverType('TransparencyPickTarget', true);
    const pick = () => manager.raycastRay(new Vector3(0, 0, 5), new Vector3(0, 0, -1));
    const expectedOpaque = inherited ? liveNode('PickParent') : cloned ? instance.root : null;
    const opaque = pick();
    if (expectedOpaque) expect(opaque?.path).toBe(NodeRegistry.computeNodePath(expectedOpaque));
    else expect(opaque).toBeNull();
    signalStore.set('Transparent', true);
    expect(pick()?.path).toBe(NodeRegistry.computeNodePath(expectedOpaque ?? liveNode('Behind')));
    signalStore.set('Transparent', false);
    expect(pick()).toEqual(opaque);
    component.dispose(); manager.dispose(); bakeRegistry.release(instance); placed.baked.dispose();
  });

  it.each([{ alphaTest: 0.5 }, { opacity: 0.6 }])('FALSE preserves main-model picking for authored %j without a runtime layer', async (authored) => {
    const results: string[] = [];
    for (const transparency of [false, true]) {
      const root = group('Root');
      const shell = withComponent(group('Shell'), transparency ? 'Transparency' : 'TransparencyPickKeep');
      const cover = withComponent(new Mesh(new BoxGeometry(), new MeshStandardMaterial(authored)), 'TransparencyPickKeep');
      cover.name = 'Cover'; shell.add(cover); root.add(shell);
      const behind = withComponent(new Mesh(new BoxGeometry(), new MeshStandardMaterial()), 'TransparencyPickTarget');
      behind.name = 'Behind'; behind.position.z = -3; root.add(behind);
      const bakeRegistry = new BakeRegistry(); const placed = await bakeAndPlace(root, bakeRegistry);
      const scene = new Scene(); scene.add(placed.template); scene.updateMatrixWorld(true);
      const registry = new NodeRegistry(); placed.template.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
      const signalStore = new SignalStore(); signalStore.register('Transparent', 'Signals/Transparent', false, 'PLCOutputBool');
      const original = (placed.node('Cover') as Mesh).material;
      const component = transparency ? new RVTransparency(placed.node('Shell')) : null;
      if (component) {
        component.SignalTransparent = 'Signals/Transparent';
        const ctx = { registry, signalStore, scene, root: placed.template, transportManager: new RVTransportManager() };
        component.init(ctx); component.onSceneReady(ctx);
      }
      const manager = new RaycastManager(
        { domElement: document.createElement('canvas') }, () => new PerspectiveCamera(), scene, registry,
        { highlight() {}, highlightInstancedMU() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
        { emit() {} },
      );
      manager.addBackend(new PickBackend(bakeRegistry)); manager.enableHoverType('TransparencyPickTarget', true);
      const pick = manager.raycastRay(new Vector3(0, 0, 5), new Vector3(0, 0, -1));
      expect(pick?.path).toBe(NodeRegistry.computeNodePath(placed.node('Behind')));
      expect((placed.node('Cover') as Mesh).material).toBe(original);
      results.push(pick!.path);
      component?.dispose(); manager.dispose(); bakeRegistry.release(placed.instance); placed.baked.dispose();
    }
    expect(results[1]).toBe(results[0]);
  });

  it('a Transparency subtree blocks the pick while solid and lets it through while transparent', async () => {
    // Transparency is pick:'none' (plan-2447 triage of the executor STOP on bake-picking 17):
    // its geometry has no pick owner, so the live material decides occlusion.
    const root = group('Root'); const shell = withComponent(group('Shell'), 'Transparency');
    const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial()); mesh.name = 'Cover'; shell.add(mesh); root.add(shell);
    const bakeRegistry = new BakeRegistry(); const placed = await bakeAndPlace(root, bakeRegistry);
    const scene = new Scene(); scene.add(placed.template); scene.updateMatrixWorld(true);
    const live = placed.node('Cover') as Mesh;
    const registry = new NodeRegistry(); placed.template.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    const signalStore = new SignalStore(); signalStore.register('Transparent', 'Signals/Transparent', false, 'PLCOutputBool');
    const component = new RVTransparency(placed.node('Shell')); component.SignalTransparent = 'Signals/Transparent';
    const ctx = { registry, signalStore, scene, root: placed.template, transportManager: new RVTransportManager() };
    component.init(ctx); component.onSceneReady(ctx);
    const backend = new PickBackend(bakeRegistry);
    const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1));
    const hit = () => { const hits: Parameters<PickBackend['raycast']>[1] = []; backend.raycast(ray, hits); return hits[0]; };
    expect(materialBlocks(live.material)).toBe(true);
    expect(backend.resolveHit(hit())).toBe(RAYCAST_BLOCKED);
    signalStore.set('Transparent', true);
    expect(materialBlocks(live.material)).toBe(false);
    expect(backend.resolveHit(hit())).toBeNull();
    signalStore.set('Transparent', false);
    expect(backend.resolveHit(hit())).toBe(RAYCAST_BLOCKED);
    component.dispose(); bakeRegistry.release(placed.instance); placed.baked.dispose();
  });
});
