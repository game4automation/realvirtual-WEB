// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A keep mesh over an INTERLEAVED position attribute picks its real triangles.
 *
 * Unity-exported GLBs interleave position/normal/uv in one buffer view (byteStride 32), so three's
 * GLTFLoader hands every mesh an `InterleavedBufferAttribute`. Chunks are rebuilt by the bake and are
 * packed; a KEEP mesh keeps the loader's geometry. `keepStructure` read `attribute.array` as packed xyz,
 * i.e. it walked triangles assembled from positions, normals and uvs: phantom triangles all around the
 * mesh. On the SEW flow wrapper (2026-11-18) wheel zoom then dollied toward a phantom hit in mid-air and
 * placed the orbit target there, so zoom and pan crawled while orbit stayed normal.
 *
 * The oracle is three's own `Mesh.prototype.raycast` on a de-interleaved copy, both for the brute-force
 * keep path (<= KEEP_BRUTE_TRIS) and for the structure path (more triangles).
 */
import { describe, it, expect } from 'vitest';
import {
  BufferAttribute, BufferGeometry, InterleavedBuffer, InterleavedBufferAttribute, Matrix4, Mesh, MeshBasicMaterial,
  Quaternion, Raycaster, Vector3, type Intersection, type Object3D,
} from 'three';
import { installPickRaycast, keepStructure, KEEP_BRUTE_TRIS } from '../src/core/engine/rv-pick-backend';

/** A strip of `quads` unit quads along +X in the XY plane, interleaved [x y z nx ny nz u v]. */
function interleavedStrip(quads: number): BufferGeometry {
  const verts = (quads + 1) * 2;
  const data = new Float32Array(verts * 8);
  for (let i = 0; i <= quads; i++) {
    for (let k = 0; k < 2; k++) {
      const o = (i * 2 + k) * 8;
      // Normal and uv deliberately far from the positions: read as xyz they make big phantom triangles.
      data.set([i * 0.01, k * 0.05, 0, 0, 0, 1, 0.9, -0.9], o);
    }
  }
  const index = new Uint16Array(quads * 6);
  for (let i = 0; i < quads; i++) index.set([i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 1, i * 2 + 2, i * 2 + 3], i * 6);
  const buffer = new InterleavedBuffer(data, 8);
  const g = new BufferGeometry();
  g.setAttribute('position', new InterleavedBufferAttribute(buffer, 3, 0));
  g.setAttribute('normal', new InterleavedBufferAttribute(buffer, 3, 3));
  g.setAttribute('uv', new InterleavedBufferAttribute(buffer, 2, 6));
  g.setIndex(new BufferAttribute(index, 1));
  return g;
}

/** The keep mesh under a rotated, translated parent frame (as the SEW exit belt). */
function keepMesh(quads: number): Mesh {
  const mesh = new Mesh(interleavedStrip(quads), new MeshBasicMaterial());
  mesh.matrixAutoUpdate = false;
  mesh.matrix.compose(new Vector3(0.5, 0.9, 0.4), new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2), new Vector3(1, 1, 1));
  mesh.matrixWorld.copy(mesh.matrix);
  installPickRaycast(mesh);
  return mesh;
}

/** Vanilla three on a packed copy — the truth. */
function oracle(mesh: Mesh, ray: Raycaster): Intersection<Object3D> | null {
  const g = mesh.geometry.clone().toNonIndexed();
  const packed = new Mesh(new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array(g.attributes.position.array), 3)), mesh.material);
  packed.matrixAutoUpdate = false;
  packed.matrixWorld.copy(mesh.matrixWorld);
  (packed.material as MeshBasicMaterial).side = 2; // keep picks double-sided
  const hits: Intersection<Object3D>[] = [];
  Mesh.prototype.raycast.call(packed, ray, hits);
  hits.sort((a, b) => a.distance - b.distance);
  return hits[0] ?? null;
}

function cast(mesh: Mesh, origin: Vector3, target: Vector3): { got: Intersection<Object3D> | null; want: Intersection<Object3D> | null } {
  const ray = new Raycaster(origin, target.clone().sub(origin).normalize());
  const hits: Intersection<Object3D>[] = [];
  mesh.raycast(ray, hits);
  return { got: hits[0] ?? null, want: oracle(mesh, ray) };
}

describe('keep mesh with an interleaved position attribute (SEW 2026-11-18)', () => {
  for (const [label, quads] of [['brute force', 40], ['structure', KEEP_BRUTE_TRIS]] as const) {
    describe(label, () => {
      it('the keep entry holds packed xyz, not the interleaved buffer', () => {
        const mesh = keepMesh(quads);
        const entry = keepStructure(mesh)!;
        expect(entry).not.toBeNull();
        expect(entry.data !== null).toBe(quads * 2 > KEEP_BRUTE_TRIS);
        const attr = mesh.geometry.getAttribute('position');
        expect(entry.position.length).toBe(attr.count * 3);
        for (let i = 0; i < attr.count; i++) {
          expect(entry.position[i * 3]).toBe(attr.getX(i));
          expect(entry.position[i * 3 + 1]).toBe(attr.getY(i));
          expect(entry.position[i * 3 + 2]).toBe(attr.getZ(i));
        }
      });

      it('a ray onto the strip hits where three hits', () => {
        const mesh = keepMesh(quads);
        const onStrip = new Vector3(0.002, 0.02, 0).applyMatrix4(mesh.matrixWorld);
        const { got, want } = cast(mesh, onStrip.clone().add(new Vector3(1, 0.3, 0.2)), onStrip);
        expect(want).not.toBeNull();
        expect(got).not.toBeNull();
        expect(got!.distance).toBeCloseTo(want!.distance, 6);
        expect(got!.point.distanceTo(want!.point)).toBeLessThan(1e-6);
      });

      it('rays beside the strip find nothing (no phantom triangles)', () => {
        const mesh = keepMesh(quads);
        // Rays in local planes z = 0.1 .. 0.9, parallel to the strip (which lies in z = 0), through the unit cube
        // where the old packed-xyz reading put its phantom triangles. None of them can touch the strip.
        let rays = 0;
        for (let iz = 1; iz <= 9; iz++) {
          for (let ix = 0; ix <= 8; ix++) {
            const z = iz / 10, x = ix / 8;
            const from = new Vector3(x, 2, z).applyMatrix4(mesh.matrixWorld);
            const to = new Vector3(x * 0.7, -2, z * 0.9).applyMatrix4(mesh.matrixWorld);
            const { got, want } = cast(mesh, from, to);
            expect(want).toBeNull();
            expect(got).toBeNull();
            rays++;
          }
        }
        expect(rays).toBe(81);
      });

      it('a rewrite of the interleaved buffer rebuilds the packed copy', () => {
        const mesh = keepMesh(quads);
        const before = keepStructure(mesh)!;
        const attr = mesh.geometry.getAttribute('position') as InterleavedBufferAttribute;
        attr.setY(0, 0.123);
        attr.data.needsUpdate = true;
        const after = keepStructure(mesh)!;
        expect(after).not.toBe(before);
        expect(after.position[1]).toBeCloseTo(0.123, 6);
        expect(keepStructure(mesh)).toBe(after); // unchanged buffer -> cached entry
      });
    });
  }

  it('a plain Float32 xyz attribute is used in place, without a copy', () => {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    g.setIndex([0, 1, 2]);
    const mesh = new Mesh(g, new MeshBasicMaterial());
    mesh.matrixWorld.copy(new Matrix4());
    installPickRaycast(mesh);
    expect(keepStructure(mesh)!.position).toBe(g.getAttribute('position').array);
  });
});
