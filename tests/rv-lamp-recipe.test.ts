// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene, type Object3D } from 'three';
import { RVLamp } from '../src/core/engine/rv-lamp';
import type { RVMovingUnit } from '../src/core/engine/rv-mu';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { prepareAndBake, preparedMaterialsOf } from '../src/core/engine/rv-prepare-and-bake';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { getSourceTemplateMaterial, type RVSource } from '../src/core/engine/rv-source';
import {
  bakeMaterialToAttributes, createUberMaterial, isGeometryUberBaked, isUberMaterial,
} from '../src/core/engine/rv-uber-material';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { bootRealLoaderViewer, dataUrlOf, documentBytes } from './helpers/nested-placement-fixture';

const RED = 0xc1121c;

function box(name: string, color: number) {
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ color }));
  mesh.name = name;
  return mesh;
}

function fixture(explicit: boolean, source = false) {
  const root = new Group();
  root.name = 'Cell';
  const unit = new Group();
  unit.name = 'Unit';
  if (source) unit.userData.realvirtual = { Source: { Enabled: true }, MU: {} };
  const lamp = new Group();
  lamp.name = 'Beacon';
  lamp.userData.realvirtual = { Lamp: {
    Intensity: 1, LampOn: true,
    ...(explicit ? { OnColor: { r: 193 / 255, g: 18 / 255, b: 28 / 255, a: 1 } } : {}),
  } };
  lamp.add(box('Lens', explicit ? 0x008800 : RED));
  unit.add(lamp);
  const peer = box('Peer', 0x808080);
  peer.position.x = 2;
  root.add(unit, peer);
  return root;
}

function expectPeer(root: Object3D) {
  const chunks: Mesh[] = [];
  root.traverse(n => { if (n.userData._rvBakeChunk) chunks.push(n as Mesh); });
  expect(chunks).toHaveLength(1);
  expect(isUberMaterial(chunks[0].material as MeshStandardMaterial)).toBe(true);
  expect(isGeometryUberBaked(chunks[0].geometry)).toBe(true);
  expect(chunks[0].geometry.index!.count).toBe(36);
}

function expectLit(root: Object3D) {
  const lens = root.getObjectByName('Lens') as Mesh;
  const material = (getSourceTemplateMaterial(lens) ?? lens.material) as MeshStandardMaterial;
  expect.soft(material.emissive.getHexString()).toBe('c1121c');
  expect.soft(material.emissiveIntensity).toBe(1);
  expect.soft(isGeometryUberBaked(lens.geometry)).toBe(false);
  expect.soft(isUberMaterial(material)).toBe(false);
}

describe.each([false, true])('Lamp recipe (explicit OnColor = %s)', explicit => {
  it('main load keeps the lens while baking the peer', async () => {
    const data = await objectToGlb(fixture(explicit));
    const { root } = await loadBakedGLB('lamp.glb', new Scene(), { data });
    expectPeer(root);
    expectLit(root);
  });

  it('uses the same recipe in ModelCache and PlacementInstancer', async () => {
    const url = dataUrlOf(await objectToGlb(fixture(explicit)));
    const data = await documentBytes([{ name: 'Placed', id: 'ref', assetId: 'cat:lamp', url }]);
    const { h } = await bootRealLoaderViewer();
    try {
      await h.viewer.loadModel('layout.glb', { data });
      await h.viewer.whenSceneReady();
      const placed = h.viewer.currentModelRoot!.getObjectByName('Placed')!;
      expect(h.viewer.bakeRegistry.instanceOf(placed)).toBeTruthy();
      expectPeer(placed);
      expectLit(placed);
    } finally { h.dispose(); }
  });

  it('lights the Source template and the spawned MU', async () => {
    const data = await objectToGlb(fixture(explicit, true));
    const { root, registry } = await loadBakedGLB('source.glb', new Scene(), { data });
    expectPeer(root);
    const unit = root.getObjectByName('Unit')!;
    const path = registry.getPathForNode(unit)!;
    const source = registry.getComponentsAt(path).find(([type]) => type === 'Source')![1] as RVSource;
    const lens = unit.getObjectByName('Lens') as Mesh;
    expect(lens.material).not.toBe(getSourceTemplateMaterial(lens));
    expectLit(unit);
    const clone = source.spawnMU(true) as RVMovingUnit;
    try {
      expectLit(clone.node);
      expect(lens.material).not.toBe(getSourceTemplateMaterial(lens));
    } finally { clone.dispose(); }
  });
});

it('a Lamp on a mesh leaves its mergeable housing in the same uber chunk as the peer', async () => {
  const root = new Group();
  root.name = 'Cell';
  const lens = box('Lens', RED);
  lens.userData.realvirtual = { Lamp: { Intensity: 1 } };
  const housing = box('Housing', 0x808080);
  // An ordinary unclaimed child inherits Lamp's keep. An explicit merge makes
  // a parent-flag leak observable in the chunk as well as the material pass.
  housing.userData.realvirtual = { BakeRole: 'merge' };
  lens.add(housing);
  root.add(lens, box('Peer', 0x808080));
  const uber = createUberMaterial();
  const asset = await prepareAndBake(root, {
    assetId: 'lamp', renamedNodes: new Map(), signatureState: 'none', uber, isWebGPU: false,
  });
  try {
    expect(housing.material).toBe(uber);
    expect(isGeometryUberBaked(housing.geometry)).toBe(true);
    expect(housing.geometry.hasAttribute('color')).toBe(true);
    expect(asset.chunks.map(c => c.triangles)).toEqual([24]);
    expect(asset.chunks[0].material).toBe(uber);
    expect(asset.keep.map(k => k.mesh.name)).toEqual(['Lens']);
    expect(lens.material).not.toBe(uber);
  } finally { asset.dispose(); uber.dispose(); }
});

it('protects the lens when a peer shares both its material and its geometry', async () => {
  const root = new Group();
  root.name = 'Cell';
  const lens = box('Lens', RED);
  const peer = lens.clone();
  peer.name = 'Peer';
  lens.userData.realvirtual = { Lamp: {} };
  const original = lens.material;
  root.add(peer, lens);
  const uber = createUberMaterial();
  const asset = await prepareAndBake(root, {
    assetId: 'shared', renamedNodes: new Map(), signatureState: 'none', uber, isWebGPU: false,
  });
  try {
    expect(peer.material).toBe(uber);
    expect(isGeometryUberBaked(peer.geometry)).toBe(true);
    expect(isGeometryUberBaked(lens.geometry)).toBe(false);
    expect(lens.material).toBe(original);
    expect(preparedMaterialsOf(asset.template)!.dedup.uniqueMaterials.has(original)).toBe(true);
  } finally { asset.dispose(); uber.dispose(); }
});

it.each(['geometry', 'material'])('guards an already baked lens identified by %s alone', kind => {
  const scene = new Scene();
  const mesh = box('LateLens', 0x00ff00);
  const uber = createUberMaterial();
  if (kind === 'geometry') {
    bakeMaterialToAttributes(mesh, uber, mesh.material);
    delete mesh.userData._rvUberBaked;
    delete mesh.geometry.userData._rvUberBaked;
    mesh.material = new MeshStandardMaterial();
  } else mesh.material = uber;
  scene.add(mesh);
  const registry = new NodeRegistry();
  registry.registerNode(mesh.name, mesh);
  const lamp = new RVLamp(mesh);
  lamp.LampOn = true;
  const warn = vi.spyOn(console, 'warn');
  try {
    lamp.init({ scene, root: scene, registry, signalStore: new SignalStore() } as unknown as Parameters<RVLamp['init']>[0]);
    expect(mesh.material.emissive.getHex()).toBe(kind === 'geometry' ? 0x00ff00 : 0xff0000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('LateLens'));
  } finally { warn.mockRestore(); lamp.dispose(); uber.dispose(); }
});
