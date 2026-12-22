// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2677 9.10 — `?fresh=1` and the CAD/parametric cache (`rv-cad-glb-cache`, OPFS + Cache API).
 *
 * A warm parametric variant is not read under fresh (the generator runs instead) and not written
 * either: the cached bytes are the same before and after. Without fresh the warm entry is a hit.
 * Same fixture and ModelCache path as parametric-cached-variant-port-scale.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import '../src/core/engine/rv-scene-loader';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { resolveFamilyInputs } from '../src/core/engine/rv-parametric-family';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { clearCadGlbCache, getCadGlb, putCadGlb } from '../src/core/import/rv-cad-glb-cache';
import { disposeParametricTree, PARAMETRIC_CACHE_QUALITY } from '../src/core/engine/rv-parametric-variant';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { _setFreshLoadForTests } from '../src/core/engine/rv-fresh-load';
import { portFamily, FAMILY_ID } from './helpers/parametric-port-fixture';

const caches: ModelCache[] = [];
const fixtures: Awaited<ReturnType<typeof portFamily>>[] = [];
const uber = new RVUberMaterial(false);
const URL_KEY = 'blob:fresh-parametric-cache.glb';
const request = (L: number) => ({ parametric: [{ familyNodeId: FAMILY_ID, values: { L } }] });

beforeEach(clearCadGlbCache);
afterEach(async () => {
  _setFreshLoadForTests(null);
  for (const cache of caches.splice(0)) cache.dispose();
  for (const f of fixtures.splice(0)) disposeParametricTree(f.asset);
  await clearCadGlbCache();
  resetProblemsForTests();
});

async function fixture() {
  const f = await portFamily();
  fixtures.push(f);
  f.family.userData.realvirtual.ParametricComponent.BakedInputHash = f.oldHash;
  return f;
}
function cache() {
  const loader = { loadAsync: async () => ({ scene: (await fixture()).asset }) } as unknown as GLTFLoader;
  const c = new ModelCache(loader, { uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }) });
  caches.push(c);
  return c;
}
/** Warm the cache with the variant L = 120 and return its key and bytes. */
async function warm(): Promise<{ hash: string; bytes: Uint8Array }> {
  const f = await fixture();
  f.generated.getObjectByName('Carriage')!.position.x = 120;
  const hash = (await resolveFamilyInputs(f.family, { L: 120 })).inputHash;
  await putCadGlb(hash, PARAMETRIC_CACHE_QUALITY, await objectToGlb(f.generated), 'parametric');
  return { hash, bytes: new Uint8Array((await getCadGlb(hash, PARAMETRIC_CACHE_QUALITY, 'parametric'))!) };
}

describe('plan-2677 9.10 the parametric cache under ?fresh=1', () => {
  it('fresh: the warm entry is not read, the variant is generated again, the entry is not rewritten', async () => {
    const { hash, bytes } = await warm();
    _setFreshLoadForTests(true);
    expect(await getCadGlb(hash, PARAMETRIC_CACHE_QUALITY, 'parametric')).toBeNull();
    const c = cache();
    const baked = await c.getOrLoadBaked(URL_KEY, undefined, request(120));
    expect(baked.chunks.length).toBeGreaterThan(0);
    expect(c.getParametricStats()).toMatchObject({ generatorRuns: 1, cacheHits: 0 });
    expect(await putCadGlb(hash, PARAMETRIC_CACHE_QUALITY, new ArrayBuffer(16), 'parametric')).toBe('none');
    _setFreshLoadForTests(null);
    expect(new Uint8Array((await getCadGlb(hash, PARAMETRIC_CACHE_QUALITY, 'parametric'))!)).toEqual(bytes);
  });

  it('without fresh the warm entry is a hit and nothing is generated', async () => {
    await warm();
    const c = cache();
    await c.getOrLoadBaked(URL_KEY, undefined, request(120));
    expect(c.getParametricStats()).toMatchObject({ generatorRuns: 0, cacheHits: 1 });
  });
});
