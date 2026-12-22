// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-753 §9.4 — dispose ownership of a `BakedAsset`.
 *
 * `acquire()` / `release()` count instances; `invalidate` with live instances
 * does NOT dispose; after the last `release()` on a retired asset every chunk
 * geometry is disposed exactly once; with no instances `invalidate` disposes
 * right away; a re-request after `invalidate` bakes a NEW asset.
 */
import { describe, it, expect, vi } from 'vitest';
import { Group, MeshStandardMaterial } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import '../src/core/engine/rv-scene-loader';
import { ModelCache } from '../src/plugins/layout-planner/model-cache';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { chunkMetaOf } from '../src/core/engine/rv-bake-chunk';
import { noteDecodedMesh } from '../src/core/engine/rv-bake-materials';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { bakeTree, group, makeTexture, texturedMesh, uberMesh, withComponent } from './fixtures/bake-fixture';

const BLOB_URL = 'blob:rv-test/refcount.glb';
const uber = new RVUberMaterial(false);

function fakeLoader(make: () => Group): GLTFLoader {
  return { loadAsync: async (): Promise<{ scene: Group }> => ({ scene: make() }) } as unknown as GLTFLoader;
}

/** Static frame + one Drive → two chunks. */
function makeAsset(): Group {
  const root = group('Conveyor');
  root.add(uberMesh(uber, 'frame'));
  const drive = withComponent(group('Drive-Rot-Y'), 'Drive');
  drive.add(uberMesh(uber, 'roll', [1, 0, 0]));
  root.add(drive);
  return root;
}

function makeCache(): ModelCache {
  return new ModelCache(fakeLoader(makeAsset), { uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }) });
}

describe('BakedAsset refcount (plan-753 §9.4)', () => {
  it('keeps the decoded maps until both placements release the retired bake', async () => {
    const root = group('Machine');
    root.add(texturedMesh('Panel'));
    const url = URL.createObjectURL(new Blob([await objectToGlb(root)]));
    const registry = new BakeRegistry();
    const placements = new PlacementInstancer({
      bakeRegistry: () => registry, uber: () => uber,
      pickPort: () => createPickBuildPort({ createWorker: () => null }),
    });
    const environment = makeTexture();
    const disposeEnvironment = vi.spyOn(environment, 'dispose');
    try {
      const asset = await placements.resolveBaked({ catalogId: 'machine', glbUrl: url });
      const place = (id: string) => placements.materialize(placements.createRoot(asset), asset, {
        id, label: id, catalogId: 'machine', pivot: false,
      });
      const a = place('a');
      const b = place('b');
      group('Layout').add(a.root, b.root);
      const material = a.chunks[0].material as MeshStandardMaterial;
      const map = material.map!;
      const disposeMap = vi.spyOn(map, 'dispose');
      const disposeMaterial = vi.spyOn(material, 'dispose');
      material.envMap = environment;
      placements.modelCache.invalidate(asset.assetId);
      expect(asset.retired).toBe(true);
      placements.release(a.root);
      expect(b.chunks[0].material).toBe(material);
      expect(material.map).toBe(map);
      expect((map.image as ImageBitmap).width).toBeGreaterThan(0);
      expect(disposeMap).not.toHaveBeenCalled();
      expect(disposeMaterial).not.toHaveBeenCalled();
      placements.release(b.root);
      expect(asset.disposed).toBe(true);
      asset.dispose(); // repeated teardown must be inert
      expect(disposeMap).toHaveBeenCalledOnce();
      expect(disposeMaterial).toHaveBeenCalledOnce();
      expect(disposeEnvironment).not.toHaveBeenCalled();
    } finally {
      placements.dispose();
      environment.dispose();
      URL.revokeObjectURL(url);
    }
  });

  it('counts shared textures across bakes and ignores borrowed maps', async () => {
    const shared = makeTexture();
    const preset = makeTexture();
    const disposeShared = vi.spyOn(shared, 'dispose');
    const disposePreset = vi.spyOn(preset, 'dispose');
    async function documentBake(assetId: string) {
      const root = group(assetId);
      const material = new MeshStandardMaterial({ map: shared, emissiveMap: shared });
      const mesh = texturedMesh('Panel', material);
      noteDecodedMesh(mesh);
      // A preset was applied between decode and bake.
      material.normalMap = preset;
      root.add(mesh);
      return bakeTree(root, { destructive: true, assetId });
    }
    const a = await documentBake('a');
    const b = await documentBake('b');
    a.dispose();
    expect(disposeShared).not.toHaveBeenCalled();
    b.dispose();
    expect(disposeShared).toHaveBeenCalledOnce();
    expect(disposePreset).not.toHaveBeenCalled();
    preset.dispose();
  });

  it('acquire/release count; the cache hands out the same asset', async () => {
    const cache = makeCache();
    const asset = await cache.getOrLoadBaked(BLOB_URL);
    expect(asset.chunks).toHaveLength(2);
    expect(asset.instances).toBe(0);
    asset.acquire(); asset.acquire();
    expect(asset.instances).toBe(2);
    expect(await cache.getOrLoadBaked(BLOB_URL)).toBe(asset);
    asset.release();
    expect(asset.instances).toBe(1);
    expect(asset.disposed).toBe(false);
    expect(cache.getBakeStats()).toMatchObject({ assets: 1, chunks: 2, instances: 1 });
  });

  it('invalidate with live instances retires but does NOT dispose; the last release disposes once', async () => {
    const cache = makeCache();
    const asset = await cache.getOrLoadBaked(BLOB_URL);
    const spies = asset.chunks.map((c) => vi.spyOn(c.geometry, 'dispose'));
    asset.acquire(); asset.acquire();

    cache.invalidate(BLOB_URL);
    expect(asset.retired).toBe(true);
    expect(asset.disposed).toBe(false);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(cache.peekBaked(BLOB_URL)).toBeUndefined();
    // The chunk geometries are still guarded — a placement teardown must not free them.
    for (const c of asset.chunks) expect(chunkMetaOf.has(c.geometry)).toBe(true);

    asset.release();
    expect(asset.disposed).toBe(false);
    asset.release();
    expect(asset.instances).toBe(0);
    expect(asset.disposed).toBe(true);
    for (const s of spies) expect(s).toHaveBeenCalledTimes(1);
    for (const c of asset.chunks) {
      expect(chunkMetaOf.has(c.geometry)).toBe(false);
      // The bake never builds a three-mesh-bvh tree on a chunk any more
      // (plan-756 step 1d); only a collision body could, and none ran here.
      expect(c.geometry.boundsTree).toBeUndefined();
    }
    // A third release is a no-op (warned), never a double dispose.
    asset.release();
    for (const s of spies) expect(s).toHaveBeenCalledTimes(1);
  });

  it('invalidate with zero instances disposes at once', async () => {
    const cache = makeCache();
    const asset = await cache.getOrLoadBaked(BLOB_URL);
    const spies = asset.chunks.map((c) => vi.spyOn(c.geometry, 'dispose'));
    cache.invalidate(BLOB_URL);
    expect(asset.disposed).toBe(true);
    for (const s of spies) expect(s).toHaveBeenCalledTimes(1);
  });

  it('a request after invalidate bakes a NEW asset; the old one stays with its holders', async () => {
    const cache = makeCache();
    const first = await cache.getOrLoadBaked(BLOB_URL);
    first.acquire();
    cache.invalidate(BLOB_URL);
    const second = await cache.getOrLoadBaked(BLOB_URL);
    expect(second).not.toBe(first);
    expect(second.disposed).toBe(false);
    expect(first.disposed).toBe(false);
    expect(first.retired).toBe(true);
    first.release();
    expect(first.disposed).toBe(true);
    expect(second.disposed).toBe(false);
  });

  it('clearDecoded and dispose() follow the same rule as invalidate', async () => {
    for (const teardown of ['clearDecoded', 'dispose'] as const) {
      const cache = makeCache();
      const asset = await cache.getOrLoadBaked(BLOB_URL);
      asset.acquire();
      cache[teardown]();
      expect(asset.retired, teardown).toBe(true);
      expect(asset.disposed, teardown).toBe(false);
      expect(cache.getBakeStats().assets, teardown).toBe(0);
      asset.release();
      expect(asset.disposed, teardown).toBe(true);
    }
  });
});
