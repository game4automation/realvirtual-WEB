// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Loads (plan-516) are MUs of their own but passive, so they are not in the
 * ticked MU list. The reconciler still registers each one, and a carrier never
 * takes the meshes of an MU below it: the innermost pick owner wins
 * (contract-bake-picking rule 15a). Before, a spawned loaded pallet owned every
 * carton mesh, so a click on a carton selected the whole pallet.
 */

import { describe, it, expect } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D } from 'three';
import { MuReconciler } from '../src/core/engine/rv-mu-reconciler';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { loadMu } from '../src/core/engine/rv-mu-load';
import type { RVViewer } from '../src/core/rv-viewer';

function muMesh(name: string): Mesh {
  const m = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
  m.name = name;
  m.userData.realvirtual = { MU: {} };
  return m;
}

function harness(mus: RVMovingUnit[]) {
  const registered = new Map<string, Object3D>();
  const owners = new Map<Object3D, Object3D>();
  let selected: string[] = [];
  const viewer = {
    registry: {
      registerNode: (p: string, n: Object3D) => { registered.set(p, n); },
      unregisterNode: (p: string) => { registered.delete(p); },
    },
    raycastManager: {
      addAuxRaycastTarget: (mesh: Object3D, owner: Object3D) => { owners.set(mesh, owner); },
      removeAuxRaycastTarget: (mesh: Object3D) => { owners.delete(mesh); },
    },
    selectionManager: {
      getSnapshot: () => ({ selectedPaths: selected, primaryPath: selected[0] ?? null }),
      selectPaths: (p: string[]) => { selected = p; },
    },
  } as unknown as RVViewer;
  const recon = new MuReconciler({ viewer, getMUs: () => mus });
  return { recon, registered, owners };
}

describe('MuReconciler with loads', () => {
  it('registers every load and lets each MU own only its own meshes', () => {
    const pallet = new RVMovingUnit(muMesh('Pallet'), 'src');
    const carton = new RVMovingUnit(muMesh('Carton'), 'src');
    const top = new RVMovingUnit(muMesh('Top'), 'src');
    expect(loadMu(carton, pallet)).toBe(true);
    expect(loadMu(top, carton)).toBe(true);

    // Only the carrier is ticked.
    const h = harness([pallet]);
    h.recon.reconcile();

    expect(h.recon.objectMap.size).toBe(3);
    expect(h.registered.size).toBe(3);
    expect(h.owners.get(pallet.node)).toBe(pallet.node);
    expect(h.owners.get(carton.node)).toBe(carton.node);
    expect(h.owners.get(top.node)).toBe(top.node);
    expect(carton.node.userData._muRef).toBe(carton);
  });

  it('unregisters the loads with their carrier', () => {
    const pallet = new RVMovingUnit(muMesh('Pallet'), 'src');
    const carton = new RVMovingUnit(muMesh('Carton'), 'src');
    loadMu(carton, pallet);
    const mus = [pallet];
    const h = harness(mus);
    h.recon.reconcile();
    expect(h.owners.size).toBe(2);

    mus.length = 0; // consumed by the sink
    h.recon.reconcile();
    expect(h.recon.objectMap.size).toBe(0);
    expect(h.owners.size).toBe(0);
    expect(carton.node.userData._muSelectable).toBeUndefined();
  });

  it('a load taken off its carrier stays registered under its own path', () => {
    const pallet = new RVMovingUnit(muMesh('Pallet'), 'src');
    const carton = new RVMovingUnit(muMesh('Carton'), 'src');
    loadMu(carton, pallet);
    const mus = [pallet];
    const h = harness(mus);
    h.recon.reconcile();
    const path = h.recon.objectMap.get(carton)!.path;

    // Gripped: no longer a load, back in the ticked list.
    pallet.loadedMus.length = 0;
    carton.loadedOn = null;
    mus.push(carton);
    h.recon.reconcile();
    expect(h.recon.objectMap.get(carton)?.path).toBe(path);
    expect(h.owners.get(carton.node)).toBe(carton.node);
  });
});
