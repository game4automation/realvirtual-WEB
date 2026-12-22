// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2429 Phase 0.3 — MEASUREMENT (not a feature test): shared geometry through save and bake.
 *
 * One RBG-like subtree (3 meshes, own geometry each, 2 shared preset materials) placed six times
 * with `Object3D.clone()` (shares geometry + material). The same through the document save path
 * (`exportAssetGlb` -> `objectToGlb`), the import weld (`rv-glb-weld`), a reload with the runtime
 * bake (`loadGLB`). Numbers are printed as `[0.3] {...}` lines; the assertions only pin what the
 * plan relies on (sharing survives the export, nothing explodes).
 */
import { describe, expect, it } from 'vitest';
import { BoxGeometry, CylinderGeometry, Group, Mesh, MeshStandardMaterial, Scene, SphereGeometry, type BufferGeometry, type Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { weldImportedGlb } from '../src/core/import/rv-glb-weld';
import { readGlbJson } from '../src/core/engine/rv-binary-resources';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { BakeRegistry, RV_BAKE_CHUNK_KEY } from '../src/core/engine/rv-bake-registry';
import { inlinePickPort } from './fixtures/bake-fixture';

const red = new MeshStandardMaterial({ color: 0xc1121c, name: 'RAL 3020 Traffic Red' });
const grey = new MeshStandardMaterial({ color: 0x808080, name: 'Steel' });

function unit(cloneGeometry: boolean): Group {
  const g = new Group();
  g.name = 'RBG';
  const parts: Array<[string, BufferGeometry, MeshStandardMaterial, [number, number, number]]> = [
    ['Plate', new BoxGeometry(1.2, 0.06, 1.3, 4, 1, 4), red, [0, 0.03, 0]],
    ['Mast', new CylinderGeometry(0.05, 0.05, 9, 24), grey, [0, 4.5, 0]],
    ['Wheel', new SphereGeometry(0.15, 24, 16), grey, [0.5, 0.15, 0.5]],
  ];
  for (const [name, geo, mat, pos] of parts) {
    const m = new Mesh(geo, mat); m.name = name; m.position.set(...pos); g.add(m);
  }
  void cloneGeometry;
  return g;
}

function sixTimes(cloneGeometry: boolean, withComponent: boolean): Group {
  const root = new Group(); root.name = 'Lager';
  const proto = unit(cloneGeometry);
  for (let i = 0; i < 6; i++) {
    const c = proto.clone();            // shares geometry + material
    c.name = `RBG${i + 1}`;
    c.position.set(i * 4.1, 0, 0);
    if (cloneGeometry) c.traverse(o => { const m = o as Mesh; if (m.isMesh) m.geometry = m.geometry.clone(); });
    if (withComponent) c.userData.realvirtual = { Drive: { Direction: 'LinearX' } };
    setNodeId(c, `rbg-${i + 1}`);
    root.add(c);
  }
  setNodeId(root, 'lager');
  return root;
}

function stats(bytes: ArrayBuffer): Record<string, number> {
  const j = readGlbJson(bytes) as { meshes?: unknown[]; accessors?: unknown[]; nodes?: unknown[]; materials?: unknown[] };
  return { bytes: bytes.byteLength, meshes: j.meshes?.length ?? 0, accessors: j.accessors?.length ?? 0, nodes: j.nodes?.length ?? 0, materials: j.materials?.length ?? 0 };
}

function vertices(g: BufferGeometry): number { return g.getAttribute('position').count; }
function sourceCounts(root: Object3D): { unique: number; expanded: number; meshes: number } {
  const seen = new Set<BufferGeometry>(); let unique = 0, expanded = 0, meshes = 0;
  root.traverse(o => {
    const m = o as Mesh; if (!m.isMesh) return;
    meshes++; expanded += vertices(m.geometry);
    if (!seen.has(m.geometry)) { seen.add(m.geometry); unique += vertices(m.geometry); }
  });
  return { unique, expanded, meshes };
}

async function loaded(bytes: ArrayBuffer): Promise<Record<string, number>> {
  const scene = new Scene();
  const result = await loadGLB('shared-geometry-2429.glb', scene, { data: bytes, bakeRegistry: new BakeRegistry(), bakePickPort: inlinePickPort() });
  let chunkMeshes = 0, chunkVerts = 0, otherMeshes = 0;
  const geos = new Set<BufferGeometry>();
  result.root.traverse(o => {
    const m = o as Mesh; if (!m.isMesh) return;
    if (m.userData[RV_BAKE_CHUNK_KEY] !== undefined) chunkMeshes++; else otherMeshes++;
    geos.add(m.geometry);
  });
  let drawn = 0;
  result.root.traverse(o => { if ((o as Mesh).isMesh) drawn++; });
  for (const g of geos) chunkVerts += vertices(g);
  return { drawnMeshes: drawn, chunkNamedMeshes: chunkMeshes, otherMeshes, uniqueGeometries: geos.size, bakedVertices: chunkVerts };
}

describe('plan-2429 0.3 — shared geometry through save, weld, load and bake (measurement)', () => {
  it('six clones: export keeps ONE glTF mesh per geometry; weld keeps it; bake numbers', async () => {
    const shared = sixTimes(false, false), cloned = sixTimes(true, false);
    const src = { shared: sourceCounts(shared), cloned: sourceCounts(cloned) };

    const sharedBytes = await objectToGlb(shared);
    const clonedBytes = await objectToGlb(cloned);
    const sharedWelded = weldImportedGlb(sharedBytes.slice(0), 'shared');
    const docShared = await exportAssetGlb(sixTimes(false, false), 'Lager');

    const out = {
      source: src,
      objectToGlb_shared: stats(sharedBytes),
      objectToGlb_cloned: stats(clonedBytes),
      weld_of_shared: stats(sharedWelded),
      exportAssetGlb_shared: stats(docShared),
    };
    console.log('[0.3] export', JSON.stringify(out));

    const sj = out.objectToGlb_shared, cj = out.objectToGlb_cloned;
    expect(sj.meshes, 'one glTF mesh per distinct (geometry, material) — three, referenced by 18 nodes').toBeLessThan(cj.meshes);
    expect(sj.bytes).toBeLessThan(cj.bytes);
    expect(out.weld_of_shared.meshes, 'the weld keeps the sharing').toBe(sj.meshes);
    expect(out.exportAssetGlb_shared.meshes).toBe(sj.meshes);

    console.log('[0.3] load/bake shared (no component)', JSON.stringify(await loaded(sharedBytes)));
    console.log('[0.3] load/bake cloned (no component)', JSON.stringify(await loaded(clonedBytes)));
    const sharedC = await objectToGlb(sixTimes(false, true));
    console.log('[0.3] load/bake shared (each RBG carries a Drive = boundary)', JSON.stringify(await loaded(sharedC)));
  });

  it('size sweep: 1..12 clones, export bytes and baked vertices (linear or not?)', async () => {
    const rows: Record<string, number>[] = [];
    for (const n of [1, 3, 6, 12]) {
      const root = new Group(); root.name = 'Lager';
      const proto = unit(false);
      for (let i = 0; i < n; i++) { const c = proto.clone(); c.name = `RBG${i + 1}`; c.position.set(i * 4.1, 0, 0); setNodeId(c, `r${i}`); root.add(c); }
      setNodeId(root, 'lager');
      const bytes = await objectToGlb(root);
      rows.push({ clones: n, ...stats(bytes), ...(await loaded(bytes)), expandedVertices: sourceCounts(root).expanded, uniqueVertices: sourceCounts(root).unique });
    }
    console.log('[0.3] sweep', JSON.stringify(rows));
    expect(rows[3].bytes).toBeLessThan(rows[0].bytes * 4);
  });
});

describe('plan-2429 0.3 — scale of the bake (time and size at 50k unique vertices per unit)', () => {
  it('N clones of a ~50k-vertex unit: GLB size stays flat, bake time and baked vertices grow with N', async () => {
    const rows: Record<string, number>[] = [];
    for (const n of [6, 24]) {
      const root = new Group(); root.name = 'Lager';
      const proto = new Group(); proto.name = 'RBG';
      for (let k = 0; k < 2; k++) {
        const m = new Mesh(new SphereGeometry(0.2 + k * 0.1, 158, 79), k ? grey : red); // ~12.7k verts each * ... see unique below
        m.name = `Detail${k}`; m.position.set(k * 0.5, 0.3, 0); proto.add(m);
      }
      for (let i = 0; i < n; i++) { const c = proto.clone(); c.name = `RBG${i + 1}`; c.position.set(i * 1.1, 0, 0); setNodeId(c, `r${i}`); root.add(c); }
      setNodeId(root, 'lager');
      const counts = sourceCounts(root);
      const bytes = await objectToGlb(root);
      const t0 = performance.now();
      const l = await loaded(bytes);
      rows.push({ clones: n, ...counts, glbBytes: bytes.byteLength, loadAndBakeMs: Math.round(performance.now() - t0), ...l });
    }
    console.log('[0.3] scale', JSON.stringify(rows));
    expect(rows[1].glbBytes).toBeLessThan(rows[0].glbBytes * 2);
  });
});
