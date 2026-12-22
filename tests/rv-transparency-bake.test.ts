// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Scene, type BufferAttribute, type Material } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { getCapabilities, getTypesWhere, registerCapabilities } from '../src/core/engine/rv-component-registry';
import { applyUberMaterial } from '../src/core/engine/rv-uber-material';
import { TransparencyManager } from '../src/core/engine/rv-transparency-manager';
import '../src/core/engine/rv-transparency'; // registers the factory
import type { RVTransparency } from '../src/core/engine/rv-transparency';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { processExtras, disposeComponentsInSubtree } from '../src/core/engine/rv-scene-loader';
import { buildInitContext } from '../src/core/engine/rv-init-context';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { slotCommand } from '../src/core/engine/rv-slot-io';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { bakeTree, group, withComponent } from './fixtures/bake-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';

function model(transparency: boolean) {
  const root = group('Root');
  const node = withComponent(group('Housing'), transparency ? 'Transparency' : 'Group');
  const material = new MeshStandardMaterial({ color: 0x336699 });
  const panel = new Mesh(new BoxGeometry(), material); panel.name = 'Panel'; node.add(panel);
  root.add(node);
  const floor = new Mesh(new BoxGeometry(), material); floor.name = 'Floor'; floor.position.y = -2; root.add(floor);
  return { root, node, panel, floor, material };
}

describe('Transparency bake role and uber ownership', () => {
  it('a production GLB load keeps untextured descendants out of the uber pass and counts the keep delta', async () => {
    const source = model(true);
    const bytes = await new GLTFExporter().parseAsync(source.root, { binary: true }) as ArrayBuffer;
    const manager = new TransparencyManager();
    const loaded = await loadBakedGLB('transparency.glb', new Scene(), { data: bytes, transparency: { manager } });
    const panel = loaded.root.getObjectByName('Panel') as Mesh;
    expect(panel.isMesh).toBe(true); expect((panel.material as Material).name).not.toBe('__rvUberMaterial');
    expect(panel.geometry.getAttribute('rmPacked')).toBeUndefined();
    const before = await bakeTree(model(false).root);
    const after = loaded.bakedAsset!;
    expect(before.keep.length).toBe(0); expect(after.keep.length).toBe(1);
    console.info('[plan-2447] synthetic Housing keep meshes: 0 -> 1 (+1); no installation node changed');
    expect(getTypesWhere((c) => c.ownsMaterial)).toContain('Transparency');
    expect(getCapabilities('Transparency')).toMatchObject({ bake: 'keep', ownsMaterial: true });
    disposeComponentsInSubtree(loaded.registry, loaded.root); manager.clear(); before.dispose();
  });

  it('does not change the bytes of models without a material owner, including Lamp', async () => {
    const make = () => {
      const h = model(false);
      const lens = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ emissive: 0xff0000 }));
      withComponent(lens, 'Lamp'); lens.name = 'Lens'; h.root.add(lens); return h;
    };
    // Control: the capability table without any material owner, then with the
    // newly registered capability. Neither model declares Transparency.
    const prepare = async (ownsMaterial: boolean) => {
      registerCapabilities('Transparency', { bake: 'keep', ownsMaterial, authorable: true, pick: 'none', ui: { filter: 'Visual', category: 'hmi' } });
      const h = make();
      const lens = h.root.getObjectByName('Lens') as Mesh;
      const result = applyUberMaterial(h.root, new Set([h.material, lens.material as MeshStandardMaterial]));
      return bakeTree(h.root, { uber: result.sharedMaterial });
    };
    const a = await prepare(false);
    let b: Awaited<ReturnType<typeof bakeTree>>;
    try { b = await prepare(true); }
    finally { registerCapabilities('Transparency', { bake: 'keep', ownsMaterial: true, authorable: true, pick: 'none', ui: { filter: 'Visual', category: 'hmi' } }); }
    const buffers = (baked: typeof a) => baked.chunks.map((chunk) => ({
      index: Array.from(chunk.geometry.getIndex()!.array),
      attributes: Object.fromEntries(Object.entries(chunk.geometry.attributes).map(([key, attr]) => [key, Array.from((attr as BufferAttribute).array)])),
    }));
    expect(buffers(a)).toEqual(buffers(b));
    expect(a.keep.map((k) => k.path)).toEqual(b.keep.map((k) => k.path));
    a.dispose(); b.dispose();
  });

  it('protects shared geometry and suffixed capability owners in the uber pre-scan', () => {
    const h = model(true);
    h.node.userData.realvirtual = { Transparency_1: {} };
    h.floor.geometry = h.panel.geometry;
    const original = h.panel.geometry;
    const unique = new Set<Material>([h.material]);
    applyUberMaterial(h.root, unique);
    expect(h.panel.geometry).toBe(original); expect(original.getAttribute('rmPacked')).toBeUndefined();
    expect(h.floor.geometry).not.toBe(original); expect(h.floor.geometry.getAttribute('rmPacked')).toBeDefined();
    expect(h.panel.material).toBe(h.material);
    expect(unique.has(h.material)).toBe(true);
  });

  it('two placements of one baked asset switch independently', async () => {
    const baked = await bakeTree(model(true).root, { destructive: true });
    const bakeRegistry = new BakeRegistry();
    const scene = new Scene(); const a = group('A'), b = group('B'); scene.add(a, b);
    const ia = bakeRegistry.instantiate(baked, a), ib = bakeRegistry.instantiate(baked, b);
    const manager = new TransparencyManager(); const registry = new NodeRegistry(); const signalStore = new SignalStore();
    const transportManager = new RVTransportManager(); transportManager.scene = scene;
    const ctx = buildInitContext({ scene, registry, signalStore, transportManager, transparency: { manager } });
    processExtras(a, ctx); processExtras(b, ctx);
    const get = (root: typeof a) => registry.getComponentsAt(NodeRegistry.computeNodePath(root.getObjectByName('Housing')!))
      .find(([type]) => type === 'Transparency')![1] as RVTransparency;
    const ca = get(a), cb = get(b); const baseB = ib.keep[0].material;
    slotCommand(ca, 'SignalTransparent', true); manager.update();
    expect((ia.keep[0].material as Material).transparent).toBe(true); expect(ib.keep[0].material).toBe(baseB);
    expect((baseB as Material).transparent).toBe(false);
    ca.dispose(); cb.dispose(); bakeRegistry.release(ia); bakeRegistry.release(ib); baked.dispose();
  });
});
