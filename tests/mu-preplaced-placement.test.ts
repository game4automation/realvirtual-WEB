// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * mu-preplaced-placement.test.ts — plan-791: pre-placed MUs inside placements.
 *
 * An authored MU of a placed asset behaves as in the main model: each
 * placement classifies its own MUs (a nested placement its own), a Source
 * template stays a template, a placement that materialises after sim start
 * joins at the next tick with the pose it has by then, a reset puts the MUs
 * back into their placement, and the removal of a placement releases them
 * wherever they travelled. A placed asset whose ROOT is an MU is the live MU
 * itself (bake-picking rule 8, clarification 2026-12-09).
 */

import { describe, it, expect } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import {
  classifyPlacedPreplacedMUs, classifyPreplacedMUs, collectPlacementRoots,
} from '../src/core/engine/rv-preplaced-mus';
import {
  disposePlacedRoot, integratePlacedPreplacedMUs,
  type PlacedRootDisposeHost, type PlacementHost,
} from '../src/core/engine/rv-placement-integrate';
import { getCapabilities } from '../src/core/engine/rv-component-registry';
import { RV_CARRIED_ROOT_KEYS_KEY } from '../src/core/engine/rv-carried-root-keys';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';
import { PALLET, PART, muNode, muOf } from './_mu-preplaced-fixture';

const DT = 1 / 60;

/** A placement root the way the planner / the instancer marks one. */
function placement(name: string, id: string, pos: [number, number, number] = [0, 0, 0]): Object3D {
  const root = new Object3D();
  root.name = name;
  root.userData._layoutId = id;
  root.position.set(pos[0], pos[1], pos[2]);
  return root;
}

/**
 * `World` (transform-neutral) holding the station placement `A` at x = 5 with a
 * pallet and a part resting on it, plus a nested placement `Inner` inside `A`
 * that carries one MU of its own.
 */
function stationScene(): { world: Object3D; a: Object3D; pallet: Object3D; part: Object3D; inner: Object3D; innerMU: Object3D } {
  const world = new Object3D();
  world.name = 'World';
  const a = placement('A', 'lay_a', [5, 0, 0]);
  world.add(a);
  const pallet = muNode('Pallet', PALLET, [1, 0, 0]);
  const part = muNode('Part', PART, [1, PALLET[1], 0]);
  a.add(pallet, part);
  const inner = new Object3D();
  inner.name = 'Inner';
  inner.userData._layoutNestedOf = 'lay_a';
  inner.position.set(0, 0, 2);
  a.add(inner);
  const innerMU = muNode('InnerPallet', PALLET);
  inner.add(innerMU);
  stampLayoutObject(a);
  world.updateMatrixWorld(true);
  return { world, a, pallet, part, inner, innerMU };
}

/** The planner and the instancer mark EVERY node of a placement, not only its root. */
function stampLayoutObject(root: Object3D): void {
  root.traverse((n) => { n.userData._layoutObject = true; });
}

function worldPos(node: Object3D): Vector3 {
  node.updateWorldMatrix(true, false);
  return new Vector3().setFromMatrixPosition(node.matrixWorld);
}

function host(tm: RVTransportManager, extra: Partial<PlacementHost> = {}): PlacementHost {
  return { transportManager: tm, logicRunState: 'active', ...extra } as unknown as PlacementHost;
}

describe('classification per placement (plan-791)', () => {
  it('the main-model call stops at a placement root; the placement classifies its own MUs, a nested one its own', () => {
    const { world, a, pallet, part, inner, innerMU } = stationScene();
    world.add(muNode('Free', PART, [-1, 0, 0]));
    pallet.visible = false; // the traversal hides every MU node
    const tm = new RVTransportManager();

    expect(classifyPreplacedMUs(world, tm).map((m) => m.node.name)).toEqual(['Free']);
    expect(pallet.visible).toBe(false);

    expect(classifyPlacedPreplacedMUs(a, tm).map((m) => m.node.name).sort()).toEqual(['Pallet', 'Part']);
    expect(pallet.visible).toBe(true);
    expect(tm.isPreplacedNode(innerMU)).toBe(false);

    expect(classifyPlacedPreplacedMUs(inner, tm).map((m) => m.node.name)).toEqual(['InnerPallet']);
    // Idempotent, each call.
    expect(classifyPlacedPreplacedMUs(a, tm)).toEqual([]);
    expect(classifyPlacedPreplacedMUs(inner, tm)).toEqual([]);
    expect(tm.preplacedMUs.length).toBe(4);
    expect(muOf(tm, part).snapshot?.parent).toBe(a);
    expect(collectPlacementRoots(world)).toEqual([a, inner]);
  });

  it('a Source template inside a placement stays a template', () => {
    const { a, pallet } = stationScene();
    const sourceNode = new Object3D();
    sourceNode.name = 'Src';
    a.add(sourceNode);
    const template = muNode('Template', PART, [0, 0, -1]);
    template.visible = false;
    template.add(muNode('TemplateChild', PART, [0, PART[1], 0]));
    a.add(template);
    stampLayoutObject(a);
    const tm = new RVTransportManager();
    tm.sources = [{ node: sourceNode, muTemplate: template } as unknown as RVSource];

    const names = classifyPlacedPreplacedMUs(a, tm).map((m) => m.node.name).sort();
    expect(names).toEqual(['Pallet', 'Part']);
    expect(template.visible).toBe(false);
    expect(tm.isPreplacedNode(template)).toBe(false);
    expect(tm.isPreplacedNode(pallet)).toBe(true);
  });

  it.each([false, true])('a self-template Source with a carried MU stays a template (neutral wrapper: %s) and still spawns', (wrapped) => {
    const world = new Scene();
    const template = muNode('EuropalletLoaded', PALLET, wrapped ? [-5, 0, 0] : [0, 0, 0]);
    template.userData.realvirtual.Source = { ThisObjectAsMU: template.name };
    const root = wrapped ? placement('PalletSource', 'lay_src') : template;
    root.userData._layoutId = 'lay_src';
    root.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['MU'];
    if (wrapped) {
      // moveWrappedRootComponents moves MU to the wrapper; Source stays on the asset root.
      root.userData.realvirtual = { MU: template.userData.realvirtual.MU };
      delete template.userData.realvirtual.MU;
      root.add(template);
    }
    world.add(root);
    stampLayoutObject(root);
    world.updateMatrixWorld(true);
    const tm = new RVTransportManager();
    const source = new RVSource(template);
    source.init({ registry: new NodeRegistry(), signalStore: new SignalStore(), scene: world,
      root, transportManager: tm, reapply: new SignalReapplyRegistry() });

    try {
      expect(source.muTemplate).toBe(template);
      expect(classifyPlacedPreplacedMUs(root, tm)).toEqual([]);
      expect(tm.isPreplacedNode(root)).toBe(false);
      expect(tm.isPreplacedNode(template)).toBe(false);
      expect(tm.activatePreplaced()).toBe(0);

      const spawned = source.spawnMU()!;
      expect(spawned).not.toBeNull();
      expect(spawned.node).not.toBe(root);
      expect(spawned.node).not.toBe(template);
      expect(spawned.node.parent).toBe(world);
      expect(spawned.node.visible).toBe(true);
      expect(root.parent).toBe(world);
      expect(template.parent).toBe(wrapped ? root : world);
      source.despawnMU(spawned);
    } finally {
      source.dispose();
    }
  });

  it.each(['node', 'muTemplate'] as const)('a carried MU referenced through Source.%s stays a template', (reference) => {
    const world = new Object3D();
    const root = muNode('WrappedTemplate', PALLET);
    root.userData._layoutId = 'lay_template';
    root.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['MU'];
    const assetRoot = new Object3D();
    root.add(assetRoot);
    world.add(root);
    const tm = new RVTransportManager();
    tm.sources = [{
      node: reference === 'node' ? assetRoot : new Object3D(),
      muTemplate: reference === 'muTemplate' ? assetRoot : null,
    } as unknown as RVSource];

    expect(classifyPlacedPreplacedMUs(root, tm)).toEqual([]);
    expect(tm.isPreplacedNode(root)).toBe(false);
  });

  it.each([false, true])('a carried MU without a referencing Source is live (neutral wrapper: %s)', (wrapped) => {
    const world = new Object3D();
    const root = muNode('PalletAsset', PALLET);
    root.userData._layoutId = 'lay_p';
    root.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['MU'];
    if (wrapped) root.add(new Object3D());
    world.add(root);
    const tm = new RVTransportManager();

    expect(classifyPlacedPreplacedMUs(root, tm).map((m) => m.node)).toEqual([root]);
    expect(tm.isPreplacedNode(root)).toBe(true);
  });

  it('a Source referencing a deeper descendant does not make the carried root MU a template', () => {
    const world = new Object3D();
    const root = muNode('PalletAsset', PALLET);
    root.userData._layoutId = 'lay_p';
    root.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['MU'];
    const group = new Object3D();
    const template = muNode('SeparateTemplate', PART);
    group.add(template);
    root.add(group);
    world.add(root);
    const tm = new RVTransportManager();
    tm.sources = [{ node: template, muTemplate: template } as RVSource];

    expect(classifyPlacedPreplacedMUs(root, tm).map((m) => m.node)).toEqual([root]);
    expect(tm.isPreplacedNode(root)).toBe(true);
    expect(tm.isPreplacedNode(template)).toBe(false);
  });

  it('an authored root MU stays live when a Source references its direct child', () => {
    const world = new Object3D();
    const root = muNode('PalletAsset', PALLET);
    root.userData._layoutId = 'lay_p';
    const template = muNode('SeparateTemplate', PART);
    root.add(template);
    world.add(root);
    const tm = new RVTransportManager();
    tm.sources = [{ node: template, muTemplate: template } as unknown as RVSource];

    expect(classifyPlacedPreplacedMUs(root, tm).map((m) => m.node)).toEqual([root]);
    expect(tm.isPreplacedNode(root)).toBe(true);
    expect(tm.isPreplacedNode(template)).toBe(false);
  });
});

describe('late activation (plan-791)', () => {
  it('a placement registered after sim start joins at the next tick, at the pose it has by then', () => {
    const { world, a, pallet, part } = stationScene();
    const tm = new RVTransportManager();
    expect(tm.activatePreplaced()).toBe(0); // sim start with nothing registered

    classifyPlacedPreplacedMUs(a, tm);
    expect(tm.mus.length).toBe(0); // not at registration: the pose may still follow
    a.position.set(20, 0, 3); // the planner applies the placement pose after the integration
    tm.update(DT);

    const palletMU = muOf(tm, pallet);
    expect(tm.mus).toEqual([palletMU]);
    expect(pallet.parent).toBe(world); // transform-neutral spawn parent, never the placement root
    expect(muOf(tm, part).loadedOn).toBe(palletMU);
    const p = worldPos(pallet);
    expect(p.x).toBeCloseTo(21, 5);
    expect(p.z).toBeCloseTo(3, 5);
  });

  it('nothing joins before the host started the pre-placed MUs (gated, DES, mode switch)', () => {
    const { a } = stationScene();
    const tm = new RVTransportManager();
    classifyPlacedPreplacedMUs(a, tm);
    tm.update(DT);
    expect(tm.mus.length).toBe(0);

    tm.activatePreplaced();
    expect(tm.mus.length).toBe(1);
    tm.restorePreplaced(false); // mode switch / unload: back home, not simulated
    tm.update(DT);
    expect(tm.mus.length).toBe(0);
  });

  it('a second placement joins while the first one runs; a call with nothing new changes nothing', () => {
    const { world, a } = stationScene();
    const tm = new RVTransportManager();
    classifyPlacedPreplacedMUs(a, tm);
    expect(tm.activatePreplaced()).toBe(1);
    expect(tm.activatePreplaced()).toBe(0);

    const b = placement('B', 'lay_b', [-5, 0, 0]);
    world.add(b);
    const palletB = muNode('PalletB', PALLET);
    b.add(palletB);
    stampLayoutObject(b);
    classifyPlacedPreplacedMUs(b, tm);
    tm.update(DT);
    expect(tm.mus.map((m) => (m as { node: Object3D }).node.name).sort()).toEqual(['Pallet', 'PalletB']);
  });

  it('reset puts every MU back into its placement and activates it again', () => {
    const { world, a, pallet, part } = stationScene();
    const tm = new RVTransportManager();
    classifyPlacedPreplacedMUs(a, tm);
    tm.activatePreplaced();
    pallet.position.x += 4; // travelled

    tm.restorePreplaced(false);
    expect(pallet.parent).toBe(a);
    expect(part.parent).toBe(a);
    expect(pallet.position.toArray()).toEqual([1, 0, 0]);

    tm.restorePreplaced(true);
    expect(tm.mus).toEqual([muOf(tm, pallet)]);
    expect(pallet.parent).toBe(world);
    expect(worldPos(pallet).x).toBeCloseTo(6, 5);
  });
});

describe('removal of a placement (plan-791)', () => {
  it('unregisterPreplacedOf releases travelled MUs, loads and nested ones — and leaves the other placement alone', () => {
    const { world, a, pallet, part, inner, innerMU } = stationScene();
    const b = placement('B', 'lay_b', [-5, 0, 0]);
    world.add(b);
    const palletB = muNode('PalletB', PALLET);
    b.add(palletB);
    stampLayoutObject(b);
    const tm = new RVTransportManager();
    classifyPlacedPreplacedMUs(a, tm);
    classifyPlacedPreplacedMUs(inner, tm);
    classifyPlacedPreplacedMUs(b, tm);
    tm.activatePreplaced();
    expect(tm.mus.length).toBe(3);
    pallet.position.set(40, 0, 40); // travelled far away from its station
    const carrier = new Object3D(); // … and the nested one was re-parented (grip / carrier)
    world.add(carrier);
    carrier.attach(innerMU);

    expect(tm.unregisterPreplacedOf(a)).toBe(3);

    expect(pallet.parent).toBe(a);
    expect(part.parent).toBe(a);
    expect(innerMU.parent).toBe(inner);
    expect(pallet.position.toArray()).toEqual([1, 0, 0]);
    expect(tm.preplacedMUs.map((m) => m.node.name)).toEqual(['PalletB']);
    expect(tm.mus).toEqual([muOf(tm, palletB)]);
    expect(tm.isPreplacedNode(pallet)).toBe(false);
    expect(tm.unregisterPreplacedOf(a)).toBe(0);
    // The other placement keeps running through a reset.
    tm.restorePreplaced(true);
    expect(tm.mus.length).toBe(1);
    // A placement that comes back classifies again from scratch.
    expect(classifyPlacedPreplacedMUs(a, tm).length).toBe(2);
  });

  it('a nested placement alone is released without touching the placement around it', () => {
    const { a, inner } = stationScene();
    const tm = new RVTransportManager();
    classifyPlacedPreplacedMUs(a, tm);
    classifyPlacedPreplacedMUs(inner, tm);
    expect(tm.unregisterPreplacedOf(inner)).toBe(1);
    expect(tm.preplacedMUs.map((m) => m.node.name).sort()).toEqual(['Pallet', 'Part']);
  });

  it('disposePlacedRoot brings the MUs home before the subtree leaves the scene', () => {
    const { world, a, pallet } = stationScene();
    const tm = new RVTransportManager();
    classifyPlacedPreplacedMUs(a, tm);
    tm.activatePreplaced();
    expect(pallet.parent).toBe(world);

    const viewer = {
      transportManager: tm, registry: null, signalStore: null, logicEngine: null, groups: null, drives: [],
      logicRunState: 'active',
    } as unknown as PlacedRootDisposeHost;
    disposePlacedRoot(viewer, a);

    expect(a.parent).toBeNull();
    expect(pallet.parent).toBe(a); // left the scene with its placement
    expect(world.children.includes(pallet)).toBe(false);
    expect(tm.preplacedMUs.length).toBe(0);
    expect(tm.mus.length).toBe(0);
  });
});

describe('placement integration gates (plan-791)', () => {
  it('not gated: the placement is classified; gated: nothing is, until the release', () => {
    const gated = stationScene();
    gated.pallet.visible = false;
    const tm = new RVTransportManager();
    integratePlacedPreplacedMUs(host(tm), gated.a, true);
    expect(tm.preplacedMUs.length).toBe(0);
    expect(gated.pallet.visible).toBe(false);

    integratePlacedPreplacedMUs(host(tm), gated.a, false); // what the gate release does per placement
    expect(tm.preplacedMUs.map((m) => m.node.name).sort()).toEqual(['Pallet', 'Part']);
    expect(gated.pallet.visible).toBe(true);
  });

  it('an authoring document shows the MUs and simulates none', () => {
    const { a, pallet } = stationScene();
    pallet.visible = false;
    const tm = new RVTransportManager();
    integratePlacedPreplacedMUs(host(tm, { simulatesPreplacedMUs: false }), a, false);
    expect(pallet.visible).toBe(true);
    expect(tm.preplacedMUs.length).toBe(0);
  });

  it('a gated placement whose root is an MU stays visible (not an invisible object nobody can pick)', () => {
    const world = new Object3D();
    const root = muNode('PalletAsset', PALLET, [2, 0, 0]);
    root.userData._layoutId = 'lay_p';
    root.visible = false;
    world.add(root);
    const tm = new RVTransportManager();
    integratePlacedPreplacedMUs(host(tm), root, true);
    expect(root.visible).toBe(true);
    expect(tm.preplacedMUs.length).toBe(0);
  });
});

describe('a placed asset whose root is an MU (plan-791, bake-picking 8)', () => {
  function rootMU(parent: Object3D): Object3D {
    const root = muNode('PalletAsset', PALLET, [2, 0, 0]);
    root.userData._layoutId = 'lay_p';
    stampLayoutObject(root);
    parent.add(root);
    parent.updateMatrixWorld(true);
    return root;
  }

  it('`MU` carries to the placement root', () => {
    expect(getCapabilities('MU').carriesToPlacementRoot).toBe(true);
    expect(getCapabilities('Source').carriesToPlacementRoot).toBe(false);
  });

  it('the placement node is the live MU; its home is the pose the placement has at sim start', () => {
    const world = new Object3D();
    const root = rootMU(world);
    const tm = new RVTransportManager();
    expect(classifyPlacedPreplacedMUs(root, tm).map((m) => m.node)).toEqual([root]);
    root.position.set(7, 0, 1); // the planner applies the pose after the integration
    tm.activatePreplaced();
    expect(tm.mus).toEqual([muOf(tm, root)]);
    expect(root.parent).toBe(world);

    root.position.x += 3; // simulated motion
    tm.restorePreplaced(true);
    expect(root.position.toArray()).toEqual([7, 0, 1]);
    expect(tm.preplacedHomeOf(root)?.position.toArray()).toEqual([7, 0, 1]);
  });

  it('a planner move becomes the home a reset restores — and what a save reads', () => {
    const world = new Object3D();
    const root = rootMU(world);
    const tm = new RVTransportManager();
    classifyPlacedPreplacedMUs(root, tm);
    tm.activatePreplaced();

    root.position.set(-4, 0, 9);
    expect(tm.setPreplacedHome(root)).toBe(true);
    root.position.x += 5; // the simulation moves it on
    expect(tm.preplacedHomeOf(root)?.position.toArray()).toEqual([-4, 0, 9]); // the home, never the simulated pose
    tm.restorePreplaced(true);
    expect(root.position.toArray()).toEqual([-4, 0, 9]);
    expect(tm.setPreplacedHome(new Object3D())).toBe(false);
  });

  it('under a transformed parent it is simulated under the neutral parent and comes back on reset and removal', () => {
    const world = new Object3D();
    const group = new Object3D();
    group.position.set(10, 0, 0);
    world.add(group);
    const root = rootMU(group);
    const tm = new RVTransportManager();
    classifyPlacedPreplacedMUs(root, tm);
    tm.activatePreplaced();
    expect(root.parent).toBe(world);
    expect(worldPos(root).x).toBeCloseTo(12, 5);
    expect(tm.setPreplacedHome(root)).toBe(false); // away from its authored parent: a simulated pose

    tm.restorePreplaced(true);
    expect(root.parent).toBe(world);
    expect(tm.unregisterPreplacedOf(root)).toBe(1);
    expect(root.parent).toBe(group);
    expect(root.position.toArray()).toEqual([2, 0, 0]);
    expect(tm.preplacedMUs.length).toBe(0);
  });
});
