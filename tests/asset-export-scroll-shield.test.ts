// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #466 (2026-11-20) — the asset editor's save never writes the scroll state of running
 * belts (contract-bake-picking 13, plan-2333).
 *
 * `exportAssetGlb` lifted the scroll shield right after cloning the tree, before the
 * serializer ran. `Object3D.clone` shares material objects, and in the shared scroll mode
 * the runtime material IS the authored one with only its `map` swapped — so `restore()`
 * put the runtime map back on the material the clone was about to serialize: the saved
 * file carried the applied tiling and the moving offset (`KHR_texture_transform`), and a
 * re-save compounded it. Found on the Delta Packaging cell (12 belt surfaces).
 */

import { describe, expect, it } from 'vitest';
import {
  BoxGeometry, DataTexture, Group, Mesh, MeshStandardMaterial, Scene, type Material, type Texture,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { AABB } from '../src/core/engine/rv-aabb';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';

function beltMaterial(): MeshStandardMaterial {
  const map = new DataTexture(new Uint8Array([200, 100, 50, 255]), 1, 1);
  map.needsUpdate = true; // authored like the cell's belts: no texture transform at all
  const m = new MeshStandardMaterial({ map });
  m.name = 'ConveyorBelt';
  return m;
}

const mapOf = (m: Material): Texture => (m as MeshStandardMaterial).map as Texture;

/** Two running belts on ONE shared material (the shared scroll mode), below an asset root. */
function runningBelts(): { asset: Group; material: MeshStandardMaterial; authoredMap: Texture; meshes: Mesh[]; surfaces: RVTransportSurface[] } {
  const scene = new Scene();
  const asset = new Group(); asset.name = 'Asset'; scene.add(asset);
  const material = beltMaterial();
  const authoredMap = material.map!;
  const meshes = [new Mesh(new BoxGeometry(), material), new Mesh(new BoxGeometry(), material)];
  meshes.forEach((mesh, i) => { mesh.name = `Belt_${i}`; mesh.position.x = 2 * i; asset.add(mesh); });
  scene.updateMatrixWorld(true);
  const surfaces = meshes.map((mesh, i) => {
    const surface = new RVTransportSurface(mesh, AABB.fromNode(mesh));
    surface.AnimateSurface = true;
    surface.TextureTilingU = 5.3;
    surface.TextureScale = 3;
    surface.rawLocalDir = { x: 0, y: i === 0 ? 1 : -1, z: 0 };
    surface.reapplyConfig();
    return surface;
  });
  surfaces.forEach((surface) => surface.initTransport());
  // Let them run: the runtime maps get a moving offset on top of the applied tiling.
  surfaces.forEach((surface) => {
    surface.drive = { currentSpeed: 300 } as unknown as import('../src/core/engine/rv-drive').RVDrive;
    for (let k = 0; k < 30; k++) surface.updateTextureAnimation(1 / 60);
  });
  return { asset, material, authoredMap, meshes, surfaces };
}

describe('LOP #466: the asset editor save writes the authored belt texture, never the running one', () => {
  it('no KHR_texture_transform, authored offset / repeat, one material — and the running belts keep scrolling', async () => {
    const h = runningBelts();
    // Precondition: the belts really run on runtime maps (tiling and offset applied).
    const liveMaps = h.meshes.map((mesh) => mapOf(mesh.material as Material));
    expect(liveMaps.some((t) => t !== h.authoredMap), 'a runtime map is on the belts').toBe(true);
    const live = h.meshes.map((mesh) => mesh.material);

    const glb = await exportAssetGlb(h.asset, 'Asset');

    const { json } = parseGlbChunks(glb) as unknown as { json: { extensionsUsed?: string[]; materials: unknown[] } };
    expect(JSON.stringify(json)).not.toContain('KHR_texture_transform');
    expect(json.extensionsUsed ?? []).not.toContain('KHR_texture_transform');
    expect(json.materials).toHaveLength(1);
    const back = (await new GLTFLoader().parseAsync(glb, '')).scene;
    for (const name of ['Belt_0', 'Belt_1']) {
      const map = mapOf((back.getObjectByName(name) as Mesh).material as Material);
      expect(map.offset.x, `${name} offset.x`).toBeCloseTo(0, 6);
      expect(map.offset.y, `${name} offset.y`).toBeCloseTo(0, 6);
      expect(map.repeat.x, `${name} repeat.x`).toBeCloseTo(1, 6);
      expect(map.repeat.y, `${name} repeat.y`).toBeCloseTo(1, 6);
    }
    // The running tree is untouched by the save: same materials, runtime maps back on.
    h.meshes.forEach((mesh, i) => { expect(mesh.material).toBe(live[i]); });
    h.meshes.forEach((mesh, i) => { expect(mapOf(mesh.material as Material)).toBe(liveMaps[i]); });
    h.surfaces.forEach((surface) => surface.dispose());
    expect(h.material.map).toBe(h.authoredMap);
  });

});
