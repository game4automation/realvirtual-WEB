// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Box3, BoxGeometry, Group, Mesh, MeshStandardMaterial, type Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { gltfLoader, detectRenamedNodes, type GltfParserLike } from '../src/core/engine/rv-glb-parse';
import { prepareAndBake } from '../src/core/engine/rv-prepare-and-bake';
import { createUberMaterial } from '../src/core/engine/rv-uber-material';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import type { BakedAsset } from '../src/core/engine/rv-bake-chunk';
import { computeContentBoundsInto } from '../src/core/engine/rv-scene-scale';
import { defineRVEmbedElement, type RVEmbedReadyDetail } from '../src/embed/rv-embed-element';
import { prepareHeroGlb } from '../scripts/hero-prepare-glb.mjs';
import { inlinePickPort, trianglesOf } from './fixtures/bake-fixture';
import { createStudioElement, disposeStudioFixtureResources, installStudioBrowserMocks, installStudioTestHarness } from './helpers/embed-studio-fixture';

beforeEach(() => installStudioTestHarness());
afterEach(() => {
  try { disposeStudioFixtureResources(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

async function fixture() {
  const root = new Group();
  root.name = 'HideParity';
  const material = new MeshStandardMaterial({ color: 0x336699 });
  const geometry = new BoxGeometry(1, 1, 1);
  for (const [id, x] of [['left', 0], ['right', 2], ['hidden-static', 100]] as const) {
    const mesh = new Mesh(geometry, material);
    mesh.name = id;
    mesh.userData.realvirtual = { NodeId: id };
    mesh.position.x = x;
    root.add(mesh);
  }
  try { return await objectToGlb(root); }
  finally { geometry.dispose(); material.dispose(); }
}

/** Main-model parse -> the full prepareAndBake recipe -> production placement. */
async function posterLoad(bytes: ArrayBuffer, assetId: string) {
  const parsed = await gltfLoader.parseAsync(bytes, '');
  const renamedNodes = detectRenamedNodes(parsed.parser as unknown as GltfParserLike);
  const uber = createUberMaterial(false);
  const asset = await prepareAndBake(parsed.scene, {
    assetId, renamedNodes, signatureState: 'none', uber, isWebGPU: false, pickPort: inlinePickPort(),
  });
  const registry = new BakeRegistry();
  const instance = registry.instantiateTemplate(asset);
  return { asset, root: instance.root, dispose() {
    registry.release(instance);
    asset.retired = true;
    asset.dispose();
    uber.dispose();
  } };
}

function chunks(asset: BakedAsset) {
  return asset.chunks.map(chunk => ({
    key: chunk.key, triangles: trianglesOf(chunk.geometry), index: Array.from(chunk.geometry.index!.array),
  })).sort((a, b) => a.key.localeCompare(b.key));
}

function assertPlainVisibility(root: Object3D) {
  root.traverse(node => {
    expect(node.layers.mask).toBe(1);
    if (node instanceof Mesh) {
      expect(node.geometry.drawRange).toEqual({ start: 0, count: Infinity });
    }
  });
}

it('poster bytes and original + embed hide produce identical pre-bake visibility and chunk geometry', async () => {
  const mocks = installStudioBrowserMocks();
  defineRVEmbedElement();
  const element = createStudioElement();
  const original = await fixture();
  const prepared = prepareHeroGlb(new Uint8Array(original), ['#hidden-static']);
  const baseline = await posterLoad(original.slice(0), 'parity-original.glb');
  const poster = await posterLoad(prepared.bytes.buffer, 'parity-poster.glb');
  try {
    // Without hide, this bare CAD part really merges with its neighbours.
    expect(baseline.asset.chunks.map(chunk => trianglesOf(chunk.geometry))).toEqual([36]);
    expect(baseline.root.getObjectByName('hidden-static')).toBeUndefined();
    expect(computeContentBoundsInto(baseline.root, new Box3()).max.x).toBeGreaterThan(99);

    element.setAttribute('src', '/parity-original.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('hide', '#hidden-static');
    element.setModelData(original.slice(0));
    let detail: RVEmbedReadyDetail | undefined;
    element.addEventListener('rv-ready', event => { detail = (event as CustomEvent<RVEmbedReadyDetail>).detail; });
    document.body.append(element);
    await element.viewer.play();
    expect(detail).toBeDefined();
    const viewer = detail!.viewer;
    const live = viewer.loadResult!;
    expect(live.bakedAsset).toBeDefined();
    expect(chunks(live.bakedAsset!)).toEqual(chunks(poster.asset));
    expect(poster.asset.chunks.map(chunk => trianglesOf(chunk.geometry))).toEqual([24]);
    for (const root of [poster.root, live.root]) {
      expect(root.getObjectByName('hidden-static')?.visible).toBe(false);
      expect(root.getObjectByName('hidden-static')?.userData.realvirtual.Hidden).toBe(true);
      expect(computeContentBoundsInto(root, new Box3()).max.x).toBeLessThan(3);
      assertPlainVisibility(root);
    }
    // Render and tick repeatedly: hide must not rewrite indices at runtime.
    const before = chunks(live.bakedAsset!);
    for (let i = 0; i < 3; i++) viewer.step(1 / 60);
    expect(chunks(live.bakedAsset!)).toEqual(before);
    expect(chunks(poster.asset)).toEqual(before);
    assertPlainVisibility(live.root);
  } finally {
    element.remove(); poster.dispose(); baseline.dispose(); mocks.restore();
  }
});
