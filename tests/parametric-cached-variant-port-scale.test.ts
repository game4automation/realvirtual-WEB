// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import '../src/core/engine/rv-scene-loader';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { canonicalJSON, computeInputHash, sha256Hex } from '../src/core/engine/rv-parametric-hash';
import { resolveFamilyInputs } from '../src/core/engine/rv-parametric-family';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { clearCadGlbCache, putCadGlb } from '../src/core/import/rv-cad-glb-cache';
import {
  applyParametricVariant, disposeParametricTree, PARAMETRIC_CACHE_QUALITY, resolveParametricVariant,
} from '../src/core/engine/rv-parametric-variant';
import { compensateParametricPorts } from '../src/core/engine/rv-parametric-port-scale';
import { getNodeId } from '../src/core/engine/rv-node-id';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { getGeneratorRunCount } from '../src/core/engine/rv-parametric-generator';
import { portFamily, FAMILY_ID, PORT_NAME } from './helpers/parametric-port-fixture';

const caches: ModelCache[] = [];
const fixtures: Awaited<ReturnType<typeof portFamily>>[] = [];
const uber = new RVUberMaterial(false);
const URL_KEY = 'blob:cached-port-scale.glb';
const request = (L: number) => ({ parametric: [{ familyNodeId: FAMILY_ID, values: { L } }] });

beforeEach(clearCadGlbCache);
afterEach(async () => {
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
  const c = new ModelCache(loader, {
    uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }),
  });
  caches.push(c);
  return c;
}

/** Old cache bytes: the requested variant was assembled in mm without port compensation. */
async function legacyCacheEntry(L: number) {
  const f = await fixture();
  f.generated.getObjectByName('Carriage')!.position.x = L;
  const inputs = await resolveFamilyInputs(f.family, { L });
  expect(f.port.scale.toArray()).toEqual([1, 1, 1]);
  for (const s of f.port.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(.001, 10);
  await putCadGlb(inputs.inputHash, PARAMETRIC_CACHE_QUALITY, await objectToGlb(f.generated), 'parametric');
  return f;
}

describe('cached parametric variants compensate ports without changing the input hash', () => {
  it('keeps the legacy formula and a legacy family hash byte-identical, with no revision key', async () => {
    const input = { ApiVersion: 1, CodeHash: 'code', Values: { L: 0 }, PartsHash: 'parts' };
    expect(await computeInputHash(input)).toBe(await sha256Hex(canonicalJSON(input)));
    const f = await fixture();
    expect((await resolveFamilyInputs(f.family)).inputHash).toBe(f.oldHash);
  });

  it('installs uncompensated legacy cache bytes with world scale one through the destructive bake', async () => {
    const f = await legacyCacheEntry(120);
    const runs = getGeneratorRunCount();
    const c = cache();
    const hit = await c.getOrLoadBaked(URL_KEY, undefined, request(120));
    expect(hit.destructive).toBe(true);
    expect(hit.chunks.length).toBeGreaterThan(0);
    expect(c.getParametricStats()).toMatchObject({ cacheHits: 1, generatorRuns: 0, variantBakes: 1 });
    expect(getGeneratorRunCount() - runs).toBe(0);
    const port = hit.template.getObjectByName(PORT_NAME)!;
    expect(getNodeId(port)).toBe(getNodeId(f.port));
    expect(port.getWorldPosition(new Vector3()).distanceTo(f.port.getWorldPosition(new Vector3()))).toBeLessThan(1e-6);
    for (const s of port.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(1, 6);
  });

  it('reinstalls already compensated cache bytes idempotently without changing the local scale', async () => {
    const f = await legacyCacheEntry(120);
    const prepared = await resolveParametricVariant(f.asset, request(120).parametric);
    expect(prepared.families).toHaveLength(1);
    const runs = getGeneratorRunCount();
    expect(await applyParametricVariant(prepared)).toEqual({ generatorRuns: 0, cacheHits: 1 });
    const first = f.family.getObjectByName('_Generated')!;
    expect(first).not.toBe(f.generated);
    const port = first.getObjectByName(PORT_NAME)!;
    const scale = port.scale.toArray();
    for (const s of scale) expect(s).toBeCloseTo(1000, 9);
    for (const s of port.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(1, 10);
    expect(compensateParametricPorts(first)).toEqual([]);
    expect(port.scale.toArray()).toEqual(scale);

    // Round-trip the repaired subtree as a modern warm entry, then install it again.
    const hash = prepared.families[0].inputs.inputHash;
    await putCadGlb(hash, PARAMETRIC_CACHE_QUALITY, await objectToGlb(first), 'parametric');
    const position = port.position.toArray(), rotation = port.quaternion.toArray(), id = getNodeId(port);
    expect(await applyParametricVariant(prepared)).toEqual({ generatorRuns: 0, cacheHits: 1 });
    const second = f.family.getObjectByName('_Generated')!;
    expect(second).not.toBe(first);
    const installed = second.getObjectByName(PORT_NAME)!;
    installed.scale.toArray().forEach((s, i) => expect(s).toBeCloseTo(scale[i], 9));
    expect(installed.position.toArray()).toEqual(position);
    installed.quaternion.toArray().forEach((v, i) => expect(v).toBeCloseTo(rotation[i], 12));
    expect(getNodeId(installed)).toBe(id);
    for (const s of installed.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(1, 10);
    expect(getGeneratorRunCount() - runs).toBe(0);
  });

  it('keeps compensated ports on cold regeneration and a subsequent warm cache hit', async () => {
    const runs = getGeneratorRunCount();
    const cold = cache();
    const generated = await cold.getOrLoadBaked(URL_KEY, undefined, request(120));
    expect(generated.destructive).toBe(true);
    expect(generated.chunks.length).toBeGreaterThan(0);
    expect(getGeneratorRunCount() - runs).toBe(1);
    expect(cold.getParametricStats()).toMatchObject({ generatorRuns: 1, cacheHits: 0 });
    for (const s of generated.template.getObjectByName(PORT_NAME)!.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(1, 6);
    cold.dispose();
    caches.splice(caches.indexOf(cold), 1);
    const warm = cache();
    const hit = await warm.getOrLoadBaked(URL_KEY, undefined, request(120));
    expect(hit.destructive).toBe(true);
    expect(hit.chunks.length).toBeGreaterThan(0);
    expect(getGeneratorRunCount() - runs).toBe(1);
    expect(warm.getParametricStats()).toMatchObject({ generatorRuns: 0, cacheHits: 1 });
    for (const s of hit.template.getObjectByName(PORT_NAME)!.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(1, 6);
  });

  it('loads the baked file default unchanged, including equal-value requests, without generation or installation', async () => {
    const f = await fixture();
    const before = new Uint8Array(await objectToGlb(f.asset));
    const prepared = await resolveParametricVariant(f.asset, request(0).parametric);
    expect(prepared.variantHash).toBeNull();
    expect(prepared.families).toEqual([]);
    const runs = getGeneratorRunCount();
    expect(await applyParametricVariant(prepared)).toEqual({ generatorRuns: 0, cacheHits: 0 });
    expect(f.family.getObjectByName('_Generated')).toBe(f.generated);
    expect(new Uint8Array(await objectToGlb(f.asset))).toEqual(before);

    const c = cache();
    const base = await c.getOrLoadBaked(URL_KEY);
    expect(base.destructive).toBe(true);
    expect(base.chunks.length).toBeGreaterThan(0);
    const atDefault = await c.getOrLoadBaked(URL_KEY, undefined, request(0));
    expect(atDefault).toBe(base);
    expect(getGeneratorRunCount() - runs).toBe(0);
    expect(c.getParametricStats()).toMatchObject({ generatorRuns: 0, cacheHits: 0, variantBakes: 0, variants: 0 });
    const port = base.template.getObjectByName(PORT_NAME)!;
    for (const s of port.getWorldScale(new Vector3()).toArray()) expect(s).toBeCloseTo(.001, 8);
    const pc = base.template.getObjectByName('Family')!.userData.realvirtual.ParametricComponent;
    expect(pc.Values).toEqual({ L: 0 });
    expect(pc.BakedInputHash).toBe(f.oldHash);
  });
});
