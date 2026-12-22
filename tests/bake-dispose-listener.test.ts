// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2517 P1, bake-picking 11 / plugins 4: generic asset lifetime hooks. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import '../src/core/engine/rv-scene-loader';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { chunkMetaOf, type BakedAsset } from '../src/core/engine/rv-bake-chunk';
import { bakeTree, group, inlinePickPort, uberMesh, withComponent } from './fixtures/bake-fixture';

const uber = new RVUberMaterial(false);
const assets: BakedAsset[] = [];
const caches: ModelCache[] = [];
function tree() {
  const root = group('Asset');
  root.add(uberMesh(uber, 'Frame'));
  root.add(withComponent(uberMesh(uber, 'Beacon', [0, 2, 0]), 'Lamp'));
  return root;
}
async function asset(destructive = true) {
  const baked = await bakeTree(tree(), { uber, destructive });
  assets.push(baked);
  expect(baked.chunks.length).toBeGreaterThan(0);
  return baked;
}

afterEach(() => {
  for (const cache of caches.splice(0)) cache.dispose();
  for (const baked of assets.splice(0)) baked.dispose();
  vi.restoreAllMocks();
});

describe('BakedAsset.addDisposeListener', () => {
  it.each([false, true])('fires once after all owned geometry is disposed (destructive=%s)', async destructive => {
    const baked = await asset(destructive);
    const geometries = [...baked.chunks.map(c => c.geometry), ...baked.keep.map(k => k.mesh.geometry)];
    expect(baked.keep.length).toBeGreaterThan(0);
    const disposed = new Set();
    for (const geometry of geometries) geometry.addEventListener('dispose', () => { disposed.add(geometry); });
    const observations: Array<{ disposed: boolean; freed: number; guarded: boolean }> = [];
    const listener = vi.fn(() => {
      observations.push({ disposed: baked.disposed, freed: disposed.size,
        guarded: baked.chunks.some(chunk => chunkMetaOf.has(chunk.geometry)) });
      baked.dispose(); // reentrant calls are inert too
    });
    baked.addDisposeListener(listener);
    baked.dispose(); baked.dispose();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observations).toEqual([{ disposed: true, freed: new Set(geometries).size, guarded: false }]);
    const late = vi.fn(); const unsubscribe = baked.addDisposeListener(late);
    baked.dispose(); unsubscribe(); expect(late).not.toHaveBeenCalled();
  });

  it('binding after disposal returns an inert unsubscribe and never invokes the callback', async () => {
    const baked = await asset(); baked.dispose();
    const listener = vi.fn();
    const unsubscribe = baked.addDisposeListener(listener);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe(); unsubscribe(); baked.dispose();
    expect(listener).not.toHaveBeenCalled();
    // Resource owners must guard before binding, because notification is not replayed.
    const bindResource = vi.fn();
    if (!baked.disposed) bindResource(baked.addDisposeListener(listener));
    expect(bindResource).not.toHaveBeenCalled();
  });

  it('uses deterministic registration order repeatedly, even for duplicate callbacks', async () => {
    for (let repeat = 0; repeat < 5; repeat++) {
      const baked = await asset(), order: number[] = [];
      const same = () => { order.push(1); };
      baked.addDisposeListener(same);
      baked.addDisposeListener(() => { order.push(2); });
      baked.addDisposeListener(same);
      baked.addDisposeListener(() => { order.push(3); });
      baked.dispose(); expect(order).toEqual([1, 2, 1, 3]);
    }
  });

  it('isolates failures and supports unsubscribe before and during dispatch', async () => {
    const baked = await asset(), order: number[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const removed = vi.fn(); const off = baked.addDisposeListener(removed); off(); off();
    let offLater = () => {};
    const late = vi.fn();
    let offSelf = () => {};
    offSelf = baked.addDisposeListener(() => {
      order.push(1); offSelf(); offLater();
      baked.addDisposeListener(late); // registration during dispose is inert
      throw new Error('listener failure');
    });
    offLater = baked.addDisposeListener(removed);
    baked.addDisposeListener(() => { order.push(2); });
    baked.dispose();
    expect(order).toEqual([1, 2]); expect(removed).not.toHaveBeenCalled(); expect(late).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith('[rv-bake] dispose listener failed', expect.any(Error));
  });

  it.each([0, 2])('cache retirement waits for the last release (%s live leases)', async leases => {
    const loader = { loadAsync: async () => ({ scene: tree() }) } as unknown as GLTFLoader;
    const cache = new ModelCache(loader, { uber: () => uber, pickPort: inlinePickPort }); caches.push(cache);
    // The fake parser ignores the URL; no network or private asset is required.
    const key = `blob:rv-test/dispose-listener-${leases}`;
    const baked = await cache.getOrLoadBaked(key); assets.push(baked);
    expect(baked.chunks.length).toBeGreaterThan(0);
    const disposed = new Set();
    for (const chunk of baked.chunks) chunk.geometry.addEventListener('dispose', () => { disposed.add(chunk.geometry); });
    const observations: number[] = [];
    const listener = vi.fn(() => { observations.push(disposed.size); });
    baked.addDisposeListener(listener);
    for (let i = 0; i < leases; i++) baked.acquire();
    cache.invalidate(key);
    expect(baked.retired).toBe(true);
    if (leases > 0) {
      expect(baked.disposed).toBe(false); expect(listener).not.toHaveBeenCalled();
      baked.release(); expect(listener).not.toHaveBeenCalled();
      baked.release();
    }
    expect(listener).toHaveBeenCalledTimes(1); expect(baked.disposed).toBe(true);
    expect(observations).toEqual([baked.chunks.length]);
    cache.invalidate(key); baked.dispose(); expect(listener).toHaveBeenCalledTimes(1);
  });
});
