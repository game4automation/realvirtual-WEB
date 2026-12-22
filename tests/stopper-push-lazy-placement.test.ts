// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * stopper-push-lazy-placement.test.ts — plan-2325: a PLACEMENT whose asset
 * carries a pushing stopper waits for the lazy push step like the main model
 * does (`rv-init-work.ts`). The placement stays `materializing` — and the
 * simulation held (`placements-materializing`) — until the module arrived, so
 * the first tick after `placements-materialized` already pushes;
 * `whenSceneReady()` includes it.
 *
 * Deliberately NO static import of the lazy modules — this file must see them
 * unloaded. (Vitest browser mode isolates test files.)
 */

import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { PLACEMENTS_PAUSE_REASON } from '../src/core/engine/rv-scene-ready';
import { stopperPushModule } from '../src/core/engine/rv-transport-stopper';
import { initWorkPending } from '../src/core/engine/rv-init-work';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { group, withComponent } from './fixtures/bake-fixture';

const DOG_URL = 'blob:rv-test/push-dog.glb';

/** An asset with a pushing stopper on a jogging axis. */
function makeDogAsset(): Group {
  const root = group('Dog');
  const axis = withComponent(group('Axis'), 'Drive', { Direction: 'LinearZ', TargetSpeed: 500, JogForward: true });
  withComponent(axis, 'TransportStopper', { Enabled: true, Push: true, Center: { x: 0, y: 0, z: 0 }, Size: { x: 200, y: 100, z: 20 } });
  const body = new Mesh(new BoxGeometry(0.2, 0.1, 0.02), new MeshStandardMaterial({ color: 0x336699 }));
  body.name = 'body';
  axis.add(body);
  root.add(axis);
  return root;
}

async function layoutBytes(): Promise<ArrayBuffer> {
  const root = new Group();
  root.name = 'Layout';
  const n = new Object3D();
  n.name = 'Dog_1';
  setNodeId(n, 'plc_dog');
  setAssetReference(n, { assetId: 'cat:dog', path: DOG_URL });
  setPlacementMeta(n, {});
  root.add(n);
  return objectToGlb(root);
}

let handle: TestViewerHandle | null = null;
afterEach(() => { handle?.dispose(); handle = null; });

describe('lazy push step: a placement waits for it', () => {
  it('the placement is materialised only after the push step arrived; the simulation is held until then', async () => {
    expect(stopperPushModule()).toBeNull();
    const h = await createTestViewer('webgl');
    handle = h;
    const loader = { loadAsync: async (): Promise<{ scene: Group }> => ({ scene: makeDogAsset() }) } as unknown as GLTFLoader;
    h.viewer.placements.setModelCache(new ModelCache(loader, {
      uber: () => h.viewer.placementUberMaterial,
      isWebGPU: () => h.viewer.isWebGPU,
      pickPort: () => createPickBuildPort({ createWorker: () => null }),
    }));
    const atSettle: Array<{ module: boolean; stoppers: number }> = [];
    h.viewer.on('placements-materialized', () => {
      atSettle.push({
        module: stopperPushModule() !== null,
        stoppers: h.viewer.transportManager?.stoppers.size ?? 0,
      });
    });
    // (Whether the placement is still pending when `loadModel` returns is timing;
    // what the settle listener saw is the proof.)
    await h.viewer.loadModel('dog-layout.glb', { data: await layoutBytes() });
    await h.viewer.whenSceneReady();
    expect(atSettle).toHaveLength(1);
    expect(atSettle[0].stoppers, 'the placed stopper is registered').toBe(1);
    expect(atSettle[0].module, 'the push step is there when the placement settles').toBe(true);
    // Since plan-2645 P1 (c2102bb22) the load hold outlives `placements-materialized`:
    // it ends once the initial work settled (tests/planner-load-hold.test.ts), so it
    // is not asserted at the event. The push step is already there when it ends.
    await expect.poll(() => h.viewer.simulationPauseReasons.includes(PLACEMENTS_PAUSE_REASON),
      { timeout: 5000 }).toBe(false);
    expect(stopperPushModule(), 'the push step is there when the hold ends').not.toBeNull();
    expect(initWorkPending()).toBe(false);
  });
});
