// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Mesh, Object3D } from 'three';
import { getComponentInstances, type RVComponent } from './rv-component-registry';
import { materialLayers } from './rv-material-layer-hooks';

type MaterialOwner = RVComponent & {
  restoreAuthoredMaterialOn?(cloneNode: Object3D): void;
  suspendMaterialUpdates?(): () => void;
};

/** Additional to the legacy Lamp path; no component type list or lazy-body import. */
export function restoreAuthoredComponentMaterials(live: Object3D, clone: Object3D): void {
  for (const instance of getComponentInstances(live) as MaterialOwner[]) instance.restoreAuthoredMaterialOn?.(clone);
  const count = Math.min(live.children.length, clone.children.length);
  for (let i = 0; i < count; i++) restoreAuthoredComponentMaterials(live.children[i], clone.children[i]);
}

/** Borrow authored materials AFTER the scroll shield, and restore in reverse order.
 * Only opt-in owners are visited: Lamp's existing export path stays unchanged. */
export function withAuthoredComponentMaterials(root: Object3D): { restore(beforeResume?: () => void): void } {
  const snapshots: Array<{ mesh: Mesh; runtime: Mesh['material']; authored: Mesh['material'] }> = [];
  const resume: Array<() => void> = [];
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.isMesh) snapshots.push({ mesh, runtime: mesh.material, authored: mesh.material });
    for (const instance of getComponentInstances(node) as MaterialOwner[]) {
      if (instance.suspendMaterialUpdates) resume.push(instance.suspendMaterialUpdates());
    }
  });
  root.traverse((node) => {
    for (const instance of getComponentInstances(node) as MaterialOwner[]) {
      if (instance.suspendMaterialUpdates) instance.restoreAuthoredMaterialOn?.(node);
    }
  });
  for (const snapshot of snapshots) snapshot.authored = snapshot.mesh.material;
  let restored = false;
  return {
    restore(beforeResume?: () => void): void {
      if (restored) return;
      restored = true;
      for (const { mesh, runtime, authored } of snapshots) {
        if (mesh.material === authored) mesh.material = materialLayers.live(runtime);
      }
      // Restore outer shields before a pending signal is applied. In particular,
      // the scroll shield may still hold the optical clone that FALSE must release.
      try { beforeResume?.(); }
      finally { for (let i = resume.length - 1; i >= 0; i--) resume[i](); }
    },
  };
}
