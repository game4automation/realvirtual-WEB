// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mesh-cleanup-apply — puts cleaned geometries into the editor's document.
 *
 * The body behind `editor.cleanupMeshes`, built like `rv-uv-apply`: per distinct
 * geometry the pure kernel (`rv-mesh-cleanup`) builds a complete new
 * BufferGeometry, which is written to a one-mesh GLB and applied through the
 * existing `replaceNodeGeometry` op — SHA-addressed in the CAD-GLB cache, undo =
 * the previous geometry, replayable after a reload. The caller wraps the call in
 * ONE `doc.withTransaction`, so the whole run is one undo step.
 *
 * Meshes sharing one geometry keep sharing it (one op with `sharedNodePaths`).
 *
 * Multi-material meshes: `replaceNodeGeometry` keeps the node's own material
 * array, so the new geometry's groups must come back from the GLB with the SAME
 * materialIndex values. GLTFExporter writes one primitive per group (only when
 * the mesh's material is an ARRAY), and the parse merges the primitives back
 * with materialIndex = primitive position (`rv-merge-primitives`). Therefore the
 * temp mesh is exported with one placeholder material per group, and a geometry
 * whose groups are not `materialIndex === groupPosition` is skipped
 * (`group-order`) instead of reaching the document with swapped materials.
 */

import { Mesh, MeshBasicMaterial } from 'three';
import type { BufferGeometry, Material, Object3D } from 'three';
import { NodeRegistry } from '../engine/rv-node-registry';
import { unsupportedMeshShapeReason } from '../engine/rv-mesh-guards';
import { objectToGlb } from '../import/rv-import-object';
import type { CadConverter } from '../import/rv-cad-glb-cache';
import { cleanupDuplicateTriangles, MESH_CLEANUP_VERSION, type MeshCleanupStats } from './rv-mesh-cleanup';

/** The part of the editor's document this module needs (an `AssetDocument` satisfies it). */
export interface MeshCleanupTargetDocument {
  replaceNodeGeometry(
    nodePath: string, glbBytes: ArrayBuffer, converter: CadConverter,
    opts?: { quality?: string; sharedNodePaths?: string[] },
  ): Promise<{ sha256: string; prevSha256: string } | null>;
  readonly executor: { geometryKeyOf(geometry: BufferGeometry): { quality: string; converter?: CadConverter } | null };
}

/** Group order does not survive the GLB round trip (see the module doc). */
export const MESH_CLEANUP_GROUP_ORDER = 'group-order';
/** A material array with exactly one group comes back from the GLB without groups. */
export const MESH_CLEANUP_SINGLE_GROUP = 'single-group-material-array';
/** A material array without groups draws nothing — nothing to clean. */
export const MESH_CLEANUP_NO_GROUPS = 'material-array-without-groups';
/** Users of one geometry disagree on single vs. multi material. */
export const MESH_CLEANUP_MIXED_USERS = 'mixed-material-users';

export interface MeshCleanupEntry {
  path: string;
  trianglesRemoved: number;
  sameMaterial: number;
  crossMaterial: number;
  verticesRemoved: number;
  sharedWith?: number;
  /** Groups that kept their triangles because removal would have emptied them. */
  keptToAvoidEmptyGroup?: number[];
}

export interface MeshCleanupTotals {
  meshesChanged: number;
  trianglesRemoved: number;
  sameMaterial: number;
  crossMaterial: number;
  verticesRemoved: number;
}

export interface MeshCleanupApplyResult {
  cleaned: MeshCleanupEntry[];
  /** Meshes examined that had no duplicate triangle. */
  unchanged: number;
  skipped: Array<{ path: string; reason: string }>;
  totals: MeshCleanupTotals;
}

/** Yield to the event loop (a macrotask), so a long run keeps the UI responsive. */
const yieldToUi = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/**
 * Every mesh at or under the given nodes (deduped), with its registry path.
 * Runtime helpers (`_`-prefixed) and gizmos are skipped. `resolve` turns a path
 * into a node (registry lookup, plus the asset root for the whole-asset fallback).
 */
export function collectCleanupMeshes(
  resolve: (path: string) => Object3D | null, nodePaths: readonly string[],
): { meshes: Array<{ mesh: Mesh; path: string }>; missing: string[] } {
  const seen = new Set<Mesh>();
  const meshes: Array<{ mesh: Mesh; path: string }> = [];
  const missing: string[] = [];
  for (const p of nodePaths) {
    const node = resolve(p);
    if (!node) { missing.push(p); continue; }
    node.traverse((child: Object3D) => {
      if (child.name.startsWith('_') || child.userData?._rvGizmo === true) return;
      const mesh = child as Mesh;
      if (!mesh.isMesh || !mesh.geometry || seen.has(mesh)) return;
      seen.add(mesh);
      meshes.push({ mesh, path: NodeRegistry.computeNodePath(mesh) });
    });
  }
  return { meshes, missing };
}

/** Why the geometry of these users cannot take part in the GLB round trip, or null. Sets `useGroups`. */
function roundTripReason(users: readonly Mesh[], geometry: BufferGeometry): { reason: string } | { useGroups: boolean } {
  for (const m of users) {
    const r = unsupportedMeshShapeReason(m);
    if (r) return { reason: r };
  }
  const arrays = users.filter((m) => Array.isArray(m.material)).length;
  if (arrays !== 0 && arrays !== users.length) return { reason: MESH_CLEANUP_MIXED_USERS };
  if (arrays === 0) return { useGroups: false };
  const groups = geometry.groups;
  if (groups.length === 0) return { reason: MESH_CLEANUP_NO_GROUPS };
  if (groups.length === 1) return { reason: MESH_CLEANUP_SINGLE_GROUP };
  for (let i = 0; i < groups.length; i++) if (groups[i].materialIndex !== i) return { reason: MESH_CLEANUP_GROUP_ORDER };
  return { useGroups: true };
}

/**
 * Remove the duplicate triangles of `meshes` and apply the cleaned geometries
 * as geometry replacements on `doc`. Wrap the call in `doc.withTransaction`
 * for a single undo step.
 */
export async function applyMeshCleanup(
  doc: MeshCleanupTargetDocument,
  meshes: ReadonlyArray<{ mesh: Mesh; path: string }>,
): Promise<MeshCleanupApplyResult> {
  const skipped: MeshCleanupApplyResult['skipped'] = [];
  const cleaned: MeshCleanupEntry[] = [];
  const totals: MeshCleanupTotals = { meshesChanged: 0, trianglesRemoved: 0, sameMaterial: 0, crossMaterial: 0, verticesRemoved: 0 };
  let unchanged = 0;

  const byGeometry = new Map<BufferGeometry, { users: Mesh[]; paths: string[] }>();
  for (const { mesh, path } of meshes) {
    const geometry = mesh.geometry as BufferGeometry;
    const g = byGeometry.get(geometry);
    if (g) { g.users.push(mesh); g.paths.push(path); } else byGeometry.set(geometry, { users: [mesh], paths: [path] });
  }

  // All cleaned geometries (and the source keys) are computed BEFORE the first
  // replacement, like rv-uv-apply: nothing is read after a swap.
  type Job = { paths: string[]; geometry: BufferGeometry; useGroups: boolean; stats: MeshCleanupStats; basis: string; converter: CadConverter };
  const jobs: Job[] = [];
  for (const [geometry, { users, paths }] of byGeometry) {
    const rt = roundTripReason(users, geometry);
    if ('reason' in rt) { for (const p of paths) skipped.push({ path: p, reason: rt.reason }); continue; }
    let result;
    try {
      result = cleanupDuplicateTriangles(geometry, { useGroups: rt.useGroups });
    } catch (e) {
      for (const p of paths) skipped.push({ path: p, reason: e instanceof Error ? e.message : String(e) });
      continue;
    }
    if (!result.changed) {
      if (result.reason) for (const p of paths) skipped.push({ path: p, reason: result.reason });
      else unchanged += paths.length;
      continue;
    }
    const known = doc.executor.geometryKeyOf(geometry);
    const basis = (known?.quality ?? 'source').split('|cleanup:')[0];
    jobs.push({
      paths, geometry: result.geometry, useGroups: rt.useGroups, stats: result.stats,
      basis, converter: known?.converter ?? 'browser',
    });
    await yieldToUi();
  }

  for (const job of jobs) {
    const { paths, geometry, useGroups, stats, basis, converter } = job;
    const placeholders: Material[] = useGroups
      ? geometry.groups.map(() => new MeshBasicMaterial())
      : [new MeshBasicMaterial()];
    const tmp = new Mesh(geometry, useGroups ? placeholders : placeholders[0]);
    let bytes: ArrayBuffer;
    try {
      bytes = await objectToGlb(tmp);
    } catch (e) {
      for (const p of paths) skipped.push({ path: p, reason: e instanceof Error ? e.message : String(e) });
      geometry.dispose();
      continue;
    } finally {
      for (const m of placeholders) m.dispose();
    }
    const [first, ...others] = paths;
    try {
      await doc.replaceNodeGeometry(first, bytes, converter, {
        quality: `${basis}|cleanup:${MESH_CLEANUP_VERSION}`,
        ...(others.length ? { sharedNodePaths: others } : {}),
      });
    } catch (e) {
      for (const p of paths) skipped.push({ path: p, reason: e instanceof Error ? e.message : String(e) });
      geometry.dispose();
      continue;
    }
    // The document installs its own parse of the bytes; this one was only the export source.
    geometry.dispose();
    const removed = stats.trianglesBefore - stats.trianglesAfter;
    const verticesRemoved = stats.verticesBefore - stats.verticesAfter;
    for (const p of paths) {
      cleaned.push({
        path: p, trianglesRemoved: removed,
        sameMaterial: stats.removedSameMaterial, crossMaterial: stats.removedCrossMaterial,
        verticesRemoved,
        ...(paths.length > 1 ? { sharedWith: paths.length - 1 } : {}),
        ...(stats.keptToAvoidEmptyGroup.length ? { keptToAvoidEmptyGroup: stats.keptToAvoidEmptyGroup } : {}),
      });
    }
    totals.meshesChanged += paths.length;
    totals.trianglesRemoved += removed;
    totals.sameMaterial += stats.removedSameMaterial;
    totals.crossMaterial += stats.removedCrossMaterial;
    totals.verticesRemoved += verticesRemoved;
    await yieldToUi();
  }
  return { cleaned, unchanged, skipped, totals };
}
