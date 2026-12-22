// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Phase 1 red inventory: decode/bake/clone/materialize used to discard origin.
 * HTTP/cache/redirect coverage uses the real two-origin server in the node suite;
 * these browser cases exercise actual GLB decode/bake and recursive placement.
 */
import { describe, expect, it } from 'vitest';
import { Group, Object3D } from 'three';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { byteOriginOf, carryByteOrigin, classifyByteOrigin, type ByteOrigin } from '../src/core/engine/rv-script-trust';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { group, uberMesh } from './fixtures/bake-fixture';

describe('each placement carries its own parser-byte origin', () => {
  it('keeps origin through decode clones, destructive bakes, reused bakes and delayed recursive placements', async () => {
    const uber = new RVUberMaterial(false);
    const main = group('Main');
    carryByteOrigin(main, classifyByteOrigin(location.origin + '/main.glb'));
    const foreign = classifyByteOrigin('https://foreign.test/child.glb');
    const bytesByUrl = new Map<string, ArrayBuffer>();
    const originByUrl = new Map<string, ByteOrigin>();
    const urls: string[] = [];
    const add = async (root: Group, origin: ByteOrigin) => {
      const bytes = await objectToGlb(root);
      const url = URL.createObjectURL(new Blob([bytes]));
      urls.push(url); bytesByUrl.set(url, bytes); originByUrl.set(url, origin);
      return url;
    };
    const leaf = group('Leaf'); leaf.add(uberMesh(uber, 'LeafBody'));
    const leafUrl = await add(leaf, foreign);
    const parent = group('Parent'); parent.add(uberMesh(uber, 'ParentBody'));
    const reference = new Object3D(); reference.name = 'Nested'; setNodeId(reference, 'nested-origin');
    setAssetReference(reference, { assetId: 'leaf', path: leafUrl }); setPlacementMeta(reference, {});
    parent.add(reference);
    const parentUrl = await add(parent, classifyByteOrigin(location.origin + '/parent.glb'));
    let releaseLeaf!: () => void;
    const delayedLeaf = new Promise<void>(resolve => { releaseLeaf = resolve; });
    class OriginCache extends ModelCache {
      protected override async _fetchBytes(url: string) {
        if (url === leafUrl) await delayedLeaf;
        const bytes = bytesByUrl.get(url)!.slice(0);
        carryByteOrigin(bytes, originByUrl.get(url)!);
        return bytes;
      }
    }
    const cache = new OriginCache(gltfLoader, {
      uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }),
      loadKinematicsSidecar: () => false,
    });
    const registry = new BakeRegistry();
    const placed: Object3D[] = [];
    const instancer = new PlacementInstancer({
      bakeRegistry: () => registry, isLive: () => true,
      registerDefault: (_entry, instance) => { placed.push(instance.root); },
    });
    instancer.setModelCache(cache);
    try {
      const decoded = await cache.getOrLoad(parentUrl);
      expect(byteOriginOf(decoded).originClass).toBe('same-origin-http');
      const bake = await cache.getOrLoadBaked(parentUrl);
      const root = instancer.createRoot(bake); main.add(root);
      instancer.materialize(root, bake, { id: 'parent', label: 'Parent', catalogId: 'parent', pivot: false });
      expect(byteOriginOf(root).originClass).toBe('same-origin-http');
      expect(placed).toHaveLength(0);
      releaseLeaf();
      await instancer.whenMaterialized();
      expect(placed).toHaveLength(1);
      expect(byteOriginOf(placed[0]).originClass).toBe('foreign-or-unknown');
      expect(byteOriginOf(placed[0]).sourceOrigin).toBe('https://foreign.test');
      expect(byteOriginOf(placed[0]).digest).toMatch(/^[a-f0-9]{64}$/);
      expect(byteOriginOf(main).originClass).toBe('same-origin-http');
      expect(await cache.getOrLoadBaked(parentUrl)).toBe(bake);
      expect(byteOriginOf(await cache.getOrLoad(parentUrl))).toEqual(byteOriginOf(bake));
      const another = instancer.createRoot(bake); main.add(another);
      instancer.materialize(another, bake, { id: 'again', label: 'Again', catalogId: 'parent', pivot: false });
      await instancer.whenMaterialized();
      expect(byteOriginOf(another)).toEqual(byteOriginOf(root));
      expect(placed).toHaveLength(2);
      expect(byteOriginOf(placed[1])).toEqual(byteOriginOf(placed[0]));
    } finally {
      releaseLeaf(); instancer.clearDocument({ documentRoots: [main] }); cache.dispose(); uber.dispose();
      for (const url of urls) URL.revokeObjectURL(url);
    }
  });
});
