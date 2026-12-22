// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-glb-closed-weld — closed-mesh weld on GLB BYTES (plan-783).
 *
 * Tessellated CAD reaches us as open meshes: the converter writes one vertex block per
 * B-Rep face or colour, so a part whose faces carry a second colour is one glTF mesh with
 * several primitives that share no vertices. This pass welds, per glTF mesh, the open-edge
 * positions of ALL its primitives (Rust/WASM kernel `rv_mesh_weld.wasm`, see
 * `native/rv-mesh-weld/`), so every open edge with a partner within 0.01 mm closes.
 *
 * What it keeps: primitive count, order, materials and attribute sets; node tree, names,
 * extras. Every primitive keeps its OWN vertex streams — only seam positions become
 * bit-identical, T-junction splits append vertices whose attributes are interpolated here,
 * and triangles that became degenerate are dropped. Plain GLB out, no extension.
 *
 * Pipeline: lossless weld → per eligible mesh: concat positions → kernel → rebuild each
 * primitive → lossless weld again (merges vertex records that became byte-identical).
 * Meshes that draw exactly the same accessors (converters write one glTF mesh per part
 * instance) are one geometry: welded once with the tolerance of the largest scale among
 * all their nodes, and the rewritten accessors serve every mesh of the group.
 *
 * A mesh is left exactly as the lossless pass produced it when any primitive is
 * non-triangle, non-indexed, carries extensions (Draco/meshopt/quantized), morph targets or
 * skin attributes, sparse or non-float positions, shares an accessor with anything outside
 * its identical-geometry group;
 * when no node references it, a referencing node is skinned or GPU-instanced; when it has
 * more than {@link MAX_MESH_TRIANGLES} triangles; or when the kernel returns an error.
 *
 * No three.js, no DOM: runs in the weld worker and in Node tests unchanged.
 */

import {
  COMPONENT_BYTES,
  TYPE_COMPONENTS,
  assembleRewrittenGlb,
  indexComponentType,
  isIndex,
  openGlbForRewrite,
  readIndices,
  resolveSpan,
  weldGlbVertices,
  type GltfAccessor,
  type NewView,
  type Span,
} from './rv-glb-weld';

// ─── Constants ──────────────────────────────────────────────────────────

/** Closed-weld algorithm version — must equal the kernel's `rvmw_algo_version()`. */
export const CLOSED_WELD_ALGO_VERSION = 1;
/** World-space weld tolerance in metres (0.01 mm). */
export const CLOSED_WELD_TOLERANCE_M = 1e-5;
/** Maximum relative surface-area change before a mesh is re-run / left unchanged. */
export const CLOSED_WELD_AREA_GUARD = 1e-3;
/** Meshes above this triangle count are left unchanged. */
export const MAX_MESH_TRIANGLES = 4_000_000;

const FLOAT = 5126;
const BYTE = 5120;
const UNSIGNED_BYTE = 5121;
const SHORT = 5122;
const UNSIGNED_SHORT = 5123;
const UNSIGNED_INT = 5125;
const ELEMENT_ARRAY_BUFFER = 34963;

// kernel stat slots (native/rv-mesh-weld/src/weld.rs STAT_*)
const ST_OPEN_BEFORE = 0;
const ST_OPEN_AFTER = 1;
const ST_SNAPPED = 2;
const ST_SPLITS = 5;
const ST_DEGENERATE = 6;
const ST_MAX_DISP = 7;

// ─── Types ──────────────────────────────────────────────────────────────

/** Kernel output for one mesh (copied out of WASM memory). */
export interface MeshWeldResult {
  /** xyz per vertex: input vertices (snapped) then split vertices. */
  positions: Float32Array;
  /** New indices of all primitives, global vertex numbering. */
  indices: Uint32Array;
  /** [ifirst, icount] per primitive into `indices`. */
  primRanges: Uint32Array;
  /** [srcA, srcB, t] per split vertex. */
  splits: Float64Array;
  stats: Float64Array;
}

/**
 * Welds one mesh: concatenated positions, global indices, `ranges` = [vfirst, vcount,
 * ifirst, icount] per primitive, `params` = [tolerance, areaGuard]. Returns the result or a
 * negative kernel error code. A thrown error is a kernel trap and aborts the whole pass.
 */
export type MeshWeldFn = (
  positions: Float32Array,
  indices: Uint32Array,
  ranges: Uint32Array,
  params: Float64Array,
) => MeshWeldResult | number;

export interface ClosedWeldStats {
  /** Meshes in the file. */
  meshes: number;
  /** Meshes whose geometry the closed weld changed. */
  meshesWelded: number;
  /** Meshes left unchanged by the leave-alone rules or a kernel error. */
  meshesSkipped: number;
  /** Open edges of the examined meshes before / after (by position). */
  openEdgesBefore: number;
  openEdgesAfter: number;
  /** Vertices in the file before / after (POSITION accessors). */
  verticesBefore: number;
  verticesAfter: number;
  bytesBefore: number;
  bytesAfter: number;
  /** Largest vertex displacement in world metres. */
  maxDisplacement: number;
  splits: number;
}

export interface ClosedWeldOutput {
  glb: ArrayBuffer;
  stats: ClosedWeldStats;
}

// ─── Node transforms → per-mesh scale ───────────────────────────────────

type Mat = number[]; // column-major 4x4

function localMatrix(n: { matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }): Mat {
  if (Array.isArray(n.matrix) && n.matrix.length === 16) return n.matrix.slice();
  const t = n.translation ?? [0, 0, 0];
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const s = n.scale ?? [1, 1, 1];
  const m = [
    1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0,
    2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0,
    2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0,
    t[0], t[1], t[2], 1,
  ];
  for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) m[c * 4 + k] *= s[c];
  return m;
}

function mul(a: Mat, b: Mat): Mat {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

/** Largest axis length of the 3x3 part (handles non-uniform and mirrored scale). */
function maxAxisScale(m: Mat): number {
  let s = 0;
  for (let c = 0; c < 3; c++) {
    const l = Math.sqrt(m[c * 4] * m[c * 4] + m[c * 4 + 1] * m[c * 4 + 1] + m[c * 4 + 2] * m[c * 4 + 2]);
    if (l > s) s = l;
  }
  return s;
}

interface GltfNode {
  mesh?: number;
  children?: number[];
  skin?: number;
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  extensions?: Record<string, unknown>;
}

/**
 * Per mesh: the largest world max-axis scale over all nodes referencing it, or -1 when the
 * mesh must be skipped (no referencing node, skinned / instanced use, degenerate scale).
 */
function meshScales(nodes: GltfNode[], meshCount: number): number[] {
  const out = new Array<number>(meshCount).fill(0);
  const blocked = new Array<boolean>(meshCount).fill(false);
  const hasParent = new Array<boolean>(nodes.length).fill(false);
  for (const n of nodes) for (const c of n?.children ?? []) if (isIndex(c) && c < nodes.length) hasParent[c] = true;
  const world = new Array<Mat | null>(nodes.length).fill(null);
  const visit = (i: number, parent: Mat, depth: number): void => {
    if (world[i] || depth > 512) return; // cycles / DAG re-entry: first path wins
    const n = nodes[i] ?? {};
    const m = mul(parent, localMatrix(n));
    world[i] = m;
    if (isIndex(n.mesh) && n.mesh < meshCount) {
      const s = maxAxisScale(m);
      if (n.skin !== undefined || n.extensions?.EXT_mesh_gpu_instancing !== undefined || !(s > 0) || !Number.isFinite(s)) {
        blocked[n.mesh] = true;
      } else if (s > out[n.mesh]) out[n.mesh] = s;
    }
    for (const c of n.children ?? []) if (isIndex(c) && c < nodes.length) visit(c, m, depth + 1);
  };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let i = 0; i < nodes.length; i++) if (!hasParent[i]) visit(i, identity, 0);
  return out.map((s, i) => (blocked[i] || !(s > 0) ? -1 : s));
}

// ─── Attribute helpers ──────────────────────────────────────────────────

function readComponent(dv: DataView, at: number, type: number): number {
  switch (type) {
    case FLOAT: return dv.getFloat32(at, true);
    case BYTE: return dv.getInt8(at);
    case UNSIGNED_BYTE: return dv.getUint8(at);
    case SHORT: return dv.getInt16(at, true);
    case UNSIGNED_SHORT: return dv.getUint16(at, true);
    default: return dv.getUint32(at, true);
  }
}

function writeComponent(dv: DataView, at: number, type: number, v: number): void {
  switch (type) {
    case FLOAT: dv.setFloat32(at, v, true); break;
    case BYTE: dv.setInt8(at, v); break;
    case UNSIGNED_BYTE: dv.setUint8(at, v); break;
    case SHORT: dv.setInt16(at, v, true); break;
    case UNSIGNED_SHORT: dv.setUint16(at, v, true); break;
    default: dv.setUint32(at, v, true);
  }
}

/** Normalized-int → float per glTF. */
function decodeNormalized(v: number, type: number): number {
  switch (type) {
    case BYTE: return Math.max(v / 127, -1);
    case UNSIGNED_BYTE: return v / 255;
    case SHORT: return Math.max(v / 32767, -1);
    case UNSIGNED_SHORT: return v / 65535;
    default: return v / 4294967295;
  }
}

/** Round half to even. */
function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function encodeNormalized(v: number, type: number): number {
  switch (type) {
    case BYTE: return Math.min(127, Math.max(-127, roundHalfEven(v * 127)));
    case UNSIGNED_BYTE: return Math.min(255, Math.max(0, roundHalfEven(v * 255)));
    case SHORT: return Math.min(32767, Math.max(-32767, roundHalfEven(v * 32767)));
    case UNSIGNED_SHORT: return Math.min(65535, Math.max(0, roundHalfEven(v * 65535)));
    default: return Math.min(4294967295, Math.max(0, roundHalfEven(v * 4294967295)));
  }
}

// ─── The pass ───────────────────────────────────────────────────────────

interface PrimPlan {
  prim: { attributes: Record<string, number>; indices: number };
  names: string[];
  spans: Span[];
  count: number;
  indexList: Uint8Array | Uint16Array | Uint32Array;
  vfirst: number;
}

function emptyStats(bytes: number): ClosedWeldStats {
  return {
    meshes: 0, meshesWelded: 0, meshesSkipped: 0, openEdgesBefore: 0, openEdgesAfter: 0,
    verticesBefore: 0, verticesAfter: 0, bytesBefore: bytes, bytesAfter: bytes, maxDisplacement: 0, splits: 0,
  };
}

function countPositionVertices(glb: ArrayBuffer): number {
  const rw = openGlbForRewrite(glb);
  if (!rw) return 0;
  const seen = new Set<number>();
  let n = 0;
  for (const m of rw.meshes) {
    for (const p of m?.primitives ?? []) {
      const a = p.attributes?.POSITION;
      if (isIndex(a) && !seen.has(a)) {
        seen.add(a);
        n += rw.accessors[a]?.count ?? 0;
      }
    }
  }
  return n;
}

/**
 * Closed-weld a GLB synchronously with the given mesh kernel. Never throws for bad input
 * (the file comes back losslessly welded); rethrows a kernel trap so the caller can latch.
 * `onProgress` is called once per examined mesh (heartbeat).
 */
export function closeWeldGlbSync(glb: ArrayBuffer, weldMesh: MeshWeldFn, onProgress?: () => void): ClosedWeldOutput {
  const stats = emptyStats(glb.byteLength);
  const lossless = weldGlbVertices(glb).glb;
  onProgress?.();
  stats.verticesBefore = countPositionVertices(glb);
  stats.verticesAfter = stats.verticesBefore;
  const rw = openGlbForRewrite(lossless);
  if (!rw) {
    stats.bytesAfter = lossless.byteLength;
    return { glb: lossless, stats };
  }
  const { json, bytes, accessors, views, meshes, binStart, binLength } = rw;
  stats.meshes = meshes.length;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // ── accessor reference counts (anything used twice is not ours to rewrite) ──
  const refs = new Map<number, number>();
  const ref = (a: unknown): void => { if (isIndex(a)) refs.set(a, (refs.get(a) ?? 0) + 1); };
  for (const m of meshes) {
    for (const p of m?.primitives ?? []) {
      for (const a of Object.values(p.attributes ?? {})) ref(a);
      ref(p.indices);
      for (const t of p.targets ?? []) for (const a of Object.values(t ?? {})) ref(a);
    }
  }
  for (const an of (json.animations as { samplers?: { input?: number; output?: number }[] }[] | undefined) ?? []) {
    for (const s of an?.samplers ?? []) { ref(s?.input); ref(s?.output); }
  }
  for (const sk of (json.skins as { inverseBindMatrices?: number }[] | undefined) ?? []) ref(sk?.inverseBindMatrices);
  const nodes = (json.nodes as GltfNode[] | undefined) ?? [];
  for (const n of nodes) {
    const inst = (n?.extensions?.EXT_mesh_gpu_instancing as { attributes?: Record<string, number> } | undefined)?.attributes;
    for (const a of Object.values(inst ?? {})) ref(a);
  }
  const scales = meshScales(nodes, meshes.length);

  const newViews: NewView[] = [];
  const addView = (view: NewView): number => {
    newViews.push(view);
    return rw.oldViewCount + newViews.length - 1;
  };

  // Meshes that draw the SAME accessors (a converter writes one glTF mesh per instance of a
  // part) are one geometry: welded once, the rewritten accessors serve every mesh of the group.
  const groups = new Map<string, number[]>();
  meshes.forEach((m, mi) => {
    const sig = JSON.stringify((m?.primitives ?? []).map((p) => [p.attributes, p.indices, p.mode, p.targets !== undefined, p.extensions !== undefined]));
    const g = groups.get(sig);
    if (g) g.push(mi);
    else groups.set(sig, [mi]);
  });

  for (const group of groups.values()) {
    onProgress?.();
    const mi = group[0];
    const scale = group.some((m) => scales[m] <= 0) ? -1 : Math.max(...group.map((m) => scales[m]));
    const plans = planMesh(meshes[mi]?.primitives, accessors, views, refs, group.length, binStart, binLength, bytes);
    if (!plans || scale <= 0) {
      stats.meshesSkipped += group.length;
      continue;
    }
    let nv = 0;
    let ni = 0;
    for (const p of plans) {
      p.vfirst = nv;
      nv += p.count;
      ni += p.indexList.length;
    }
    if (ni / 3 > MAX_MESH_TRIANGLES) {
      stats.meshesSkipped += group.length;
      continue;
    }
    const positions = new Float32Array(nv * 3);
    const indices = new Uint32Array(ni);
    const ranges = new Uint32Array(plans.length * 4);
    let io = 0;
    plans.forEach((p, k) => {
      const span = p.spans[p.names.indexOf('POSITION')];
      for (let v = 0; v < p.count; v++) {
        const at = span.offset + v * span.stride;
        const o = (p.vfirst + v) * 3;
        positions[o] = dv.getFloat32(at, true);
        positions[o + 1] = dv.getFloat32(at + 4, true);
        positions[o + 2] = dv.getFloat32(at + 8, true);
      }
      ranges[k * 4] = p.vfirst;
      ranges[k * 4 + 1] = p.count;
      ranges[k * 4 + 2] = io;
      ranges[k * 4 + 3] = p.indexList.length;
      for (let i = 0; i < p.indexList.length; i++) indices[io++] = p.indexList[i] + p.vfirst;
    });
    const params = new Float64Array([CLOSED_WELD_TOLERANCE_M / scale, CLOSED_WELD_AREA_GUARD]);
    const res = weldMesh(positions, indices, ranges, params);
    if (typeof res === 'number') {
      stats.meshesSkipped += group.length;
      continue;
    }
    stats.openEdgesBefore += res.stats[ST_OPEN_BEFORE] * group.length;
    stats.openEdgesAfter += res.stats[ST_OPEN_AFTER] * group.length;
    const changed = res.stats[ST_SNAPPED] > 0 || res.stats[ST_SPLITS] > 0 || res.stats[ST_DEGENERATE] > 0;
    if (!changed) continue;
    stats.meshesWelded += group.length;
    stats.splits += res.stats[ST_SPLITS];
    stats.maxDisplacement = Math.max(stats.maxDisplacement, res.stats[ST_MAX_DISP] * scale);
    rebuildMesh(plans, nv, res, accessors, views, bytes, dv, addView);
  }

  if (newViews.length === 0) {
    stats.bytesAfter = lossless.byteLength;
    stats.verticesAfter = countPositionVertices(lossless);
    return { glb: lossless, stats };
  }
  const rewritten = assembleRewrittenGlb(rw, newViews);
  if (!rewritten) {
    stats.meshesWelded = 0;
    stats.bytesAfter = lossless.byteLength;
    return { glb: lossless, stats };
  }
  onProgress?.();
  const out = weldGlbVertices(rewritten).glb;
  stats.bytesAfter = out.byteLength;
  stats.verticesAfter = countPositionVertices(out);
  return { glb: out, stats };
}

/**
 * Eligibility + spans of every primitive of one mesh, or null to leave the mesh alone.
 * `users` = meshes of the identical-geometry group: every accessor must be referenced
 * exactly that often (once per mesh of the group, by nothing else).
 */
function planMesh(
  prims: unknown,
  accessors: GltfAccessor[],
  views: Parameters<typeof resolveSpan>[1],
  refs: Map<number, number>,
  users: number,
  binStart: number,
  binLength: number,
  bytes: Uint8Array,
): PrimPlan[] | null {
  if (!Array.isArray(prims) || prims.length === 0) return null;
  const plans: PrimPlan[] = [];
  for (const p of prims as { attributes?: Record<string, number>; indices?: number; mode?: number; targets?: unknown; extensions?: unknown }[]) {
    if (!p || (p.mode !== undefined && p.mode !== 4) || p.extensions !== undefined || p.targets !== undefined) return null;
    const attrs = p.attributes ?? {};
    const names = Object.keys(attrs).sort();
    if (!names.includes('POSITION') || !isIndex(p.indices)) return null;
    if (names.some((n) => n.startsWith('JOINTS_') || n.startsWith('WEIGHTS_'))) return null;
    const pos = accessors[attrs.POSITION];
    if (!pos || pos.componentType !== FLOAT || pos.type !== 'VEC3' || pos.normalized) return null;
    const count = pos.count;
    const spans: Span[] = [];
    for (const n of names) {
      const a = attrs[n];
      const acc = accessors[a];
      if (!isIndex(a) || refs.get(a) !== users || !acc || acc.count !== count) return null;
      const span = resolveSpan(acc, views, binStart, binLength);
      if (!span) return null;
      spans.push(span);
    }
    const ia = accessors[p.indices];
    if (refs.get(p.indices) !== users || !ia || ia.type !== 'SCALAR') return null;
    if (ia.componentType !== UNSIGNED_BYTE && ia.componentType !== UNSIGNED_SHORT && ia.componentType !== UNSIGNED_INT) return null;
    const ispan = resolveSpan(ia, views, binStart, binLength);
    if (!ispan || ispan.stride !== ispan.size || ia.count % 3 !== 0 || ia.count === 0) return null;
    const list = readIndices(bytes, ispan, ia.componentType, ia.count);
    for (let i = 0; i < list.length; i++) if (list[i] >= count) return null;
    plans.push({ prim: p as PrimPlan['prim'], names, spans, count, indexList: list, vfirst: 0 });
  }
  return plans;
}

/** Writes new vertex streams + index lists for every primitive of a welded mesh. */
function rebuildMesh(
  plans: PrimPlan[],
  nv: number,
  res: MeshWeldResult,
  accessors: GltfAccessor[],
  views: { target?: number }[],
  bytes: Uint8Array,
  dv: DataView,
  addView: (v: NewView) => number,
): void {
  const nsplit = res.splits.length / 3;
  // owner primitive of every vertex (input by range, split by its srcA)
  const primOfVertex = new Int32Array(nv + nsplit);
  plans.forEach((p, k) => primOfVertex.fill(k, p.vfirst, p.vfirst + p.count));
  for (let s = 0; s < nsplit; s++) primOfVertex[nv + s] = primOfVertex[res.splits[s * 3]];

  plans.forEach((p, k) => {
    const own: number[] = [];
    for (let s = 0; s < nsplit; s++) if (primOfVertex[nv + s] === k) own.push(s);
    const newCount = p.count + own.length;
    const localOfSplit = new Map<number, number>();
    own.forEach((s, j) => localOfSplit.set(nv + s, p.count + j));
    const local = (g: number): number => (g < nv ? g - p.vfirst : (localOfSplit.get(g) as number));

    p.names.forEach((name, ai) => {
      const accIndex = p.prim.attributes[name];
      const acc = accessors[accIndex];
      const span = p.spans[ai];
      const comps = TYPE_COMPONENTS[acc.type];
      const cb = COMPONENT_BYTES[acc.componentType];
      const size = span.size;
      const data = new Uint8Array(newCount * size);
      const odv = new DataView(data.buffer);
      for (let v = 0; v < p.count; v++) {
        const src = span.offset + v * span.stride;
        data.set(bytes.subarray(src, src + size), v * size);
      }
      if (name === 'POSITION') {
        for (let v = 0; v < p.count; v++) {
          const o = (p.vfirst + v) * 3;
          for (let c = 0; c < 3; c++) odv.setFloat32(v * size + c * 4, res.positions[o + c], true);
        }
        own.forEach((s, j) => {
          const o = (nv + s) * 3;
          for (let c = 0; c < 3; c++) odv.setFloat32((p.count + j) * size + c * 4, res.positions[o + c], true);
        });
      } else {
        const tmp = new Float64Array(comps);
        own.forEach((s, j) => {
          const a = local(res.splits[s * 3]);
          const b = local(res.splits[s * 3 + 1]);
          const t = res.splits[s * 3 + 2];
          const dst = (p.count + j) * size;
          const float = acc.componentType === FLOAT;
          if (!float && !acc.normalized) {
            data.copyWithin(dst, (t < 0.5 ? a : b) * size, (t < 0.5 ? a : b) * size + size);
            return;
          }
          for (let c = 0; c < comps; c++) {
            let va = readComponent(odv, a * size + c * cb, acc.componentType);
            let vb = readComponent(odv, b * size + c * cb, acc.componentType);
            if (!float) { va = decodeNormalized(va, acc.componentType); vb = decodeNormalized(vb, acc.componentType); }
            tmp[c] = va + (vb - va) * t;
          }
          if (name === 'NORMAL' || name === 'TANGENT') {
            const l = Math.sqrt(tmp[0] * tmp[0] + tmp[1] * tmp[1] + tmp[2] * tmp[2]);
            if (l > 0) for (let c = 0; c < 3; c++) tmp[c] /= l;
            if (name === 'TANGENT' && comps === 4) tmp[3] = readComponent(odv, (t < 0.5 ? a : b) * size + 3 * cb, acc.componentType);
          }
          for (let c = 0; c < comps; c++) {
            writeComponent(odv, dst + c * cb, acc.componentType, float ? tmp[c] : encodeNormalized(tmp[c], acc.componentType));
          }
        });
      }
      const oldView = views[acc.bufferView as number];
      acc.bufferView = addView({
        byteLength: data.byteLength,
        ...(typeof oldView?.target === 'number' ? { target: oldView.target } : {}),
        write: (out, at) => out.set(data, at),
      });
      delete acc.byteOffset;
      acc.count = newCount;
      if (name === 'POSITION' || (acc.componentType === FLOAT && acc.min !== undefined && acc.max !== undefined)) {
        const min = new Array<number>(comps).fill(Infinity);
        const max = new Array<number>(comps).fill(-Infinity);
        for (let v = 0; v < newCount; v++) {
          for (let c = 0; c < comps; c++) {
            const x = odv.getFloat32(v * size + c * 4, true);
            if (x < min[c]) min[c] = x;
            if (x > max[c]) max[c] = x;
          }
        }
        acc.min = min;
        acc.max = max;
      } else if (acc.min !== undefined || acc.max !== undefined) {
        delete acc.min;
        delete acc.max;
      }
    });

    // indices
    const first = res.primRanges[k * 2];
    const icount = res.primRanges[k * 2 + 1];
    const ia = accessors[p.prim.indices];
    const ct = indexComponentType(newCount);
    const width = COMPONENT_BYTES[ct];
    const idata = new Uint8Array(icount * width);
    const target = ct === UNSIGNED_SHORT ? new Uint16Array(idata.buffer) : new Uint32Array(idata.buffer);
    for (let i = 0; i < icount; i++) target[i] = local(res.indices[first + i]);
    ia.bufferView = addView({ byteLength: idata.byteLength, target: ELEMENT_ARRAY_BUFFER, write: (out, at) => out.set(idata, at) });
    ia.componentType = ct;
    ia.count = icount;
    delete ia.byteOffset;
    delete ia.min;
    delete ia.max;
  });
}
