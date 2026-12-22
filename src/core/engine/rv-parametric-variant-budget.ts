// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { BufferGeometry, Object3D } from 'three';
import type { BakedAsset } from './rv-bake-chunk';
import { canonicalJSON } from './rv-parametric-hash';

/** CPU geometry arrays retained by one bake, including unmerged meshes. */
export function bakedAssetGeometryBytes(asset: BakedAsset): number {
  const seen = new Set<BufferGeometry>();
  let bytes = 0;
  function add(g: BufferGeometry): void {
    if (seen.has(g)) return;
    seen.add(g);
    for (const attr of Object.values(g.attributes)) bytes += attr.array.byteLength;
    bytes += g.index?.array.byteLength ?? 0;
  }
  for (const chunk of asset.chunks) add(chunk.geometry);
  for (const { mesh } of asset.keep) add(mesh.geometry);
  return bytes;
}

/** Two 32-bit hash lanes over framed metadata and raw typed-array views. */
export function variantFingerprint(asset: BakedAsset, inputHashes: ReadonlySet<string>): string | undefined {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  function feed(n: number): void {
    a = Math.imul(a ^ n, 0x01000193);
    b = Math.imul(b ^ n, 0x85ebca6b);
    b ^= b >>> 13;
  }
  function field(value: unknown): void {
    const s = canonicalJSON(value);
    feed(s.length);
    for (let i = 0; i < s.length; i++) feed(s.charCodeAt(i));
  }
  function geometry(g: BufferGeometry): void {
    if (Object.keys(g.morphAttributes).length) throw new Error('Morph targets');
    field([g.groups, g.drawRange.start, g.drawRange.count === Infinity ? null : g.drawRange.count]);
    function attribute(name: string | null, attr: BufferGeometry['attributes'][string]): void {
      const v = attr.array;
      field([name, v.constructor.name, v.byteLength, attr.itemSize, attr.normalized,
        'data' in attr ? [attr.data.stride, attr.offset] : null]);
      // Whole 32-bit words where aligned: heavy conveyor variants carry ~5 MB of arrays.
      const words = v.byteOffset % 4 === 0 ? v.byteLength >>> 2 : 0;
      const view = new Uint32Array(v.buffer, v.byteOffset, words);
      for (let i = 0; i < view.length; i++) feed(view[i]);
      const tail = new Uint8Array(v.buffer, v.byteOffset + words * 4, v.byteLength - words * 4);
      for (let i = 0; i < tail.length; i++) feed(tail[i]);
    }
    for (const name of Object.keys(g.attributes).sort()) attribute(name, g.attributes[name]);
    if (g.index) attribute(null, g.index);
  }
  try {
    for (const chunk of asset.chunks) {
      field(['chunk', chunk.key, chunk.material.name]);
      geometry(chunk.geometry);
    }
    // Ignore only the Values and input stamp installed for this request.
    // Each placement applies its own overrides to the shared template.
    function nodeData(path: string, node: Object3D): void {
      const rv = node.userData.realvirtual;
      let data = rv ?? null;
      if (inputHashes.has(rv?.ParametricComponent?.BakedInputHash)) {
        const pc = { ...rv.ParametricComponent };
        delete pc.Values;
        delete pc.BakedInputHash;
        data = { ...rv, ParametricComponent: pc };
      }
      field([path, node.matrix.elements, node.visible, data]);
    }
    // The WHOLE template, not only logic nodes: nested placements and other claims
    // live on plain nodes (a child's positionMm made 12 parent variants look equal).
    (function walk(node: Object3D, path: string): void {
      nodeData(path, node);
      node.children.forEach((child, i) => walk(child, `${path}/${i}:${child.name}`));
    })(asset.template, '');
    for (const { path, template } of asset.logicNodes) nodeData(path, template);
    for (const { path, mesh } of asset.keep) {
      if ('isSkinnedMesh' in mesh || 'isInstancedMesh' in mesh) return undefined;
      nodeData(path, mesh);
      field(['keep', (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map(m => m.name)]);
      geometry(mesh.geometry);
    }
    return `${a}:${b}`;
  } catch {
    // Unsupported attributes or non-JSON extras must never prevent a bake.
    return undefined;
  }
}
