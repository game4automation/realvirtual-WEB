// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-783 follow-up — one mesh per glTF mesh. A multi-colour CAD part is one glTF node
 * with one mesh of several primitives; GLTFLoader makes a Group with one child Mesh per
 * primitive. `mergeMultiPrimitiveGroups` turns it back into ONE multi-material Mesh that
 * keeps the node's name, userData (NodeId) and sibling slot, and the parse wrapper applies
 * it for every file — so a saved document reloads merged.
 */

import { describe, expect, it } from 'vitest';
import {
  BufferAttribute, BufferGeometry, Group, Mesh, MeshStandardMaterial, Object3D, SkinnedMesh,
  type Material,
} from 'three';
import { mergeMultiPrimitiveGroups } from '../src/core/engine/rv-merge-primitives';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbSubtree } from '../src/core/engine/rv-glb-parse';
import { getNodeId } from '../src/core/engine/rv-node-id';

function tri(z: number, uv = false): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, z, 1, 0, z, 0, 1, z, 1, 1, z]), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  if (uv) g.setAttribute('uv', new BufferAttribute(new Float32Array(8), 2));
  g.setIndex([0, 1, 2, 2, 1, 3]);
  return g;
}

function mat(color: number): MeshStandardMaterial {
  return new MeshStandardMaterial({ color });
}

/** A loader-shaped primitive group: authored node + one unnamed child mesh per primitive. */
function primitiveGroup(name: string, children: Mesh[]): Group {
  const g = new Group();
  g.name = name;
  g.userData = { name, realvirtual: { NodeId: `id-${name}` } };
  g.position.set(1, 2, 3);
  for (const c of children) g.add(c);
  return g;
}

/** Every drawn corner as "x,y,z" in draw order, plus the material index of its group. */
function drawn(mesh: Mesh): string[] {
  const g = mesh.geometry as BufferGeometry;
  const pos = g.getAttribute('position');
  const idx = g.index!;
  const out: string[] = [];
  const groups = g.groups.length > 0 ? g.groups : [{ start: 0, count: idx.count, materialIndex: 0 }];
  for (const gr of groups) {
    for (let i = gr.start; i < gr.start + gr.count; i++) {
      const v = idx.getX(i);
      out.push(`${gr.materialIndex}:${pos.getX(v)},${pos.getY(v)},${pos.getZ(v)}`);
    }
  }
  return out;
}

function meshesOf(root: Object3D): Mesh[] {
  const out: Mesh[] = [];
  root.traverse((n) => { if ((n as Mesh).isMesh) out.push(n as Mesh); });
  return out;
}

describe('mergeMultiPrimitiveGroups', () => {
  it('replaces a primitive group by one multi-material mesh in the same slot', () => {
    const parent = new Group();
    const before = new Object3D(); before.name = 'Before';
    const after = new Object3D(); after.name = 'After';
    const m0 = mat(0xff0000); const m1 = mat(0x00ff00);
    const g = primitiveGroup('Part', [new Mesh(tri(0), m0), new Mesh(tri(1), m1)]);
    const userData = g.userData;
    parent.add(before, g, after);

    const stats = mergeMultiPrimitiveGroups(parent);
    expect(stats).toEqual({ merged: 1, removedMeshes: 2, skipped: 0 });
    expect(parent.children.map((c) => c.name)).toEqual(['Before', 'Part', 'After']);
    const merged = parent.children[1] as Mesh;
    expect(merged.isMesh).toBe(true);
    expect(merged.children).toHaveLength(0);
    expect(merged.userData).toBe(userData);
    expect(getNodeId(merged)).toBe('id-Part');
    expect(merged.position.toArray()).toEqual([1, 2, 3]);
    expect(merged.material).toEqual([m0, m1] as Material[]);
    const geom = merged.geometry as BufferGeometry;
    expect(geom.groups).toEqual([
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
    ]);
    // Bit-identical positions, in primitive order.
    expect(Array.from(geom.getAttribute('position').array)).toEqual([
      ...Array.from(tri(0).getAttribute('position').array),
      ...Array.from(tri(1).getAttribute('position').array),
    ]);
    // Idempotent.
    expect(mergeMultiPrimitiveGroups(parent).merged).toBe(0);
  });

  it('leaves groups alone it cannot merge', () => {
    const parent = new Group();
    // differing attribute sets
    parent.add(primitiveGroup('Uv', [new Mesh(tri(0, true), mat(1)), new Mesh(tri(1), mat(2))]));
    // skinned primitive
    parent.add(primitiveGroup('Skin', [new SkinnedMesh(tri(0), mat(1)), new Mesh(tri(1), mat(2))]));
    // an authored (named) child node is not a primitive → not a candidate
    const named = new Mesh(tri(2), mat(3)); named.userData = { name: 'Named' };
    parent.add(primitiveGroup('Authored', [new Mesh(tri(0), mat(1)), named]));
    const stats = mergeMultiPrimitiveGroups(parent);
    expect(stats.merged).toBe(0);
    expect(stats.skipped).toBe(2);
    expect(parent.children.every((c) => !(c as Mesh).isMesh)).toBe(true);
  });
});

describe('primitive merge on the load path', () => {
  /** A part as GLTFExporter writes a multi-material mesh: one glTF mesh, two primitives. */
  function multiMaterialPart(): Mesh {
    const g = tri(0);
    const extra = tri(1);
    const merged = new BufferGeometry();
    const pos = new Float32Array([...g.getAttribute('position').array, ...extra.getAttribute('position').array]);
    const nrm = new Float32Array([...g.getAttribute('normal').array, ...extra.getAttribute('normal').array]);
    merged.setAttribute('position', new BufferAttribute(pos, 3));
    merged.setAttribute('normal', new BufferAttribute(nrm, 3));
    merged.setIndex([0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7]);
    merged.addGroup(0, 6, 0);
    merged.addGroup(6, 6, 1);
    const m = new Mesh(merged, [mat(0xff0000), mat(0x00ff00)]);
    m.name = 'Part';
    return m;
  }

  it('every parse loads a multi-primitive mesh as ONE mesh (no flag)', async () => {
    const root = new Group(); root.name = 'Root';
    root.add(multiMaterialPart());
    const glb = await objectToGlb(root);

    const mergedTree = await parseGlbSubtree(glb);
    const meshes = meshesOf(mergedTree);
    expect(meshes.length).toBe(1);
    expect(meshes[0].name).toBe('Part');
    expect(Array.isArray(meshes[0].material)).toBe(true);
    expect(drawn(meshes[0])).toEqual(drawn(multiMaterialPart()));
  });

  it('round-trips: a saved merged part reloads merged and identical', async () => {
    const cad = new Group(); cad.name = 'CAD';
    cad.userData = { realvirtual: { CADLink: { File: 'x.step' } } };
    const part = multiMaterialPart();
    part.userData = { realvirtual: { NodeId: 'part-1' } };
    cad.add(part);
    const sibling = new Mesh(tri(3), mat(0x0000ff)); sibling.name = 'Plain';
    cad.add(sibling);
    const root = new Group(); root.name = 'Root';
    root.add(cad);

    const first = await parseGlbSubtree(await objectToGlb(root));
    const loaded = meshesOf(first);
    expect(loaded.map((m) => m.name)).toEqual(['Part', 'Plain']);
    const reloaded = loaded[0];
    expect(getNodeId(reloaded)).toBe('part-1');
    expect(drawn(reloaded)).toEqual(drawn(part));
    const g0 = part.geometry as BufferGeometry;
    const g1 = reloaded.geometry as BufferGeometry;
    expect(g1.groups).toEqual(g0.groups);
    expect(Array.from(g1.getAttribute('position').array)).toEqual(Array.from(g0.getAttribute('position').array));
    expect(Array.from(g1.index!.array)).toEqual(Array.from(g0.index!.array));

    // Save the RELOADED tree again: still the same structure (stable round trip).
    const second = await parseGlbSubtree(await objectToGlb(first));
    const again = meshesOf(second);
    expect(again.map((m) => m.name)).toEqual(['Part', 'Plain']);
    expect(drawn(again[0])).toEqual(drawn(part));
  });
});
