// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { beforeAll, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { installGlbFileReader } from './helpers/robot-derived-tcp-fixture';

beforeAll(installGlbFileReader);

function group(name: string, child: Object3D): Group {
  const root = new Group();
  root.name = name;
  return root.add(child);
}

function meshWithMarker(id?: string): Mesh {
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
  mesh.name = 'Housing';
  if (id) setNodeId(mesh, id);
  const marker = new Object3D();
  marker.name = 'Marker';
  setNodeId(marker, 'marker-id');
  return mesh.add(marker);
}

function geometryCounts(glb: ArrayBuffer) {
  const { meshes = [] } = parseGlbChunks(glb).json as { meshes?: { primitives: unknown[] }[] };
  return {
    meshes: meshes.length,
    primitives: meshes.reduce((sum, mesh) => sum + mesh.primitives.length, 0),
  };
}

async function checkRoundTrip(root: Object3D, mesh: Mesh) {
  mesh.updateMatrix();
  const expectedMatrix = mesh.matrix.clone();
  const expectedId = getNodeId(mesh);
  const glb = await exportAssetGlb(root, 'Assembly');
  expect(geometryCounts(glb)).toEqual({ meshes: 1, primitives: 1 });

  const { scene } = await new GLTFLoader().parseAsync(glb, '');
  const housing = scene.getObjectByName('Housing')!;
  const marker = scene.getObjectByName('Marker')!;
  expect(housing).toBeInstanceOf(Mesh);
  expect(marker.parent).toBe(housing);
  expect(housing.matrix.elements).toEqual(expectedMatrix.elements);
  expect(getNodeId(marker)).toBe('marker-id');
  const id = getNodeId(housing);
  expect(id).toBeTruthy();
  if (expectedId) expect(id).toBe(expectedId);

  const registry = new NodeRegistry();
  registry.registerDocument(scene);
  const target = registry.resolveRef(marker, { address: `#${id}` });
  expect(target.status).toBe('resolved');
  if (target.status === 'resolved') expect(target.node).toBe(housing);
  expect(registry.getNodeByAddress('marker-id')).toBe(marker);
}

it('exports a mesh and marker under a non-wrapper group', async () => {
  const mesh = meshWithMarker('mesh-id');
  await checkRoundTrip(group('Assembly', mesh), mesh);
});

it('(a) keeps a mesh and marker under __root__', async () => {
  const mesh = meshWithMarker('mesh-id');
  await checkRoundTrip(group('__root__', mesh), mesh);
});

it('(b) keeps a mesh and marker under __root__ and auxscene', async () => {
  const mesh = meshWithMarker('mesh-id');
  await checkRoundTrip(group('__root__', group('auxscene', mesh)), mesh);
});

it('(c) preserves a transformed mesh and marker under __root__', async () => {
  // The old exporter assigns a new ID to the transformed child, so let it mint the mesh ID here.
  const mesh = meshWithMarker();
  mesh.position.set(1, -2, 3);
  mesh.scale.set(2, 3, 4);
  await checkRoundTrip(group('__root__', mesh), mesh);
});

it('(d) keeps an empty document empty', async () => {
  const glb = await exportAssetGlb(new Group(), 'Empty');
  expect(geometryCounts(glb)).toEqual({ meshes: 0, primitives: 0 });
  const { scene } = await new GLTFLoader().parseAsync(glb, '');
  expect(scene.children).toHaveLength(0);
});

// plan-2764 P1 covers flattening an actual mesh root without a wrapper.
it.fails('(e) keeps a mesh root without a wrapper', async () => {
  const glb = await exportAssetGlb(meshWithMarker(), 'Assembly');
  expect(geometryCounts(glb)).toEqual({ meshes: 1, primitives: 1 });
});
