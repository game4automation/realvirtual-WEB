// SPDX-License-Identifier: AGPL-3.0-only
import { Object3D, Scene } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { loadGLB } from '../../src/core/engine/rv-scene-loader';
import '../../src/core/engine/rv-web-start-layout';
import { LeftPanelManager } from '../../src/core/hmi/left-panel-manager';
import { scratchAssetDocument } from './scratch-asset-document';

export async function startLayoutFixture() {
  const source = new Object3D(); source.name = 'Cell';
  const owner = new Object3D(); owner.name = 'Layout';
  owner.userData.realvirtual = { WebStartLayout: { Panels: [] } };
  const target = new Object3D(); target.name = 'Target';
  source.add(owner, target);
  const scene = new Scene();
  const loaded = await loadGLB('start-layout.glb', scene, {
    data: await objectToGlb(source), preserveHierarchy: true, loadKinematicsSidecar: false,
  });
  const viewer = {
    contextMenu: { register() {} }, leftPanelManager: new LeftPanelManager(),
    scene, registry: loaded.registry, currentModelRoot: loaded.root,
    signalStore: null, transportManager: null, drives: [],
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on() { return () => {}; },
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {},
    getPlugin: () => undefined, instancePickIndex: undefined, buildMeshBvhsAsync() {},
    selectionManager: { select() {}, getSnapshot: () => ({ selectedPaths: [] }) },
    modes: { activeMode: 'hmi' },
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer);
  return { viewer, doc, loaded, owner: loaded.registry.getNode('Cell/Layout')!, target: loaded.registry.getNode('Cell/Target')! };
}
