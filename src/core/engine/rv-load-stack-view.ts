// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  BoxGeometry, Color, InstancedMesh, Matrix4, MeshDepthMaterial, MeshStandardMaterial,
  RGBADepthPacking,
} from 'three';
import type { BufferGeometry, Material, Mesh, Object3D } from 'three';
import { RVLoadStack } from './rv-load-stack';
import { MM_TO_METERS } from './rv-constants';
import { readSizeExtents, unityPositionToGltf } from './rv-coordinate-utils';
import { getSourceTemplateMaterial } from './rv-source';
import type { MUDataJson } from './rv-mu-data-doc-types';
import { loadStackDataPaths, loadStackLayout, writeLoadStackData, writeLoadStackLayout } from './rv-load-stack-layout';
import type { LoadStackBuffers, LoadStackDataPaths, LoadStackLayout } from './rv-load-stack-layout';
import { LoadStackPickHull } from './rv-load-stack-pick-hull';
import { LOAD_STACK_MESH_MARK } from './rv-constants';

/** Runtime-only mark; highlight and pick-source consumers exclude these objects. */
export { LOAD_STACK_MESH_MARK } from './rv-constants';
const pickHulls = new WeakMap<InstancedMesh, LoadStackPickHull>();

/** CartonMesh must be a descendant, as required by the template-relative copy. */
export function loadStackSourceInTemplate(source: Object3D | null, root: Object3D): boolean {
  for (let node = source?.parent; node; node = node.parent) if (node === root) return true;
  return false;
}

/** Worker transfers can temporarily detach any CPU array, including shared GLB views. */
export function loadStackSourceUnreadable(source: Object3D | null): boolean {
  if (!(source as Mesh | null)?.isMesh) return false;
  try {
    const geometry = (source as Mesh).geometry;
    const attributes = [...Object.values(geometry.attributes), geometry.index,
      ...Object.values(geometry.morphAttributes).flat()];
    return attributes.some(attribute => attribute && attribute.count > 0 &&
      (!attribute.array || attribute.array.byteLength === 0));
  } catch { return true; }
}

/** Build a descendant transform without capturing any world-space placement pose. */
function relativeTransform(node: Object3D, root: Object3D): Matrix4 | null {
  const result = new Matrix4();
  for (let n: Object3D | null = node; n !== root; n = n.parent) {
    if (!n) return null;
    if (n.matrixAutoUpdate) n.updateMatrix();
    result.premultiply(n.matrix);
  }
  return result;
}

/** One resource owner per template/component, shared by every clone of that template.
 * Source geometry/material are copied once; their textures remain borrowed from the asset.
 * Only this owner frees these copies. A consumed MU frees just its InstancedMesh buffers.
 */
export class LoadStackTemplateView {
  readonly geometry!: BufferGeometry;
  readonly material!: Material | Material[];
  readonly sourceUnreadable: boolean;
  readonly depth = new MeshDepthMaterial({ depthPacking: RGBADepthPacking });
  readonly capacity: number;
  private readonly layout: LoadStackLayout;
  private readonly buffers: LoadStackBuffers;
  private readonly matrices: Matrix4[] = [];
  private readonly colors = new Map<string, Color>();
  private readonly defaultColor = new Color();
  private paths: LoadStackDataPaths | null = null;

  constructor(readonly config: RVLoadStack, readonly root: Object3D) {
    try {
      this.capacity = Number.isInteger(config.MaxCount) && config.MaxCount >= 1 && config.MaxCount <= 500
        ? config.MaxCount : 0;
      // Offset has already crossed the Unity/glTF boundary in applySchema (unityCoords).
      // The pure layout uses length/width/height, so add that scene-position offset below.
      this.layout = {
        ...loadStackLayout(config), offset: [0, 0, 0],
        maxCount: this.capacity,
      };
      this.buffers = {
        positions: new Float64Array(this.capacity * 3), rotations: new Float32Array(this.capacity),
        keys: new Array<string | undefined>(this.capacity),
      };
      const offset = config.Offset.clone().divideScalar(MM_TO_METERS);
      const validOffset = [config.Offset.x, config.Offset.y, config.Offset.z]
        .every(v => Number.isFinite(v) && Math.abs(v) <= 5000);
      const n = validOffset ? writeLoadStackLayout(this.layout, this.capacity, this.buffers) : 0;
      const source = config.CartonMesh as Mesh | null;
      const sourcePose = source?.isMesh && source !== root ? relativeTransform(source, root) : null;
      this.sourceUnreadable = !!sourcePose && loadStackSourceUnreadable(source);
      if (source?.isMesh && sourcePose && !this.sourceUnreadable) {
        const materials: Material[] = [];
        let geometry: BufferGeometry | undefined;
        try {
          geometry = source.geometry.clone();
          geometry.applyMatrix4(sourcePose);
          const material = getSourceTemplateMaterial(source) ?? source.material;
          for (const entry of Array.isArray(material) ? material : [material]) materials.push(entry.clone());
          this.geometry = geometry;
          this.material = Array.isArray(material) ? materials : materials[0];
        } catch {
          geometry?.dispose();
          for (const material of materials) material.dispose();
          this.sourceUnreadable = true;
        }
      }
      if (!this.geometry) {
        const { local } = readSizeExtents(config.CartonSize, RVLoadStack.schema.CartonSize.sizeExtents);
        const [x, y, z] = local.divideScalar(MM_TO_METERS).toArray();
        this.geometry = new BoxGeometry(n ? x : 0, n ? y : 0, n ? z : 0);
        this.material = new MeshStandardMaterial({ color: 0xffffff });
      }
      // The grid and source pose are both relative to the MU root (R2-11).
      for (let i = 0; i < n; i++) {
        const p = this.buffers.positions;
        const center = unityPositionToGltf(p[i * 3], p[i * 3 + 2], p[i * 3 + 1])
          .divideScalar(MM_TO_METERS).add(offset);
        this.matrices.push(new Matrix4().makeTranslation(center.x, center.y, center.z));
      }
      this.configureData();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** Paths and colours can change without touching the fixed placement matrices. */
  configureData(): void {
    const c = this.config;
    this.paths = loadStackDataPaths(c);
    this.colors.clear();
    for (const entry of c.Colors) this.colors.set(entry.Key, new Color(entry.Color));
    this.defaultColor.set(c.DefaultColor);
  }

  createMesh(parent: Object3D, registerPickHull?: (mesh: Mesh, owner: Object3D) => () => void): InstancedMesh {
    const mesh = new InstancedMesh(this.geometry, this.material, this.capacity);
    mesh.name = 'LoadStack cartons';
    mesh.userData[LOAD_STACK_MESH_MARK] = true;
    mesh.userData._rvRuntimeVisual = true;
    mesh.castShadow = true;
    mesh.customDepthMaterial = this.depth;
    // Compute both bounds while count still equals FULL capacity (R2-6).
    for (let i = 0; i < this.capacity; i++) {
      mesh.setMatrixAt(i, this.matrices[i] ?? new Matrix4());
      mesh.setColorAt(i, this.defaultColor);
    }
    mesh.computeBoundingBox(); mesh.computeBoundingSphere();
    mesh.instanceMatrix.needsUpdate = true;
    mesh.count = 0; mesh.visible = false;
    parent.add(mesh);
    if (registerPickHull) pickHulls.set(mesh, new LoadStackPickHull(parent, LOAD_STACK_MESH_MARK, registerPickHull));
    return mesh;
  }

  update(mesh: InstancedMesh, document: MUDataJson): void {
    const n = this.paths && this.matrices.length === this.capacity
      ? writeLoadStackData(this.layout, document, this.paths, this.buffers) : 0;
    mesh.count = n; mesh.visible = n > 0;
    for (let i = 0; i < n; i++) {
      const key = this.buffers.keys[i];
      mesh.setColorAt(i, key === undefined ? this.defaultColor : this.colors.get(key) ?? this.defaultColor);
    }
    if (n && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    pickHulls.get(mesh)?.update(mesh, this.matrices);
  }

  dispose(): void {
    this.geometry?.dispose();
    if (Array.isArray(this.material)) for (const material of this.material) material.dispose();
    else this.material?.dispose();
    this.depth.dispose();
  }
}

/** InstancedMesh.dispose releases its per-MU GPU buffers, never shared resources. */
export function disposeLoadStackMesh(mesh: InstancedMesh): void {
  pickHulls.get(mesh)?.dispose(); pickHulls.delete(mesh);
  mesh.removeFromParent();
  mesh.dispose();
}
