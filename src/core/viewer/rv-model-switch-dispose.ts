// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { RVFreeBody, RVMovable } from '../engine/rv-free-body';
import { disposeComponentOnce } from '../engine/rv-dispose-component';
import type { RVViewer } from '../rv-viewer';

/** Snapshot before disposal: a component can detach children or unregister itself. */
export function disposeModelSwitchComponents(registry: RVViewer['registry'], roots: Iterable<Object3D>, seen: Set<unknown>): void {
  const components: [string, unknown][] = [];
  for (const root of roots) root.traverse(node => {
    const path = registry?.getPathForNode(node);
    if (path) for (const [, component] of registry!.getComponentsAt(path)) components.push([path, component]);
  });
  for (const [path, component] of components) disposeComponentOnce(component, seen, path);
}

export function clearModelSwitchManagers(v: RVViewer, seen: Set<unknown>): void {
  // Share the root sweep set with manager fallbacks, including failed disposals.
  RVFreeBody.clearAll(seen);
  RVMovable.clearAll(seen);
  v.componentStats.clear();
  // Restore Lamp-owned material clones before the generic material teardown.
  v.lampManager.clear(seen);
  // plan-529: dispose every WebLabel visual (canvas textures, plate geometry)
  // BEFORE the generic geometry teardown walks the model tree.
  v.webLabelManager.clear(seen);
  // plan-543: the operator windows of the model's WebOperatorPanels go with it.
  v.webOperatorPanels.clear();
  // Same for the scene-button caps: dispose restores their authored material
  // and drops the lit/unlit clone pair BEFORE those originals are freed.
  v.sceneButtonManager.clear(seen);
  // Same for EnergyChain rigs: dispose restores the original meshes and drops
  // the skinned sidecars BEFORE their shared geometry/materials are freed.
  v.energyChainManager.clear(seen);
  // Same for Chain elements: dispose removes the runtime clones BEFORE the
  // shared template geometry/materials they reference are freed.
  v.chainManager.clear(seen);
  // Same for the web: dispose drops the generated band geometry, the cloned
  // band texture and the procedural rolls BEFORE the generic geometry
  // teardown below frees what they reference.
  v.ribbonManager.clear(seen);
  // plan-2333: the scrollers put the original materials and geometries back and
  // free their clones BEFORE the generic teardown below frees the originals.
  v.textureScrollManager?.clear(seen);
  v.ribbonManager.setSignalWriter((address, value) => {
    v.signalStore?.setByPath(address, value);
  });
  // plan-405: destroy the worker-side SDF grids (frees their WASM linear
  // memory and unsubscribes every grid-bound listener) and dispose the chunk
  // geometries — BEFORE the generic geometry teardown below, which would
  // otherwise walk a subtree whose buffers the worker still writes into.
  v.machiningManager.clear();
}
