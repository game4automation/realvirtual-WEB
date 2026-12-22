// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, type Object3D } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { constructComponentOnNode, type RuntimeNodeDeps } from '../../src/core/engine/rv-scene-loader';
import type { BakeRegistry, PlacementInstance } from '../../src/core/engine/rv-bake-registry';
import type { RVTransparency } from '../../src/core/engine/rv-transparency';
import { materialBase, materialLayerOwner } from '../../src/core/engine/rv-material-base';
import { slotCommand } from '../../src/core/engine/rv-slot-io';
import { dataUrlOf, referenceNode } from './nested-placement-fixture';
import { group, withComponent } from '../fixtures/bake-fixture';

/** Real GLBs, decoder, bake and instancer; the inactive inner owner keeps both panels. */
export async function transparencyPlacementBytes(): Promise<ArrayBuffer> {
  const asset = group('Asset');
  // ModelCache unwraps the GLB to Asset, whose own bake role is ignored.
  // Keep the inactive inner owner below that root so both panels inherit keep.
  const housing = withComponent(group('Housing'), 'Transparency');
  asset.add(housing);
  for (const name of ['PanelA', 'PanelB']) {
    const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ opacity: 0.8 }));
    mesh.name = name; housing.add(mesh);
  }
  try {
    const url = dataUrlOf(await objectToGlb(asset));
    const document = group('Layout');
    document.add(referenceNode('Placement', 'transparency-placement', url, true, [0, 0, 0], 'cat:transparency'));
    return await objectToGlb(document);
  } finally {
    asset.traverse((node) => {
      const mesh = node as Mesh;
      if (mesh.isMesh) { mesh.geometry.dispose(); (mesh.material as MeshStandardMaterial).dispose(); }
    });
  }
}

/** Add the outer owner after materialization, through the production component factory. */
export function activatePlacementTransparency(root: Object3D, deps: RuntimeNodeDeps): RVTransparency {
  root.userData.realvirtual = { ...root.userData.realvirtual, Transparency: {} };
  const component = constructComponentOnNode(deps, root, 'Transparency', {}) as RVTransparency;
  expect(component).toBeTruthy();
  component.onSceneReady({ ...deps, root });
  slotCommand(component, 'SignalTransparent', true);
  return component;
}

/** Observe the real registry release and every write, including any late write after detach. */
export function watchTransparencyPlacement(bakes: BakeRegistry, instance: PlacementInstance, owner: RVTransparency) {
  expect(instance.identity).toBe(false);
  expect(instance.keep).toHaveLength(2);
  const probes = instance.keep.map((mesh) => {
    const optical = mesh.material as MeshStandardMaterial;
    const base = materialBase(optical);
    expect(optical).not.toBe(base);
    const disposeOptical = vi.spyOn(optical, 'dispose');
    const disposeBase = vi.spyOn(base, 'dispose');
    let installed = mesh.material;
    let detachedWrites = 0;
    const write = vi.fn((material: Mesh['material']) => {
      let node: Object3D | null = mesh;
      while (node && node !== owner.node) node = node.parent;
      if (!node) detachedWrites++;
      installed = material;
    });
    Object.defineProperty(mesh, 'material', { configurable: true, get: () => installed, set: write });
    return { mesh, base, disposeOptical, disposeBase, write, detachedWrites: () => detachedWrites };
  });
  const releases: Array<Array<{ baseInstalled: boolean; opticalDisposals: number; baseDisposals: number }>> = [];
  const off = bakes.onRelease((released) => {
    if (released === instance) releases.push(probes.map((p) => ({
      baseInstalled: p.mesh.material === p.base,
      opticalDisposals: p.disposeOptical.mock.calls.length,
      baseDisposals: p.disposeBase.mock.calls.length,
    })));
  });
  return {
    probes, off,
    expectReleased(): void {
      expect(instance.released).toBe(true);
      expect(releases).toEqual([probes.map(() => ({ baseInstalled: true, opticalDisposals: 1, baseDisposals: 0 }))]);
      const retained = owner as unknown as { targets: Array<{ mesh: Mesh }>; meshes: WeakMap<Mesh, unknown> };
      expect(retained.targets).toHaveLength(0);
      for (const p of probes) {
        expect(p.disposeOptical).toHaveBeenCalledTimes(1);
        expect(p.disposeBase).toHaveBeenCalledTimes(1);
        expect(p.write).toHaveBeenCalledTimes(1);
        expect(p.write).toHaveBeenCalledWith(p.base);
        expect(p.detachedWrites()).toBe(0);
        expect(retained.meshes.has(p.mesh)).toBe(false);
        expect(materialLayerOwner(p.mesh)).toBeUndefined();
      }
    },
  };
}
