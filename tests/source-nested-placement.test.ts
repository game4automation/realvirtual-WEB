// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** LOP-861: Sources in nested placements behave like the same asset loaded alone. */
import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, type Object3D, Scene, Vector3 } from 'three';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import {
  createViewerPlacementInstancer, type PlacementHost,
} from '../src/core/engine/rv-placement-integrate';
import { collectDeferredPlacements } from '../src/core/engine/rv-placement-instancer';
import { disposeComponentsInSubtree } from '../src/core/engine/rv-scene-loader';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { getMuSource, isLayoutPlacementRoot, resolveSpawnParent } from '../src/core/engine/rv-source';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { dataUrlOf, referenceNode } from './helpers/nested-placement-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { muNode, PART, worldPos } from './_mu-preplaced-fixture';

const DT = 1 / 60;
const TICKS = 3;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanups.splice(0).reverse()) dispose(); });

function body(root: Group): void {
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
  mesh.name = 'Body';
  mesh.position.y = 0.5; // Exact floor-centred bounds leave the outer Mount at identity.
  root.add(mesh); // Non-MU geometry proves the destructive bake produced a chunk.
}

/** A 2 x 2 grid, alternating self templates and addressed separate templates. */
function sourceAsset(): Group {
  const root = new Group();
  root.name = 'SourceAsset';
  setNodeId(root, 'asset');
  body(root);
  for (let i = 0; i < 4; i++) {
    const self = i % 2 === 0;
    const source = self ? muNode(`Source${i}`, PART) : new Group();
    source.name = `Source${i}`;
    source.position.set((i % 2) * 2, 1, Math.floor(i / 2) * 2);
    setNodeId(source, `source-${i}`);
    source.userData.realvirtual = {
      ...source.userData.realvirtual,
      Source: {
        ThisObjectAsMU: self ? '' : { address: `#template-${i}` },
        Enabled: true, Interval: DT, StartInterval: 0, AutomaticGeneration: false,
      },
    };
    root.add(source);
    if (!self) {
      const template = muNode(`Template${i}`, PART, [-3, 0, i]);
      setNodeId(template, `template-${i}`);
      root.add(template);
    }
  }
  return root;
}

type Location = 'main' | 'top' | 'nested' | 'nested-group';

async function fixture(location: Location, clones: boolean) {
  let bytes = await objectToGlb(sourceAsset());
  if (location !== 'main') {
    let url = dataUrlOf(bytes);
    if (location.startsWith('nested')) {
      const outer = new Group();
      outer.name = 'Cell';
      body(outer);
      const mount = new Group();
      mount.name = 'Mount'; // Identity locally, transformed by the outer placement.
      const parent = location === 'nested-group' ? mount : outer;
      if (parent === mount) outer.add(mount);
      parent.add(referenceNode('Child', 'child', url, true, [2, 0, 1], 'source-asset'));
      url = dataUrlOf(await objectToGlb(outer));
    }
    const layout = new Group();
    layout.name = 'Layout';
    const placed = referenceNode('Cell_2', 'cell', url, true, [10, 0, -4], 'cell-asset');
    placed.rotation.y = Math.PI / 2;
    layout.add(placed);
    bytes = await objectToGlb(layout);
  }
  const scene = new Scene();
  const bakeRegistry = new BakeRegistry();
  const loaded = await loadBakedGLB('source-nested.glb', scene, {
    data: bytes, bakeRegistry, deferPlacements: true,
    loadKinematicsSidecar: false, expectChunks: location === 'main',
  });
  const tm = loaded.transportManager;
  tm.preferCloneMU = clones;
  tm.scene = scene;
  const host: PlacementHost = {
    scene, registry: loaded.registry, signalStore: loaded.signalStore, transportManager: tm,
    bakeRegistry, drives: loaded.drives, groups: loaded.groups, logicEngine: null,
    placementUberMaterial: null, isWebGPU: false, logicRunState: 'active',
    registerDeferredLogic() {},
  };
  const placements = createViewerPlacementInstancer(host);
  cleanups.push(() => {
    tm.reset(true);
    disposeComponentsInSubtree(loaded.registry, loaded.root);
    placements.clearDocument({ documentRoots: [loaded.root] });
    placements.dispose();
    bakeRegistry.releaseAll();
    if (loaded.bakedAsset) {
      loaded.bakedAsset.retired = true;
      if (!loaded.bakedAsset.instances) loaded.bakedAsset.dispose();
    }
    loaded.registry.clear();
  });
  placements.materializeDeferred(collectDeferredPlacements(loaded.root));
  await placements.whenMaterialized();
  return { scene, loaded, tm, bakeRegistry };
}

describe('Source placement parity (LOP-861)', () => {
  for (const clones of [false, true]) {
    it.each<Location>(['main', 'top', 'nested', 'nested-group'])(
      `%s: grid spawns at world poses, keeps templates out of simulation and resets (clones=${clones})`,
      async location => {
        const { scene, loaded, tm, bakeRegistry } = await fixture(location, clones);
        expect(tm.sources).toHaveLength(4);
        expect(bakeRegistry.stats().instances).toBe(location.startsWith('nested') ? 2 : 1);
        if (location === 'nested-group') {
          const mount = loaded.root.getObjectByName('Mount')!;
          expect(mount).toBeTruthy();
          expect(mount.position.toArray()).toEqual([0, 0, 0]);
        }
        expect(tm.preplacedMUs).toHaveLength(0);
        const templates = tm.sources.map(source => source.muTemplate!);
        for (const source of tm.sources) {
          expect(source.muTemplate).toBeTruthy();
          expect(source.muTemplate!.visible).toBe(false);
          const self = Number(source.node.name.slice(-1)) % 2 === 0;
          expect(source.sourceIsTemplate).toBe(self);
          if (self) expect(source.muTemplate).toBe(source.node);
          else {
            expect(source.muTemplate!.name).toBe(source.node.name.replace('Source', 'Template'));
          }
        }

        for (let tick = 0; tick < TICKS; tick++) tm.update(DT);
        // Source triggers are independent: Interval=DT spawns each tick; default GenerateMU=true adds one initial edge spawn.
        const expectedPerSource = TICKS + 1;
        expect(tm.totalSpawned).toBe(4 * expectedPerSource);
        expect(tm.mus).toHaveLength(4 * expectedPerSource);
        const matrix = new Matrix4();
        for (const source of tm.sources) {
          const mus = tm.mus.filter(mu => getMuSource(mu) === source);
          expect(mus).toHaveLength(expectedPerSource);
          const expected = worldPos(source.node);
          for (const mu of mus) {
            expect(tm.hasMU(mu)).toBe(true);
            expect(mu.isInstanced).toBe(!clones);
            expect(mu.getWorldPosition(new Vector3()).distanceTo(expected)).toBeLessThan(1e-5);
            const node = mu.node;
            // Inspect the rendered pose too: pool coordinates alone conceal the double transform.
            if (mu.isInstanced) {
              source.pool!.updateInstanceMatrix();
              node.updateWorldMatrix(true, false);
              source.pool!.instancedMesh.getMatrixAt(mu.slotIndex, matrix);
              matrix.premultiply(node.matrixWorld);
              expect(new Vector3().setFromMatrixPosition(matrix).distanceTo(expected)).toBeLessThan(1e-5);
            }
            expect(templates).not.toContain(node);
            // The spawn parent sits outside every placement and carries no transform: MUs never
            // inherit a placement pose twice (it need not be loaded.root - a neutral GLB node is fine).
            const parent = source.spawnParent!;
            expect(parent).toBeTruthy();
            for (let p: Object3D | null = parent; p; p = p.parent) expect(isLayoutPlacementRoot(p)).toBe(false);
            parent.updateWorldMatrix(true, false);
            expect(parent.matrixWorld.equals(new Matrix4())).toBe(true);
            let inside = false;
            for (let p: Object3D | null = parent; p; p = p.parent) if (p === loaded.root) inside = true;
            expect(inside).toBe(true); // still part of the document, so clearing the model frees the MUs
            expect(node.parent).toBe(parent);
          }
        }
        const spawned = [...tm.mus];
        tm.reset();
        expect(tm.mus).toHaveLength(0);
        for (const mu of spawned) {
          expect(tm.hasMU(mu)).toBe(false);
          if (!mu.isInstanced) expect(mu.node.parent).toBeNull();
          else expect(mu.node.count).toBe(0);
        }
        expect(tm.preplacedMUs).toHaveLength(0);
        for (const template of templates) expect(template.visible).toBe(false);
        expect(scene.children).toContain(loaded.root);
      },
    );
  }

  it('escapes an identity intermediate below an outer placement before its pose is applied', () => {
    const world = new Group(), outer = new Group(), mount = new Group(), inner = new Group();
    const source = muNode('Source', PART);
    outer.userData._layoutId = 'outer';
    inner.userData._layoutNestedOf = 'outer';
    world.add(outer); outer.add(mount); mount.add(inner); inner.add(source);
    expect(resolveSpawnParent(inner, source)).toBe(world);
    outer.position.set(10, 0, -4);
    outer.rotation.y = Math.PI / 2;
    expect(resolveSpawnParent(inner, source)).toBe(world);
  });
});
