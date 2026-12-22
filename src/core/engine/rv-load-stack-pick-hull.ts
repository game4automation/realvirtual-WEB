// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box3, BoxGeometry, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import type { InstancedMesh, Matrix4, Object3D } from 'three';
import { computeTemplateAABBInfo } from './rv-mu';

let shared: { geometry: BoxGeometry; material: MeshBasicMaterial; users: number } | null = null;
function acquire() {
  shared ??= { geometry: new BoxGeometry(1, 1, 1), material: new MeshBasicMaterial({ visible: false }), users: 0 };
  shared.users++;
  return shared;
}

/** An aux target of the existing MU pick route, never a second pick structure.
 * The material is not drawn; Object3D visibility still gates picks normally.
 * Runtime marks exclude both cartons and hull from highlight / pick sources.
 */
export class LoadStackPickHull {
  private readonly resources = acquire();
  readonly mesh = new Mesh(this.resources.geometry, this.resources.material);
  private readonly base = new Box3();
  private readonly bounds = new Box3();
  private readonly carton = new Box3();
  private readonly size = new Vector3();
  private readonly off: () => void;
  private disposed = false;

  constructor(parent: Object3D, mark: string, register: (mesh: Mesh, owner: Object3D) => () => void) {
    const excluded = new Set<Object3D>();
    parent.traverse(node => { if (node.userData[mark]) excluded.add(node); });
    const { localCenter, halfSize } = computeTemplateAABBInfo(parent, excluded);
    this.base.min.copy(localCenter).sub(halfSize); this.base.max.copy(localCenter).add(halfSize);
    this.mesh.name = 'LoadStack pick hull'; this.mesh.userData[mark] = 'pick-hull';
    this.mesh.userData._rvRuntimeVisual = true;
    this.mesh.visible = false;
    parent.add(this.mesh);
    this.off = register(this.mesh, parent);
  }

  /** Called only for dirty MU data, in the same frame as its carton update. */
  update(cartons: InstancedMesh, matrices: readonly Matrix4[]): void {
    this.mesh.visible = cartons.count > 0;
    if (!this.mesh.visible) return;
    if (!cartons.geometry.boundingBox) cartons.geometry.computeBoundingBox();
    this.bounds.copy(this.base);
    for (let i = 0; i < cartons.count; i++) {
      this.carton.copy(cartons.geometry.boundingBox!).applyMatrix4(matrices[i]);
      this.bounds.union(this.carton);
    }
    this.bounds.getCenter(this.mesh.position);
    this.bounds.getSize(this.size); this.mesh.scale.copy(this.size);
    this.mesh.updateMatrix();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.off(); this.mesh.removeFromParent();
    if (--this.resources.users === 0) {
      this.resources.geometry.dispose(); this.resources.material.dispose();
      shared = null;
    }
  }
}
