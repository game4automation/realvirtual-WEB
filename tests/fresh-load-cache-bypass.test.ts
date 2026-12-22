// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2677 9.3 + 9.9 — `?fresh=1` and the GLB blob cache, against the browser's real Cache API.
 *
 * 9.3: a warmed bucket is neither read nor written under fresh, its content is the same before and
 * after, and the network is asked with `cache: 'reload'`; without fresh the hit is served as before.
 * 9.9: a broken GLB with a valid cache entry fails under fresh without evicting the entry; without
 * fresh the existing recovery evicts it. Only this test's own bucket and urls are touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { RVAssetBlobCache, rejectUnlessGlb } from '../src/core/engine/rv-asset-blob-cache';
import { ModelCache, GLB_CACHE_BUCKET } from '../src/core/engine/rv-model-cache';
import { _setFreshLoadForTests } from '../src/core/engine/rv-fresh-load';
import { cacheKeyFor } from '../src/core/library/rv-asset-hash-registry';

const BUCKET = 'rv-test-plan-2677-fresh';
const URL_A = 'https://assets.test/plan-2677/belt.glb';

/** A 12-byte GLB header whose version byte tells two answers apart. */
function glb(marker: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(12));
  b.set([0x67, 0x6c, 0x54, 0x46], 0);
  b[4] = 2; b[8] = 12; b[11] = marker;
  return b;
}
const glbResponse = (marker: number) => new Response(new Blob([glb(marker)]), { status: 200, headers: { 'content-type': 'model/gltf-binary' } });

async function bucketSnapshot(name: string): Promise<Record<string, number[]>> {
  const cache = await caches.open(name);
  const out: Record<string, number[]> = {};
  for (const req of await cache.keys()) out[req.url] = [...new Uint8Array(await (await cache.match(req))!.arrayBuffer())];
  return out;
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  await caches.delete(BUCKET);
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => glbResponse(2));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  _setFreshLoadForTests(null);
  vi.restoreAllMocks();
  await caches.delete(BUCKET);
});

describe('plan-2677 9.3 the blob bucket under ?fresh=1', () => {
  async function warm(): Promise<void> {
    await (await caches.open(BUCKET)).put(cacheKeyFor(URL_A), glbResponse(1));
  }

  it('reads nothing, writes nothing, leaves the bucket byte-identical and asks the network with reload', async () => {
    await warm();
    const before = await bucketSnapshot(BUCKET);
    _setFreshLoadForTests(true);
    const blob = await new RVAssetBlobCache({ bucket: BUCKET, reject: rejectUnlessGlb }).getBlob(URL_A);
    expect(new Uint8Array(await blob.arrayBuffer())[11]).toBe(2);   // the network answer, not the cached 1
    expect(fetchSpy).toHaveBeenCalledWith(URL_A, { cache: 'reload' });
    expect(await bucketSnapshot(BUCKET)).toEqual(before);
  });

  it('a fresh miss is not stored either', async () => {
    _setFreshLoadForTests(true);
    await new RVAssetBlobCache({ bucket: BUCKET, reject: rejectUnlessGlb }).getBlob(URL_A);
    expect(await bucketSnapshot(BUCKET)).toEqual({});
  });

  it('without fresh the warmed hit is served unchanged and nothing is fetched', async () => {
    await warm();
    const blob = await new RVAssetBlobCache({ bucket: BUCKET, reject: rejectUnlessGlb }).getBlob(URL_A);
    expect(new Uint8Array(await blob.arrayBuffer())[11]).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('evict under fresh leaves the bucket entry where it is', async () => {
    await warm();
    _setFreshLoadForTests(true);
    await new RVAssetBlobCache({ bucket: BUCKET }).evict(URL_A);
    expect(Object.keys(await bucketSnapshot(BUCKET))).toEqual([cacheKeyFor(URL_A)]);
  });
});

describe('plan-2677 9.9 a broken GLB with a valid cache entry', () => {
  const URL_BROKEN = 'https://assets.test/plan-2677/broken-9-9.glb';
  const loader = { parseAsync: vi.fn(async (): Promise<{ scene: Group }> => { throw new Error('broken GLB'); }) };
  const entry = async () => (await caches.open(GLB_CACHE_BUCKET)).match(cacheKeyFor(URL_BROKEN));

  beforeEach(async () => { await (await caches.open(GLB_CACHE_BUCKET)).put(cacheKeyFor(URL_BROKEN), glbResponse(7)); });
  afterEach(async () => { await (await caches.open(GLB_CACHE_BUCKET)).delete(cacheKeyFor(URL_BROKEN)); });

  it('fresh: the load fails, no evict, the entry stays', async () => {
    _setFreshLoadForTests(true);
    await expect(new ModelCache(loader as never).getOrLoad(URL_BROKEN)).rejects.toThrow();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(await entry()).toBeDefined();
  });

  it('without fresh: the existing recovery evicts the entry', async () => {
    await expect(new ModelCache(loader as never).getOrLoad(URL_BROKEN)).rejects.toThrow();
    await vi.waitFor(async () => expect(await entry()).toBeUndefined());
  });
});
