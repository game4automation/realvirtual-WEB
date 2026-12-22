// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeAll, expect, it, vi } from 'vitest';
import '../src/core/engine/rv-scene-loader';
import type { BakedAsset } from '../src/core/engine/rv-bake-chunk';
import { PARAMETRIC_VARIANT_BYTE_BUDGET } from '../src/core/engine/rv-model-cache';
import { initFamily, makeAsset, makeCache, req, URL_KEY } from './helpers/parametric-placement-fixture';

// Measure the in-memory bake path independently of persistent browser storage.
vi.mock('../src/core/import/rv-cad-glb-cache', async (original) => ({
  ...(await original<typeof import('../src/core/import/rv-cad-glb-cache')>()),
  getCadGlb: async () => null, putCadGlb: async () => {},
}));

beforeAll(initFamily);

it('loads 320 distinct hall placements and reclaims the released half for 160 more', async () => {
  const limits: { budgetBytes?: number; perAsset?: number } = {};
  const cache = makeCache({ parametricLimits: limits }, () => {
    const tree = makeAsset();
    const pc = tree.children[0].userData.realvirtual.ParametricComponent;
    pc.Params = pc.Params.map((p: { Name: string }) => p.Name === 'L' ? { ...p, Max: 5000 } : p);
    return tree;
  });
  const held: BakedAsset[] = [];
  async function load(i: number): Promise<void> {
    const asset = await cache.getOrLoadBaked(URL_KEY, undefined, { parametric: req({ L: 110 + 10 * i, N: 0 }) });
    asset.acquire();
    held.push(asset);
  }
  async function batch(start: number, end: number): Promise<void> {
    for (let i = start; i < end; i += 8) await Promise.all(Array.from({ length: 8 }, (_, j) => load(i + j)));
  }
  try {
    await batch(0, 320);
    const { variants, variantBytes, budgetBytes } = cache.getParametricStats();
    console.info(`[param-measure] variants=${variants} bytes=${variantBytes} perVariant=${variantBytes / variants}`);
    expect(variants).toBe(320);
    expect(variantBytes).toBeGreaterThan(0);
    expect(budgetBytes).toBe(PARAMETRIC_VARIANT_BYTE_BUDGET);
    expect(variantBytes).toBeLessThanOrEqual(budgetBytes);
    const released = held.splice(0, 160);
    for (const asset of released) asset.release();
    // Isolate byte eviction from the per-asset LRU. All profiles have the same topology.
    limits.perAsset = 480;
    limits.budgetBytes = variantBytes;
    await batch(320, 480);
    expect(released.every(a => a.disposed)).toBe(true);
    expect(held.every(a => !a.retired && a.instances === 1)).toBe(true);
    expect(cache.getParametricStats().variants).toBe(320);
    expect(cache.getParametricStats().variantBytes).toBeLessThanOrEqual(limits.budgetBytes);
  } finally {
    for (const asset of held) asset.release();
    cache.dispose();
  }
}, 20_000);
