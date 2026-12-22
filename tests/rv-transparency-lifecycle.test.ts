// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Scene, type Mesh, type MeshStandardMaterial } from 'three';
import { materials, printedMaterial, transparencyFixture } from './helpers/transparency-fixture';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { TransparencyManager } from '../src/core/engine/rv-transparency-manager';
import { RVTransparency } from '../src/core/engine/rv-transparency';
import { materialLayerOwner } from '../src/core/engine/rv-material-base';
import { disposePlacedRoot, type PlacedRootDisposeHost } from '../src/core/engine/rv-placement-integrate';
import { bakeTree, group, texturedMesh, withComponent } from './fixtures/bake-fixture';

describe('Transparency lifecycle', () => {
  it('releases and forgets a cloned placement before material disposal while its outer owner survives', async () => {
    const asset = group('Asset');
    // The asset root has no bake role; a descendant owner makes Panel a keep mesh.
    const housing = withComponent(group('Housing'), 'Transparency');
    housing.add(texturedMesh('Panel')); asset.add(housing);
    const baked = await bakeTree(asset, { destructive: true });
    const bakeRegistry = new BakeRegistry();
    const instance = bakeRegistry.instantiate(baked, group('Placement'));
    const outer = group('Outer'); outer.add(instance.root);
    const scene = new Scene(); scene.add(outer);
    const registry = new NodeRegistry(); outer.traverse((node) => registry.registerNode(NodeRegistry.computeNodePath(node), node));
    const signalStore = new SignalStore(); signalStore.register('Transparent', 'Signals/Transparent', true, 'PLCOutputBool');
    const events = new EventEmitter<ViewerEvents>();
    const manager = new TransparencyManager();
    const component = new RVTransparency(outer); component.SignalTransparent = 'Signals/Transparent';
    const transportManager = new RVTransportManager(); transportManager.scene = scene;
    const ctx = { registry, signalStore, scene, root: outer, transportManager, events, transparency: { manager } };
    const mesh = instance.root.getObjectByName('Panel') as Mesh;
    expect(instance.identity).toBe(false);
    expect(instance.keep).toEqual([mesh]);
    expect(mesh).not.toBe(baked.keep[0].mesh);
    const base = mesh.material;
    component.init(ctx); component.onSceneReady(ctx);
    const optical = materials(mesh)[0];
    expect(optical).not.toBe(base);
    const disposeOptical = vi.spyOn(optical, 'dispose');
    const disposeBase = vi.spyOn(base as MeshStandardMaterial, 'dispose');
    let installed = mesh.material;
    const write = vi.fn((value: Mesh['material']) => { installed = value; });
    Object.defineProperty(mesh, 'material', { configurable: true, get: () => installed, set: write });
    const beforeRelease = vi.fn(() => {
      expect(mesh.material).toBe(base);
      expect(disposeOptical).toHaveBeenCalledTimes(1);
      expect(disposeBase).not.toHaveBeenCalled();
    });
    const off = bakeRegistry.onRelease(beforeRelease);
    disposePlacedRoot({
      scene, registry, signalStore, transportManager, bakeRegistry, drives: [], logicEngine: null, groups: null,
      placementUberMaterial: null, isWebGPU: false, logicRunState: 'active', registerDeferredLogic() {},
      emit: (type, data) => events.emit(type, data),
    } satisfies PlacedRootDisposeHost, instance.root);
    expect(beforeRelease).toHaveBeenCalledTimes(1);
    expect(instance.released).toBe(true);
    expect(disposeOptical).toHaveBeenCalledTimes(1); expect(disposeBase).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1); expect(write).toHaveBeenCalledWith(base);
    const retained = component as unknown as { targets: Array<{ mesh: Mesh }>; meshes: WeakMap<Mesh, unknown> };
    expect(retained.targets).toHaveLength(0); expect(retained.meshes.has(mesh)).toBe(false);
    expect(materialLayerOwner(mesh)).toBeUndefined();
    expect(manager.size).toBe(1);
    write.mockClear();
    manager.update(); manager.update(); signalStore.set('Transparent', false); component.dispose();
    expect(write).not.toHaveBeenCalled();
    expect(disposeOptical).toHaveBeenCalledTimes(1); expect(disposeBase).toHaveBeenCalledTimes(1);
    off(); baked.dispose();
  });

  it('replays a held signal after reset and refreshes configuration from the base', async () => {
    const h = await transparencyFixture();
    h.set(true);
    const clone = h.panel.material;
    h.reapply.reapplyAll();
    expect(h.panel.material).toBe(clone);
    h.store.restoreValuesSilently(new Map([['Transparent', false]]));
    h.reapply.reapplyAll();
    expect(h.panel.material).toBe(h.original);
    h.store.restoreValuesSilently(new Map([['Transparent', true]]));
    h.reapply.reapplyAll();
    expect(materials(h.panel)[0].transparent).toBe(true);
    h.component.Opacity = 0.5;
    h.component.reapplyConfig();
    expect(materials(h.panel)[0].opacity).toBeCloseTo(0.4);
    h.component.reapplyConfig();
    expect(materials(h.panel)[0].opacity).toBeCloseTo(0.4);
    h.dispose();
    expect(h.reapply.size).toBe(0);
  });

  it('is idempotent on repeated TRUE and disposes exactly one material per toggle, never a texture', async () => {
    const material = printedMaterial();
    const textureDispose = vi.spyOn(material.map!, 'dispose');
    const h = await transparencyFixture({ material });
    const clone = vi.spyOn(material, 'clone');
    for (let i = 0; i < 20; i++) {
      h.set(true);
      const current = materials(h.panel)[0];
      const dispose = vi.spyOn(current, 'dispose');
      expect((current as MeshStandardMaterial).map).toBe(material.map);
      h.component.enforce(true); h.reapply.reapplyAll();
      expect(h.panel.material).toBe(current);
      h.set(false);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(h.panel.material).toBe(h.original);
    }
    expect(clone).toHaveBeenCalledTimes(20);
    expect(textureDispose).not.toHaveBeenCalled();
    h.dispose();
    expect(textureDispose).not.toHaveBeenCalled();
  });

  it('forgets inactive owners during subtree release and bulk clear too', async () => {
    const h = await transparencyFixture();
    h.set(true); h.set(false);
    expect(h.manager.size).toBe(0);
    const retained = h.component as unknown as { targets: unknown[]; meshes: WeakMap<Mesh, unknown> };
    expect(retained.targets).toHaveLength(1);
    h.manager.releaseBelow(h.node);
    expect(retained.targets).toHaveLength(0);
    expect(retained.meshes.has(h.panel)).toBe(false);
    h.manager.clear(); h.manager.clear();
    expect(h.reapply.size).toBe(0);
    h.dispose();
  });

  it.each(['detached', 'unregistered'] as const)('forgets an already retired %s target without restoring or disposing twice', async (retirement) => {
    const h = await transparencyFixture();
    h.set(true);
    const optical = materials(h.panel)[0];
    const dispose = vi.spyOn(optical, 'dispose');
    if (retirement === 'detached') h.panel.removeFromParent();
    else h.registry.unregisterSubtree(h.node);
    optical.dispose();
    let installed = h.panel.material;
    const write = vi.fn((value: Mesh['material']) => { installed = value; });
    Object.defineProperty(h.panel, 'material', { configurable: true, get: () => installed, set: write });
    expect(() => h.manager.update()).not.toThrow();
    const retained = h.component as unknown as { targets: unknown[]; meshes: WeakMap<Mesh, unknown> };
    expect(retained.targets).toHaveLength(0);
    expect(retained.meshes.has(h.panel)).toBe(false);
    expect(materialLayerOwner(h.panel)).toBeUndefined();
    h.component.dispose(); h.component.dispose();
    expect(write).not.toHaveBeenCalled();
    expect(h.panel.material).toBe(optical);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(h.manager.size).toBe(0);
    expect(h.reapply.size).toBe(0);
    h.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    (h.original as MeshStandardMaterial).dispose();
  });
});
