// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Group } from 'three';
import type { NodeTransform } from '../editor/rv-asset-ops';
import { readGlbJson } from './rv-binary-resources';
import { unwrapGltfRoot } from './rv-gltf-unwrap';

/** Read a cached variant's assembly frame without loading meshes or images.
 * Structural shells reuse the same unwrap policy as parseGlbSubtree. */
export function readParametricRootTransform(bytes: ArrayBuffer): NodeTransform {
  const json = readGlbJson(bytes) as {
    scene?: number;
    scenes?: { name?: string; nodes?: number[]; extras?: Record<string, unknown> }[];
    nodes?: { name?: string; children?: number[]; mesh?: number; camera?: number;
      matrix?: number[]; translation?: [number, number, number]; rotation?: [number, number, number, number];
      scale?: [number, number, number]; extras?: Record<string, unknown> }[];
    meshes?: { primitives: unknown[] }[];
  } | null;
  const scene = json?.scenes?.[json.scene ?? 0];
  if (!scene) throw new Error('Cached parametric GLB has no scene');
  const shell = (index: number, ancestors: ReadonlySet<number>): Group => {
    const def = json!.nodes?.[index];
    if (!def || ancestors.has(index)) throw new Error('Invalid cached parametric node hierarchy');
    const node = new Group();
    node.name = def.name ?? '';
    node.userData = def.extras ?? {};
    Object.assign(node, { isMesh: def.mesh !== undefined && json!.meshes?.[def.mesh]?.primitives.length === 1,
      isCamera: def.camera !== undefined });
    if (def.matrix) {
      node.matrix.fromArray(def.matrix);
      node.matrix.decompose(node.position, node.quaternion, node.scale);
    } else {
      if (def.translation) node.position.fromArray(def.translation);
      if (def.rotation) node.quaternion.fromArray(def.rotation);
      if (def.scale) node.scale.fromArray(def.scale);
    }
    const next = new Set(ancestors); next.add(index);
    for (const child of def.children ?? []) node.add(shell(child, next));
    return node;
  };
  const wrapper = new Group(); wrapper.name = scene.name ?? ''; wrapper.userData = scene.extras ?? {};
  for (const index of scene.nodes ?? []) wrapper.add(shell(index, new Set()));
  const root = unwrapGltfRoot(wrapper);
  return { position: root.position.toArray(), quaternion: root.quaternion.toArray(), scale: root.scale.toArray() };
}
