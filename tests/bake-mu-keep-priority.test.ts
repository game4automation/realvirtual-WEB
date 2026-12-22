// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #415 / bake-picking 6 (Thomas, 19.11.2026).
 * Before the fix, `own ?? inheritedRole` stages a Primitive's mesh under an
 * MU and opens a boundary for WebVisibility. Tests below fail on those missing
 * meshes / extra chunks, through the real GLB -> prepareAndBake load path.
 * Explicit plugin claims, pick capabilities and non-MU keeps retain their rules.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  BoxGeometry, Group, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, WebGLRenderer,
  type Object3D,
} from 'three';
import { objectToGlb, sceneMirroringLoad } from '../src/core/import/rv-import-object';
import { registerPrimitiveComponent } from '../src/core/engine/rv-primitive';
import { pickModeOf } from '../src/core/engine/rv-component-registry';
import { RV_BAKE_CHUNK_KEY } from '../src/core/engine/rv-bake-registry';
import { computeSurvival, type BakeClaim } from '../src/core/engine/rv-bake-survival';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { inlinePickPort } from './fixtures/bake-fixture';
import { registryFor } from './helpers/bake-survival';
import { loadBakedGLB } from './helpers/load-baked-glb';

registerPrimitiveComponent();
const loads: LoadResult[] = [];
afterEach(() => { for (const load of loads.splice(0)) load.bakedAsset?.dispose(); });

function group(name: string, extras?: Record<string, unknown>): Group {
  const node = new Group();
  node.name = name;
  if (extras) node.userData.realvirtual = extras;
  return node;
}

function box(name: string, extras?: Record<string, unknown>): Mesh {
  const mesh = new Mesh(new BoxGeometry(0.6, 0.4, 0.2), new MeshStandardMaterial());
  mesh.name = name;
  if (extras) mesh.userData.realvirtual = extras;
  return mesh;
}

function plant(): Group {
  const root = group('Plant');
  root.add(box('Frame'));
  return root;
}

/** Both component-on-mesh files and the editor's saved Primitive/_Shape. */
function primitive(savedChild: boolean): Object3D {
  const extras = { Primitive: { Shape: 'Box', Length: 600, Width: 200, Height: 400 } };
  if (!savedChild) return box('Body', extras);
  const node = group('Body', extras);
  node.add(box('_Shape'));
  return node;
}

async function load(root: Group, bakeClaims?: BakeClaim[]): Promise<LoadResult> {
  const result = await loadBakedGLB('mu-keep-priority.glb', new Scene(), {
    data: await objectToGlb(sceneMirroringLoad(root)),
    loadKinematicsSidecar: false, bakePickPort: inlinePickPort(), bakeClaims,
  });
  loads.push(result);
  return result;
}

function keptBox(result: LoadResult, name: string): Mesh {
  const node = result.root.getObjectByName(name) as Mesh;
  expect(node, name).toBeDefined();
  expect(node.isMesh, name).toBe(true);
  expect(node.userData[RV_BAKE_CHUNK_KEY]).toBeUndefined();
  expect(result.bakedAsset!.keep.some(k => k.path.endsWith(name))).toBe(true);
  expect(node.geometry.getAttribute('position').count).toBe(24);
  expect(node.geometry.index!.count).toBe(36);
  node.geometry.computeBoundingBox();
  expect(node.geometry.boundingBox!.min.toArray()).toEqual([
    expect.closeTo(-0.3), expect.closeTo(-0.2), expect.closeTo(-0.1),
  ]);
  expect(node.geometry.boundingBox!.max.toArray()).toEqual([
    expect.closeTo(0.3), expect.closeTo(0.2), expect.closeTo(0.1),
  ]);
  return node;
}

describe('MU keep wins over the component bake role through loadGLB', () => {
  for (const savedChild of [false, true]) {
    const shape = savedChild ? '_Shape' : 'Body';
    it(`keeps a source template's Primitive ${shape} as its own mesh`, async () => {
      const root = plant();
      const source = group('Source', { Source: { ThisObjectAsMU: 'Template', AutomaticGeneration: false } });
      const template = group('Template', { MU: {} });
      template.add(primitive(savedChild));
      source.add(template);
      root.add(source);
      const result = await load(root);
      const mesh = keptBox(result, shape);
      expect(mesh.parent).toBe(result.root.getObjectByName(savedChild ? 'Body' : 'Template'));
      expect(result.transportManager.sources[0].muTemplate).toBe(result.root.getObjectByName('Template'));
      expect(result.bakedAsset!.chunks.map(c => c.ownerPath)).toEqual([null]);
    });

    it(`keeps a pre-placed MU's Primitive ${shape} with geometry`, async () => {
      const root = plant();
      const mu = group('PlacedMU', { MU: {} });
      mu.add(primitive(savedChild));
      root.add(mu);
      const result = await load(root);
      keptBox(result, shape);
      expect(result.root.getObjectByName('PlacedMU')!.visible).toBe(true);
      expect(result.bakedAsset!.chunks.map(c => c.ownerPath)).toEqual([null]);
    });

    it(`still merges Primitive ${shape} outside an MU`, async () => {
      const root = plant();
      root.add(primitive(savedChild));
      const result = await load(root);
      expect((result.root.getObjectByName('Body') as Mesh).isMesh).not.toBe(true);
      if (savedChild) expect(result.root.getObjectByName('_Shape')).toBeUndefined();
      expect(result.bakedAsset!.keep).toHaveLength(0);
      expect(result.bakedAsset!.chunks).toHaveLength(1);
      expect(result.bakedAsset!.chunks[0].triangles).toBe(24);
    });
  }

  it('creates no component chunk inside an MU, including an MU inside a chunk', async () => {
    const root = plant();
    const outer = group('Outer', { WebVisibility: {} });
    outer.add(box('OuterGeometry'));
    const mu = group('MU', { MU: {} });
    const inner = group('Inner', { WebVisibility: {} });
    inner.add(primitive(false));
    mu.add(inner);
    outer.add(mu);
    root.add(outer);
    const result = await load(root);
    keptBox(result, 'Body');
    expect(result.bakedAsset!.chunks.map(c => c.ownerPath).sort()).toEqual([null, 'Outer'].sort());
    expect(pickModeOf(result.root.getObjectByName('Body')!)).toBe('select');
    expect(pickModeOf(result.root.getObjectByName('Inner')!)).toBe(pickModeOf(inner));
    const survival = computeSurvival(root, registryFor(root));
    expect(survival.roleOf(inner)).toBe('keep');
    expect(survival.roleOf(inner.children[0])).toBe('keep');
    expect(survival.counts.mergedSurvivorMeshes).toBe(0);
  });

  it('leaves explicit plugin chunk claims and their survival diagnostics effective', async () => {
    const root = plant();
    const mu = group('MU', { MU: {} });
    const body = primitive(false);
    mu.add(body);
    root.add(mu);
    const claims: BakeClaim[] = [{ path: 'Plant/MU/Body', role: 'chunk' }];
    const result = await load(root, claims);
    expect((result.root.getObjectByName('Body') as Mesh).isMesh).not.toBe(true);
    expect(result.bakedAsset!.chunks.some(c => c.ownerPath === 'MU/Body')).toBe(true);
    const survival = computeSurvival(root, registryFor(root), claims);
    expect(survival.roleOf(body)).toBe('chunk');
    expect(survival.counts.tagOnlyChunkBoundaries).toBe(1);
    expect(survival.counts.mergedSurvivorMeshes).toBe(1);
  });

  it('an own keep still wins over a plugin chunk claim', async () => {
    const root = plant();
    const mu = group('MU', { MU: {} });
    mu.add(box('Kept', { BakeRole: 'keep' }));
    root.add(mu);
    const result = await load(root, [{ path: 'Plant/MU/Kept', role: 'chunk' }]);
    keptBox(result, 'Kept');
    expect(result.bakedAsset!.chunks).toHaveLength(1);
  });

  it('keeps a plugin chunk boundary effective for its plain mesh descendants', async () => {
    const root = plant();
    const mu = group('MU', { MU: {} });
    const target = group('Claimed');
    target.add(box('ClaimGeometry'));
    mu.add(target);
    root.add(mu);
    const result = await load(root, [{ path: 'Plant/MU/Claimed', role: 'chunk' }]);
    expect(result.root.getObjectByName('ClaimGeometry')).toBeUndefined();
    expect(result.bakedAsset!.chunks.find(c => c.ownerPath === 'MU/Claimed')!.triangles).toBe(12);
    const survival = computeSurvival(root, registryFor(root), [{ path: 'Plant/MU/Claimed', role: 'chunk' }]);
    expect(survival.roleOf(target)).toBe('chunk');
  });

  it('preserves the own chunk below a non-MU keep', async () => {
    const root = plant();
    const keep = group('Kept', { BakeRole: 'keep' });
    keep.add(box('Moving', { WebVisibility: {} }));
    root.add(keep);
    const result = await load(root);
    expect(result.bakedAsset!.chunks.some(c => c.ownerPath === 'Kept/Moving')).toBe(true);
  });

  it('does not inherit an MU outside the asset being baked', async () => {
    const root = plant();
    const body = primitive(false);
    root.add(body);
    const result = await load(root);
    expect(result.bakedAsset!.keep).toHaveLength(0);
    const outside = group('OutsideMU', { MU: {} });
    outside.add(root);
    const survival = computeSurvival(root, registryFor(root));
    expect(survival.roleOf(body)).toBe('merge');
    expect(survival.roles.keep).toHaveLength(0);
  });

  it('pins the unchanged two chunks and two draw calls of a model without MU', async () => {
    const root = plant();
    root.add(primitive(false));
    const mover = group('Mover', { WebVisibility: {} });
    const other = primitive(true);
    other.name = 'Other';
    mover.add(other);
    mover.position.x = 1;
    root.add(mover);
    const result = await load(root);
    expect(result.bakedAsset!.keep).toHaveLength(0);
    expect(result.bakedAsset!.chunks.map(c => [c.ownerPath, c.triangles])).toEqual([
      [null, 24], ['Mover', 12],
    ]);
    const renderer = new WebGLRenderer();
    renderer.setSize(64, 64);
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(0, 2, 5);
    camera.lookAt(0, 0, 0);
    try {
      renderer.render(result.root, camera);
      expect(renderer.info.render.calls).toBe(2);
      expect(renderer.info.render.triangles).toBe(36);
    } finally { renderer.dispose(); }
  });
});
