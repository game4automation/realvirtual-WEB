// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { BufferGeometry, Material, Mesh, Object3D, Texture } from 'three';
import { disposeSubtree } from './rv-traverse-utils';

type Resource = BufferGeometry | Material | Texture;
const owners = new WeakMap<Object3D, ParametricResources>();

/** Tracks disposal by the bake too: merged sources die during dropTmp, keep
 * geometries die in BakedAsset.dispose, retained materials die with this lease. */
export class ParametricResources {
  readonly resources: Set<Resource>;
  private disposed = new Set<Resource>();
  private images = new Set<{ close(): void }>();
  private onDispose = (event: { target: unknown }) => { this.disposed.add(event.target as Resource); };
  constructor(geometries: BufferGeometry[], materials: Material[], textures: Texture[] = []) {
    this.resources = new Set<Resource>([...geometries, ...materials, ...textures]);
    for (const texture of textures) {
      const data = texture.source?.data;
      for (const image of Array.isArray(data) ? data : [data]) {
        if (image && typeof image.close === 'function') this.images.add(image);
      }
    }
    for (const r of this.resources) r.addEventListener('dispose', this.onDispose);
  }
  dispose(): void {
    for (const r of this.resources) {
      if (!this.disposed.has(r)) { this.disposed.add(r); r.dispose(); }
      r.removeEventListener('dispose', this.onDispose);
    }
    for (const image of this.images) image.close();
    this.images.clear();
  }
}

export function ownParametricResources(root: Object3D, geometries: BufferGeometry[], materials: Material[], textures: Texture[] = []): ParametricResources {
  const lease = new ParametricResources(geometries, materials, textures);
  owners.set(root, lease);
  return lease;
}

/** A cached GLB variant is a fresh parse: its resources are independent of the
 * family's base parts, unlike an assembly's shared base-part instances. */
export function ownParsedParametricResources(root: Object3D): ParametricResources {
  const geometries: BufferGeometry[] = [], materials: Material[] = [];
  root.traverse(n => {
    const mesh = n as Mesh;
    if (!mesh.isMesh) return;
    geometries.push(mesh.geometry);
    materials.push(...(Array.isArray(mesh.material) ? mesh.material : [mesh.material]));
  });
  const textures = new Set<Texture>();
  for (const material of materials) for (const value of Object.values(material)) {
    if ((value as Texture | null)?.isTexture) textures.add(value as Texture);
  }
  return ownParametricResources(root, geometries, materials, [...textures]);
}

/** Capture before a destructive bake prunes the generated nodes. */
export function parametricResourcesOf(root: Object3D): ParametricResources[] {
  const leases: ParametricResources[] = [];
  root.traverse(n => { const lease = owners.get(n); if (lease) leases.push(lease); });
  return leases;
}

/** Discard an unbaked calculation tree, without double freeing owned resources. */
export function disposeParametricTree(root: Object3D, leases = parametricResourcesOf(root), protectedResources: ReadonlySet<unknown> = new Set()): void {
  const skip = new Set<unknown>(protectedResources);
  for (const lease of leases) for (const resource of lease.resources) skip.add(resource);
  disposeSubtree(root, skip);
  for (const lease of leases) lease.dispose();
}
