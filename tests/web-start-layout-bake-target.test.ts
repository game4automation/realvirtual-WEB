// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { setNodeId } from '../src/core/engine/rv-node-id';
import '../src/core/engine/rv-web-start-layout';
import { bootRealLoaderViewer, dataUrlOf, referenceNode } from './helpers/nested-placement-fixture';

const targetRef = (address: string) => ({ type: 'ComponentReference', componentType: '', address });

describe('WebStartLayout panel target bake survival', () => {
  it('a bare node claimed only by Panels.Target survives each baked load', async () => {
    const source = new Object3D(); source.name = 'Cell';
    const target = new Object3D(); target.name = 'OnlyPanelTarget';
    setNodeId(target, 'panel-target'); source.add(target);
    const unused = new Object3D(); unused.name = 'Unclaimed'; source.add(unused);
    // A drawn mesh makes the document run the destructive bake recipe.
    const body = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); body.name = 'Body'; source.add(body);
    source.userData.realvirtual = { WebStartLayout: { Panels: [{ Kind: 'future', Target: targetRef('#panel-target') }] } };
    let bytes = await objectToGlb(source);
    for (let round = 0; round < 2; round++) {
      const result = await loadGLB(`panel-target-${round}.glb`, new Scene(), {
        data: bytes, loadKinematicsSidecar: false, bakeRegistry: new BakeRegistry(),
        bakePickPort: createPickBuildPort({ createWorker: () => null }),
      });
      expect(result.bakedAsset).toBeTruthy();
      expect(result.root.getObjectByName('OnlyPanelTarget')).toBeTruthy();
      expect(result.root.getObjectByName('Unclaimed')).toBeUndefined();
      const owner = result.root;
      expect(result.registry.readStoredRef(owner, { address: '#panel-target' }).status).toBe('resolved');
      bytes = await objectToGlb(result.root);
    }
  });

  it('a placement address resolves after bake and a fresh document reload', async () => {
    const inner = new Object3D(); inner.name = 'PlacedCell';
    const target = new Object3D(); target.name = 'OnlyPanelTarget'; setNodeId(target, 'panel-target'); inner.add(target);
    const unused = new Object3D(); unused.name = 'UnclaimedInner'; inner.add(unused);
    const innerBody = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); innerBody.name = 'InnerBody'; inner.add(innerBody);
    const outer = new Object3D(); outer.name = 'Document';
    outer.add(referenceNode('Placed', 'placement', dataUrlOf(await objectToGlb(inner)), true, [0, 0, 0]));
    outer.userData.realvirtual = { WebStartLayout: { Panels: [{ Kind: 'future', Target: targetRef('placement#panel-target') }] } };
    const bytes = await objectToGlb(outer);
    const { h } = await bootRealLoaderViewer();
    try {
      for (let round = 0; round < 2; round++) {
        await h.viewer.loadModel('layout-placement.glb', { data: bytes.slice(0) });
        await h.viewer.whenSceneReady();
        const root = h.viewer.currentModelRoot!;
        const node = h.viewer.registry!.resolveAddressIn(root, 'placement#panel-target');
        expect(node?.name).toBe('OnlyPanelTarget');
        expect(root.getObjectByName('UnclaimedInner')).toBeUndefined();
      }
    } finally { h.dispose(); }
  });
});
