// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real baked viewer, document queue, apply hull and DES runner for the base command. */
import { Group, Object3D } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { registerAllBehaviors } from '../../src/core/behaviors';
import { ModelCache } from '../../src/core/engine/rv-model-cache';
import { createPickBuildPort } from '../../src/core/engine/rv-pick-build-port';
import { getAssetReference, setAssetReference } from '../../src/core/engine/rv-asset-reference';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../../src/core/hmi/component-commands';
import { installFakeDocumentProject } from './fake-document-project';
import { bootNestedViewer, referenceNode, treeFor, INNER_URL, OUTER_URL } from './nested-placement-fixture';

export const MISSING_PLACEMENT_URL = 'blob:rv-test/base-switch-missing.glb';
const DOCUMENT = { id: 'doc_placement_command', name: 'Placement commands', path: 'scenes/PlacementCommands.glb' };

export async function placementCommandFixture(opts: {
  base?: boolean; outer?: boolean; embedded?: boolean; missing?: boolean;
  asset?(asset: Group, url: string): void;
  document?(document: Group, placement: Object3D): void;
} = {}) {
  const boot = await bootNestedViewer(), viewer = boot.h.viewer;
  viewer.placements.setModelCache(new ModelCache({ async loadAsync(url: string) {
    if (url === MISSING_PLACEMENT_URL) throw new Error('The test asset is unavailable');
    const asset = treeFor(url);
    opts.asset?.(asset, url);
    return { scene: asset };
  } } as unknown as GLTFLoader, {
    uber: () => viewer.placementUberMaterial, isWebGPU: () => viewer.isWebGPU,
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
  }));
  registerAllBehaviors(viewer.behaviors);
  const root = new Group(); root.name = 'Layout';
  const p = referenceNode('P', 'p', opts.missing ? MISSING_PLACEMENT_URL : opts.outer ? OUTER_URL : INNER_URL, true, [0, 0, 0]);
  setAssetReference(p, { ...getAssetReference(p)!, enabled: opts.base ?? true, ...(opts.embedded && { embedded: true }) });
  // A document-owned root component must be recreated and its outside consumer rebound.
  p.userData.realvirtual.Sensor = { UseRaycast: false };
  root.add(p);
  const consumer = new Object3D(); consumer.name = 'Grip'; setNodeId(consumer, 'consumer');
  consumer.userData.realvirtual = { ...consumer.userData.realvirtual, Grip: { DirectlyGrip: true,
    PartToGrip: { type: 'ComponentReference', address: '#p', componentType: 'realvirtual.Sensor' } } };
  root.add(consumer);
  opts.document?.(root, p);
  const bytes = new Uint8Array(await objectToGlb(root));
  const project = installFakeDocumentProject({ documents: [DOCUMENT], files: { [DOCUMENT.path]: bytes } });
  const previous = getSceneStore(), scene = new SceneStore(viewer);
  setSceneStore(scene);
  await scene.openDocument(DOCUMENT.id, { updateUrl: false, modeDecidedByCaller: true });
  await viewer.whenSceneReady();
  if (!viewer.registry!.getNodeByAddress('consumer')) throw new Error('The fixture lost the consumer NodeId.');
  viewer.simulationKernel!.setMode('des');
  const registry = new CommandRegistry(); ensureComponentCommandsRegistered(registry);
  let resets = 0, bounds = 0;
  const offReset = viewer.on('simulation-reset', () => { resets++; });
  const offBound = viewer.simulationKernel!.onDesLifecycle!(event => { if (event.type === 'bound') bounds++; });
  return {
    viewer, registry, scene, project, boot, document: scene.document,
    node: (id = 'p', occurrence = '') => viewer.registry!.getNodeByAddress(id, occurrence),
    counts: () => ({ resets, bounds }),
    run: (enabled: boolean | null | undefined, origin: 'ui' | 'mcp' = 'ui', address = '#p') =>
      registry.execute('placement.setEnabled', { address, ...(enabled !== undefined && { enabled }) }, { viewer, origin }),
    dispose() { offReset(); offBound(); scene.dispose(); setSceneStore(previous!); project.restore(); boot.h.dispose(); },
  };
}
export type PlacementCommandFixture = Awaited<ReturnType<typeof placementCommandFixture>>;
