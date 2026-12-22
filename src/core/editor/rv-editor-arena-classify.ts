// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Editor arena classification + planning (plan-766 Phase 2, §2.4.1 steps 1–2).
 *
 * PURE functions — no scene mutation, no GPU — so the bucket rule and the
 * capacity arithmetic are node-testable on their own
 * (`tests/editor-arena-classify.node.test.ts`).
 *
 * Classification of one mesh:
 *   1. not drawable as an arena instance → `standalone`: SkinnedMesh, morph
 *      targets, InstancedMesh / BatchedMesh, a non-default `drawRange`,
 *      a material ARRAY without geometry `groups`, a missing material, a
 *      `ShaderMaterial` (no batching chunks) or a material with its own
 *      `onBeforeCompile` patch;
 *   2. the node or an ancestor has bake role `keep` (`bakeRoleOf`) → `standalone`;
 *   3. `transparent`, `opacity < 1`, `alphaTest > 0` → `standalone`;
 *   4. `isUberEligible(material)` → `uber` (one arena, colour/rm per instance);
 *   5. otherwise → `material` (one arena per material × attribute layout).
 *
 * A multi-material mesh (material array with `groups`, one per glTF mesh since
 * plan-783) is treated exactly like separate single-material meshes: one
 * {@link ArenaPart} per group, each classified by rules 3–5 on its own material
 * and staged as a compact sub-geometry ({@link groupSubGeometry}). A group whose
 * material cannot be batched (transparent, custom shader) becomes a standalone
 * PART, drawn by its own proxy mesh; only when no group can be batched does the
 * whole mesh stay standalone (the same picture, without proxies).
 *
 * There is no minimum bucket size: every batchable part is batched, a material
 * used once gets its own arena. Planning groups the parts into buckets,
 * deduplicates geometry by `(geometry.uuid, group, mirrored)` and sizes each
 * arena with the reserve (instances n·1.25 + 64, vertices V·1.25, indices I·1.25).
 *
 * Effectively hidden meshes are NOT excluded here — they become instances
 * that the manager marks invisible (`setVisibleAt(false)`); their `.visible`
 * is never touched.
 */

import type { BufferGeometry, Material, Mesh, Object3D } from 'three';
import type { BakeRole } from '../engine/rv-bake-chunk';
import { isUberEligible } from '../engine/rv-uber-material';
import {
  EDITOR_UBER_LAYOUT,
  arenaLayoutSignature,
  editorTexturedLayoutOf,
  sliceGeometry,
  type ArenaAttrSpec,
} from '../engine/rv-mesh-merge-batch';

/** Arena kind of one mesh. */
export type ArenaClass = 'uber' | 'material' | 'standalone';

/** Default capacity reserve (fraction on top of the planned counts). */
export const ARENA_RESERVE = 0.25;
/** Extra instance slots on top of the reserve (imports of a few parts never grow). */
export const ARENA_INSTANCE_SLACK = 64;

/** Signature of the uber arena layout (`position:3|normal:3`). */
export const UBER_ARENA_SIGNATURE = arenaLayoutSignature(EDITOR_UBER_LAYOUT);

/** Why a mesh ended up standalone (diagnostics + tests). */
export type StandaloneReason =
  | 'keep' | 'transparent' | 'multi-material' | 'no-material' | 'custom-shader'
  | 'skinned' | 'morph' | 'instanced' | 'draw-range';

/** Role lookup injected by the caller (`bakeRoleOf` in production). */
export type RoleOf = (node: Object3D) => BakeRole | undefined;

/**
 * Reason a mesh can never be an arena instance, or `null` when it can.
 * Checks geometry/object shape and the material (steps 1–3 above), but not
 * the bake role — see {@link classifyMesh}.
 */
export function standaloneReasonOf(mesh: Mesh): StandaloneReason | null {
  const m = mesh as Mesh & {
    isSkinnedMesh?: boolean; isInstancedMesh?: boolean; isBatchedMesh?: boolean;
  };
  if (m.isSkinnedMesh) return 'skinned';
  if (m.isInstancedMesh || m.isBatchedMesh) return 'instanced';
  if (mesh.morphTargetInfluences && mesh.morphTargetInfluences.length > 0) return 'morph';
  const geom = mesh.geometry as BufferGeometry | undefined;
  if (geom) {
    if (geom.morphAttributes && Object.keys(geom.morphAttributes).length > 0) return 'morph';
    // Geometry `groups` matter only with a material ARRAY (three ignores them for a
    // single material, and so does the arena).
    const dr = geom.drawRange;
    if (dr && (dr.start !== 0 || dr.count !== Infinity)) return 'draw-range';
  }
  const mat = mesh.material as Material | Material[] | null | undefined;
  if (Array.isArray(mat)) {
    // One part per group (see {@link partsOf}); without groups three draws nothing.
    // Standalone as a whole only when NO group can be batched (a group pointing
    // past the array is skipped, like three skips it).
    if (!geom || geom.groups.length === 0) return 'multi-material';
    let first: StandaloneReason | null = null;
    for (const g of geom.groups) {
      const gm = g.materialIndex === undefined ? undefined : mat[g.materialIndex];
      if (!gm || g.count <= 0) continue;
      const r = materialReasonOf(gm);
      if (!r) return null;
      first ??= r;
    }
    return first ?? 'multi-material';
  }
  return materialReasonOf(mat);
}

/** Why one material keeps its mesh (or part) out of the arenas, or `null`. */
export function materialReasonOf(mat: Material | null | undefined): StandaloneReason | null {
  if (!mat) return 'no-material';
  const sm = mat as Material & { isShaderMaterial?: boolean; isRawShaderMaterial?: boolean };
  if (sm.isShaderMaterial || sm.isRawShaderMaterial) return 'custom-shader';
  // An own onBeforeCompile = a patched shader the arena cannot reproduce for
  // other instances (the prototype's no-op does not count).
  if (Object.prototype.hasOwnProperty.call(mat, 'onBeforeCompile')) return 'custom-shader';
  if (mat.transparent || mat.opacity < 1 || mat.alphaTest > 0) return 'transparent';
  return null;
}

/**
 * One arena instance of a mesh: the whole mesh (`group = -1`, single material)
 * or one `geometry.groups` entry of a multi-material mesh with its own material.
 * The SOURCE mesh stays the one authored, picked and exported object; parts are
 * only the picture (contract bake-picking rule 19).
 */
export interface ArenaPart {
  readonly mesh: Mesh;
  /** Index into `geometry.groups`, or -1 for the whole single-material mesh. */
  readonly group: number;
  readonly material: Material;
  /** `standalone`: a group whose material cannot be batched — drawn by its own proxy mesh. */
  readonly kind: 'uber' | 'material' | 'standalone';
  /** Why a `standalone` part is not batched. */
  readonly reason?: StandaloneReason;
  /** Arena layout (empty for a standalone part). */
  readonly layout: ArenaAttrSpec[];
  readonly signature: string;
  /** Bucket key ({@link bucketKeyOf}); '' for a standalone part. */
  readonly key: string;
}

/** The part's material as the mesh holds it NOW (-1 → the single material). */
export function partMaterialOf(mesh: Mesh, group: number): Material | undefined {
  const mat = mesh.material as Material | Material[];
  if (group < 0) return Array.isArray(mat) ? undefined : mat;
  if (!Array.isArray(mat)) return undefined;
  const g = mesh.geometry.groups[group];
  return g && g.materialIndex !== undefined ? mat[g.materialIndex] : undefined;
}

/**
 * Parts of a mesh that {@link standaloneReasonOf} accepted: one for a single
 * material, one per non-empty group with a material for a material array — each
 * group exactly as if it were its own single-material mesh.
 */
export function partsOf(mesh: Mesh): ArenaPart[] {
  const make = (group: number, material: Material): ArenaPart => {
    const reason = group < 0 ? null : materialReasonOf(material);
    if (reason) return { mesh, group, material, kind: 'standalone', reason, layout: [], signature: '', key: '' };
    const kind = isUberEligible(material) ? 'uber' : 'material';
    const layout = kind === 'uber'
      ? EDITOR_UBER_LAYOUT.slice()
      : editorTexturedLayoutOf(mesh.geometry, material as Material & { vertexColors?: boolean; normalMap?: unknown });
    const signature = arenaLayoutSignature(layout);
    return { mesh, group, material, kind, layout, signature, key: bucketKeyOf(kind, kind === 'uber' ? null : material, signature) };
  };
  const mat = mesh.material as Material | Material[];
  if (!Array.isArray(mat)) return [make(-1, mat)];
  const out: ArenaPart[] = [];
  const groups = mesh.geometry.groups;
  for (let i = 0; i < groups.length; i++) {
    const gm = groups[i].materialIndex === undefined ? undefined : mat[groups[i].materialIndex!];
    if (groups[i].count <= 0 || !gm) continue;
    out.push(make(i, gm));
  }
  return out;
}

/** Geometry dedup key of one part — mirrored copies are separate geometries. */
export function partGeometryKeyOf(geometry: BufferGeometry, group: number, mirrored: boolean): string {
  return group < 0 ? geometryKeyOf(geometry, mirrored) : `${geometry.uuid}#${group}|${mirrored ? 1 : 0}`;
}

/** Planned (upper-bound) vertex / index counts of one part. */
export function partSizeOf(geometry: BufferGeometry, group: number): { vertices: number; indices: number } {
  if (group < 0) return stagedSizeOf(geometry);
  const g = geometry.groups[group];
  const pos = geometry.getAttribute('position');
  const total = geometry.index ? geometry.index.count : (pos ? pos.count : 0);
  const indices = Math.max(0, Math.min(g.count, total - g.start));
  return { vertices: Math.min(indices, pos ? pos.count : 0), indices };
}

/**
 * The triangles of one group as their own compact geometry: only the vertices
 * the group references, every attribute copied, a fresh 32-bit index. CPU only —
 * it is staged into an arena and dropped. Compacting matters: the groups of a
 * merged multi-material mesh share ONE vertex buffer, and staging that whole
 * buffer once per group would multiply the arena's vertex memory.
 */
export function groupSubGeometry(geometry: BufferGeometry, group: number): BufferGeometry {
  const g = geometry.groups[group];
  const total = geometry.index ? geometry.index.count : geometry.getAttribute('position').count;
  const begin = Math.max(0, g.start);
  const n = Math.max(0, Math.min(total, g.start + g.count) - begin);
  return sliceGeometry(geometry, begin, n, n);
}

/** True when `node` or any ancestor has bake role `keep`. */
export function hasKeepRole(node: Object3D, roleOf: RoleOf): boolean {
  let cur: Object3D | null = node;
  while (cur) {
    if (roleOf(cur) === 'keep') return true;
    cur = cur.parent;
  }
  return false;
}

/** Classify one mesh (plan-766 §2.3 signature). */
export function classifyMesh(mesh: Mesh, roleOf: RoleOf): ArenaClass {
  return classifyMeshDetailed(mesh, roleOf).kind;
}

/** {@link classifyMesh} plus the standalone reason. */
export function classifyMeshDetailed(
  mesh: Mesh, roleOf: RoleOf,
): { kind: ArenaClass; reason?: StandaloneReason } {
  const reason = standaloneReasonOf(mesh);
  if (reason) return { kind: 'standalone', reason };
  if (hasKeepRole(mesh, roleOf)) return { kind: 'standalone', reason: 'keep' };
  // Multi-material: the kind of the first batchable part (each part is bucketed on its own).
  if (Array.isArray(mesh.material)) {
    const p = partsOf(mesh).find((q) => q.kind !== 'standalone');
    return p ? { kind: p.kind as 'uber' | 'material' } : { kind: 'standalone', reason: 'multi-material' };
  }
  return { kind: isUberEligible(mesh.material as Material) ? 'uber' : 'material' };
}

/** True when the mesh's world matrix mirrors (negative determinant). */
export function isMirrored(mesh: Mesh): boolean {
  return mesh.matrixWorld.determinant() < 0;
}

/** Geometry dedup key of one instance — mirrored copies are separate geometries. */
export function geometryKeyOf(geometry: BufferGeometry, mirrored: boolean): string {
  return `${geometry.uuid}|${mirrored ? 1 : 0}`;
}

/** Layout of the arena a mesh of `kind` belongs to. */
export function arenaLayoutFor(kind: 'uber' | 'material', mesh: Mesh): ArenaAttrSpec[] {
  if (kind === 'uber') return EDITOR_UBER_LAYOUT.slice();
  return editorTexturedLayoutOf(mesh.geometry, mesh.material as Material & { vertexColors?: boolean; normalMap?: unknown });
}

/** Bucket key: `uber|<sig>` or `mat:<material uuid>|<sig>`. */
export function bucketKeyOf(kind: 'uber' | 'material', material: Material | null, signature: string): string {
  return kind === 'uber' ? `uber|${signature}` : `mat:${material!.uuid}|${signature}`;
}

/** Staged vertex / index counts of one geometry in an arena (always indexed). */
export function stagedSizeOf(geometry: BufferGeometry): { vertices: number; indices: number } {
  const pos = geometry.getAttribute('position');
  const vertices = pos ? pos.count : 0;
  const indices = geometry.index ? geometry.index.count : vertices;
  return { vertices, indices };
}

/** Capacity of an arena for the given counts, with the reserve applied. */
export function arenaCapacity(
  instances: number, vertices: number, indices: number, reserve = ARENA_RESERVE,
): { instances: number; vertices: number; indices: number } {
  return {
    instances: Math.ceil(instances * (1 + reserve)) + ARENA_INSTANCE_SLACK,
    vertices: Math.max(1, Math.ceil(vertices * (1 + reserve))),
    indices: Math.max(1, Math.ceil(indices * (1 + reserve))),
  };
}

/** One planned arena. */
export interface PlannedArena {
  key: string;
  kind: 'uber' | 'material';
  /** Shared source material of a `material` bucket; null for uber. */
  material: Material | null;
  layout: ArenaAttrSpec[];
  signature: string;
  /** Distinct meshes with at least one part in this arena (input order). */
  meshes: Mesh[];
  /** Instances of this arena: one per single-material mesh, one per batchable group of a multi-material mesh. */
  parts: ArenaPart[];
  /** Distinct `(geometry, mirrored)` keys in this arena. */
  geometryKeys: number;
  /** Planned (pre-reserve) vertex / index totals over the distinct geometries. */
  vertices: number;
  indices: number;
  capacity: { instances: number; vertices: number; indices: number };
}

/** Result of {@link planArenas}. */
export interface ArenaPlan {
  arenas: PlannedArena[];
  standalone: Mesh[];
  /** Reason per standalone mesh. */
  standaloneReasons: Map<Mesh, StandaloneReason>;
  /** Arena meshes in input order with ALL their parts (arena parts: arena = `part.key`; standalone parts: proxies). */
  meshParts: Map<Mesh, ArenaPart[]>;
}

export interface PlanArenasOptions {
  reserve?: number;
  /** Bake-role lookup (production: `bakeRoleOf`). Default: no roles. */
  roleOf?: RoleOf;
}

/**
 * Plan the arenas for a set of meshes. Expects up-to-date `matrixWorld`
 * (mirroring is read from it). Deterministic: buckets keep first-seen order,
 * meshes keep input order.
 */
export function planArenas(meshes: readonly Mesh[], opts: PlanArenasOptions = {}): ArenaPlan {
  const reserve = opts.reserve ?? ARENA_RESERVE;
  const roleOf = opts.roleOf ?? (() => undefined);
  const standalone: Mesh[] = [];
  const reasons = new Map<Mesh, StandaloneReason>();
  const candidates = new Map<Mesh, ArenaPart[]>();

  for (const mesh of meshes) {
    const cls = classifyMeshDetailed(mesh, roleOf);
    if (cls.kind === 'standalone') {
      standalone.push(mesh);
      reasons.set(mesh, cls.reason!);
      continue;
    }
    candidates.set(mesh, partsOf(mesh));
  }

  const buckets = new Map<string, PlannedArena & { seen: Set<string> }>();
  const meshParts = new Map<Mesh, ArenaPart[]>();
  for (const [mesh, parts] of candidates) {
    meshParts.set(mesh, parts);
    const mirrored = isMirrored(mesh);
    for (const p of parts) {
      if (p.kind === 'standalone') continue;
      let b = buckets.get(p.key);
      if (!b) {
        b = {
          key: p.key, kind: p.kind as 'uber' | 'material', material: p.kind === 'uber' ? null : p.material,
          layout: p.layout, signature: p.signature, meshes: [], parts: [], geometryKeys: 0,
          vertices: 0, indices: 0, capacity: { instances: 0, vertices: 0, indices: 0 },
          seen: new Set<string>(),
        };
        buckets.set(p.key, b);
      }
      if (b.meshes[b.meshes.length - 1] !== mesh) b.meshes.push(mesh);
      b.parts.push(p);
      const gk = partGeometryKeyOf(mesh.geometry, p.group, mirrored);
      if (!b.seen.has(gk)) {
        b.seen.add(gk);
        const sz = partSizeOf(mesh.geometry, p.group);
        b.vertices += sz.vertices;
        b.indices += sz.indices;
      }
    }
  }

  const arenas: PlannedArena[] = [];
  for (const b of buckets.values()) {
    const { seen, ...arena } = b;
    arena.geometryKeys = seen.size;
    arena.capacity = arenaCapacity(arena.parts.length, arena.vertices, arena.indices, reserve);
    arenas.push(arena);
  }
  return { arenas, standalone, standaloneReasons: reasons, meshParts };
}
