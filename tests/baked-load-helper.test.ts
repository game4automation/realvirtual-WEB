// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * baked-load-helper.test.ts — proves the helper every bake-relevant test now
 * loads through really loads the BAKED tree (plan-772 F2, test spec 8.1).
 *
 * The enforcement half of 8.1 is a filesystem scan and therefore a node test
 * (`tests/bake-test-path-enforced.node.test.ts`); this half needs a real
 * browser, a real GLB and the real loader, so it lives here. Splitting them is
 * not cosmetic: `vitest.node.config.ts` only picks up `*.node.test.ts`, and a
 * browser test misnamed that way runs silently nowhere and looks green
 * (plan-772 N6).
 *
 * What it pins, measured on `DemoRobotIK.glb`:
 *
 * | load | nodes |
 * |---|---|
 * | `loadGLB(url, scene, { data })` | 117 |
 * | `loadGLB(url, scene, { data, preserveHierarchy: true })` | 117 — the flag alone changes NOTHING |
 * | `loadBakedGLB(url, scene, { data })` | 78 |
 *
 * These historical node counts are diagnostic only. The assertions pin a
 * destructive asset, chunk meshes with completed pick structures, no masked
 * sources, and triangle conservation against the unbaked authoring load.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { Scene, type Mesh } from 'three';
import { RV_SYNTHETIC_KEY } from '../src/core/engine/rv-bake-chunk';
import { RV_BAKE_CHUNK_KEY } from '../src/core/engine/rv-bake-registry';
import { isSegmentOnly } from '../src/core/engine/rv-pick-structure';
import { isRuntimeHelperNode } from '../src/core/editor/rv-runtime-helper-node';
import { loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { loadBakedGLB, countNodes } from './helpers/load-baked-glb';
import { DEV_GLB } from './fixtures/glb-paths.mjs';
import { devAssetAvailable } from './fixtures/dev-asset-available';

const DEV_ASSETS = await devAssetAvailable(DEV_GLB.robotIK);
const GLB_URL = DEV_GLB.robotIK;

let authoring: LoadResult | null = null;
let authoringWithFlag: LoadResult | null = null;
let baked: LoadResult | null = null;

describe.skipIf(!DEV_ASSETS)('loadBakedGLB loads what production loads', () => {
  beforeAll(async () => {
    const bytes = await (await fetch(GLB_URL)).arrayBuffer();
    // The three loads of the measurement above, same bytes, fresh scenes.
    authoring = await loadGLB(GLB_URL, new Scene(), { data: bytes });
    authoringWithFlag = await loadGLB(GLB_URL, new Scene(), { data: bytes, preserveHierarchy: true });
    baked = await loadBakedGLB(GLB_URL, new Scene(), { data: bytes });
  }, 180000);

  it('preserveHierarchy alone changes nothing — the bake hangs on the registry', () => {
    // This is the whole reason 49 test files were blind: the flag everybody
    // reached for is not the switch.
    expect(countNodes(authoringWithFlag!.root)).toBe(countNodes(authoring!.root));
    expect(authoring!.bakedAsset ?? null).toBeNull();
    expect(authoring!.placementBakeAllowed ?? false).toBe(false);
  });

  // Fewer baked nodes used to be a proxy for actually baking this fixture.
  // ff8062b11 (plan-783: multi-primitive meshes load as one mesh) changed
  // DemoRobotIK.glb's authoring node count from 117 to 72.
  // Assert the destructive asset, completed chunk picks, scene contents and
  // triangle conservation against the unbaked authoring load instead.
  it('the helper bakes: destructive asset, chunk meshes with their pick structure, nothing baked in the authoring load', () => {
    const authored = countNodes(authoring!.root);
    const bakedNodes = countNodes(baked!.root);
    // Printed, not asserted: the run itself carries the number the plan quotes.
    console.info(`[baked-load] ${GLB_URL}: authoring ${authored} nodes, baked ${bakedNodes} nodes, `
      + `${baked!.bakedAsset?.chunks.length ?? 0} chunks`);
    expect(baked!.placementBakeAllowed, 'the helper load allows placement baking').toBe(true);
    expect(baked!.bakedAsset, 'the helper load produced a baked asset').toBeTruthy();
    const bakedAsset = baked!.bakedAsset!;
    expect(bakedAsset.destructive, 'the asset uses the destructive production bake').toBe(true);
    expect(bakedAsset.chunks.length, 'the asset contains baked chunks').toBeGreaterThan(0);

    for (const chunk of bakedAsset.chunks) {
      const pick = chunk.pick;
      expect(pick, `${chunk.key}: the pick structure was published with the chunk`).toBeTruthy();
      expect(pick.segmentCount, `${chunk.key}: the pick structure contains segments`).toBeGreaterThan(0);
      expect(isSegmentOnly(pick), `${chunk.key}: this fixture must have no segment-only chunks`).toBe(false);
      expect(pick.clusterCount, `${chunk.key}: the pick clusters are built`).toBeGreaterThan(0);
      expect(pick.treeNodeCount, `${chunk.key}: the pick tree is built`).toBeGreaterThan(0);
      const indexCount = chunk.geometry.index?.count ?? 0;
      expect(indexCount, `${chunk.key}: chunks have indexed geometry`).toBeGreaterThan(0);
      expect(pick.segIndexStart.length, `${chunk.key}: every segment has an index start`).toBe(pick.segmentCount);
      expect(pick.segIndexCount.length, `${chunk.key}: every segment has an index count`).toBe(pick.segmentCount);
      for (let s = 0; s < pick.segmentCount; s++) {
        const start = pick.segIndexStart[s];
        const count = pick.segIndexCount[s];
        const message = `${chunk.key}: segment ${s} is a triangle range inside the chunk index`;
        expect(start, message).toBeGreaterThanOrEqual(0);
        expect(count, message).toBeGreaterThan(0);
        expect(start % 3, message).toBe(0);
        expect(count % 3, message).toBe(0);
        expect(start + count, message).toBeLessThanOrEqual(indexCount);
      }
    }

    const trianglesIn = (mesh: Mesh): number =>
      (mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position')?.count ?? 0) / 3;
    const keepMeshes = new Set(bakedAsset.keep.map(({ mesh }) => mesh));
    let chunkMeshes = 0;
    let bakedTriangles = 0;
    // Plain traverse includes hidden/masked meshes: a leftover source cannot hide from this guard.
    baked!.root.traverse((node) => {
      const mesh = node as Mesh;
      if (!mesh.isMesh) return;
      const isChunk = mesh.userData[RV_BAKE_CHUNK_KEY] === true;
      // Keep identity: loader-bake-destructive.test.ts; synthetic marker: rv-bake-chunk.ts.
      // Runtime visuals (a sensor's ray tube, gizmos, labels) are rebuilt by the components on every load and
      // carry the marker the export prunes by (isRuntimeHelperNode); they are not left-over source meshes.
      const isRuntimeVisual = isRuntimeHelperNode(mesh);
      expect(isChunk || keepMeshes.has(mesh) || mesh.userData[RV_SYNTHETIC_KEY] === true || isRuntimeVisual,
        `${mesh.name}: every baked-root mesh is a chunk, keep mesh, documented synthetic object or marked runtime visual`).toBe(true);
      if (isChunk) {
        chunkMeshes++;
        bakedTriangles += trianglesIn(mesh);
      }
    });
    expect(chunkMeshes, 'the baked scene contains one mesh per asset chunk').toBe(bakedAsset.chunks.length);

    expect(authoring!.bakedAsset ?? null, 'the authoring load has no baked asset').toBeNull();
    let authoringChunkMeshes = 0;
    let authoringTriangles = 0;
    authoring!.root.traverse((node) => {
      const mesh = node as Mesh;
      if (!mesh.isMesh) return;
      if (mesh.userData[RV_BAKE_CHUNK_KEY] === true) authoringChunkMeshes++;
      authoringTriangles += trianglesIn(mesh);
    });
    expect(authoringChunkMeshes, 'the authoring scene contains no baked chunk meshes').toBe(0);
    expect(bakedTriangles, 'the baked chunks draw triangles').toBeGreaterThan(0);
    expect(bakedTriangles, 'the bake may drop geometry but never adds triangles').toBeLessThanOrEqual(authoringTriangles);
  });

  it('refuses an authoring flag instead of quietly loading the wrong tree', async () => {
    await expect(
      // The cast is the point: the flag is banned at the type level, so this
      // reproduces the only way it can still arrive — through a spread.
      loadBakedGLB(GLB_URL, new Scene(), { preserveHierarchy: true } as never),
    ).rejects.toThrow(/preserveHierarchy/);
  });
});
