// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A Source whose template carries MUs inside (a loaded pallet, a tray of cells)
 * spawns a carrier whose child MUs are MUs of their own and passive loads of the
 * carrier — the same objects and load rule as pre-placed MUs (plan-516). Before,
 * the copy was ONE MU and the children were plain geometry: no Grip could pick a
 * carton, no sensor saw one.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';
import { forEachInLoadTree } from '../src/core/engine/rv-mu-load';
import { isMUNode } from '../src/core/engine/rv-mu-collider-bounds';
import { muNode, PALLET, PART } from './_mu-preplaced-fixture';

/** Pallet template with `perLayer` cartons on it and, if `layers` is 2, a second layer on top. */
function loadedPalletTemplate(perLayer: number, layers: 1 | 2): Object3D {
  const pallet = muNode('Pallet', PALLET);
  const cartons = new Object3D(); cartons.name = 'Cartons';
  pallet.add(cartons);
  for (let layer = 0; layer < layers; layer++) {
    for (let k = 0; k < perLayer; k++) {
      const x = -0.2 + (0.4 * k) / Math.max(1, perLayer - 1);
      cartons.add(muNode(`Carton_${layer}_${k}`, PART, [x, PALLET[1] + layer * PART[1], 0]));
    }
  }
  return pallet;
}

async function sourceFor(template: Object3D, scene: Scene): Promise<RVSource> {
  const library = new Object3D(); library.name = 'Library'; scene.add(library);
  library.add(template);
  const sourceNode = new Object3D(); sourceNode.name = 'PalletSource';
  sourceNode.position.set(2, 0, 0);
  scene.add(sourceNode);
  const source = new RVSource(sourceNode);
  source.spawnParent = scene;
  source.setTemplate(template);
  // A template with child MUs loads its load module on demand; spawn waits for it.
  await source.templateLoadsReady;
  return source;
}

function treeOf(carrier: RVMovingUnit): RVMovingUnit[] {
  const out: RVMovingUnit[] = [];
  forEachInLoadTree(carrier, (mu) => out.push(mu));
  return out;
}

describe('Source template with child MUs', () => {
  // A separate template gets a floor marker with a label canvas. Node has no DOM:
  // a canvas without a 2D context is the documented blank fallback (rv-label-sprite).
  const g = globalThis as { document?: unknown };
  let hadDocument = false;
  beforeAll(() => {
    hadDocument = 'document' in g;
    if (!hadDocument) g.document = { createElement: () => ({ width: 0, height: 0, getContext: () => null }) };
  });
  afterAll(() => { if (!hadDocument) delete g.document; });

  it('spawns the children as MUs and registers them as loads (stack: nearest carrier below)', async () => {
    const scene = new Scene();
    const source = await sourceFor(loadedPalletTemplate(4, 2), scene);
    const carrier = source.spawnMU() as RVMovingUnit;
    expect(carrier).toBeInstanceOf(RVMovingUnit);
    expect(carrier.isInstanced).toBe(false);
    const cartons = carrier.node.getObjectByName('Cartons');
    expect(cartons).toBeDefined();
    expect(cartons?.parent).toBe(carrier.node);

    // Layer 1 rests on the pallet, layer 2 on layer 1: 4 direct loads, 8 in the tree.
    expect(carrier.loadedMus).toHaveLength(4);
    const tree = treeOf(carrier);
    expect(tree).toHaveLength(8);
    for (const load of carrier.loadedMus) expect(load.loadedMus).toHaveLength(1);
    for (const load of tree) {
      expect(load).toBeInstanceOf(RVMovingUnit);
      expect(isMUNode(load.node)).toBe(true);
      // Both layers keep their template parent, even though the upper layer
      // is logically loaded onto the lower layer.
      expect(load.node.parent).toBe(cartons);
    }
    // The carrier is measured WITHOUT its loads: pallet height, not stack height.
    carrier.updateAABB();
    const size = carrier.aabb.max.clone().sub(carrier.aabb.min);
    expect(size.y).toBeCloseTo(PALLET[1], 3);
  });

  it('a child MU that rests on nothing still rides on the carrier', async () => {
    const scene = new Scene();
    const template = muNode('Pallet', PALLET);
    template.add(muNode('Floating', PART, [0, PALLET[1] + 0.5, 0]));
    const carrier = (await sourceFor(template, scene)).spawnMU() as RVMovingUnit;
    expect(carrier.loadedMus.map((m) => m.node.name)).toEqual(['Floating']);
  });

  it('never spawns a carrier without its loads: waits until the load module is there', async () => {
    const scene = new Scene();
    const template = loadedPalletTemplate(2, 1);
    scene.add(template);
    const sourceNode = new Object3D(); scene.add(sourceNode);
    const source = new RVSource(sourceNode);
    source.spawnParent = scene;
    source.setTemplate(template);
    expect(source.templateLoadsReady).not.toBeNull();
    // Same tick as setTemplate: the module is still on its way.
    expect(source.canSpawn()).toBe(false);
    expect(source.spawnMU()).toBeNull();
    await source.templateLoadsReady;
    expect(source.canSpawn()).toBe(true);
    expect((source.spawnMU() as RVMovingUnit).loadedMus).toHaveLength(2);
  });

  it('a template without child MUs is unchanged (one MU, no loads, nothing loaded on demand)', async () => {
    const scene = new Scene();
    const source = await sourceFor(muNode('Pallet', PALLET), scene);
    expect(source.templateLoadsReady).toBeNull();
    const carrier = source.spawnMU() as RVMovingUnit;
    expect(carrier.loadedMus).toHaveLength(0);
    carrier.updateAABB();
    expect(carrier.aabb.max.y - carrier.aabb.min.y).toBeCloseTo(PALLET[1], 3);
  });

  it('every spawn gets its own children (no load shared between two carriers)', async () => {
    const scene = new Scene();
    const source = await sourceFor(loadedPalletTemplate(3, 1), scene);
    const a = source.spawnMU() as RVMovingUnit;
    const b = source.spawnMU() as RVMovingUnit;
    expect(a.loadedMus).toHaveLength(3);
    expect(b.loadedMus).toHaveLength(3);
    const shared = a.loadedMus.filter((m) => b.loadedMus.includes(m));
    expect(shared).toHaveLength(0);
    expect(a.loadedMus[0].node).not.toBe(b.loadedMus[0].node);
    expect(new Vector3().setFromMatrixPosition(a.node.matrixWorld).x).toBeCloseTo(2, 5);
  });
});
