// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-783: the closed-mesh weld on GLB bytes (rv-glb-closed-weld + WASM kernel), its client
 * (inline path, kill-switch fallback) and the import-weld decision (`weldCadImport`).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeWeldGlbSync } from '../src/core/import/rv-glb-closed-weld';
import { weldGlbVertices } from '../src/core/import/rv-glb-weld';
import { weldCadImport } from '../src/core/import/rv-import-weld';
import { __resetMeshWeldClient, __setMeshWeldClientHooks, closeWeldGlb } from '../src/core/import/rv-mesh-weld-client';
import { loadMeshWeldKernel } from '../src/core/import/rv-mesh-weld-wasm';
import type { CADLinkExtras } from '../src/core/editor/rv-asset-ops';

const WASM = readFileSync(resolve(__dirname, '../src/core/import/rv_mesh_weld.wasm'));
const FLOAT = 5126;
const U16 = 5123;
type Json = Record<string, any>;

// ─── GLB fixtures ───────────────────────────────────────────────────────

function makeGlb(json: Json, bin: Uint8Array): ArrayBuffer {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jp = (jsonBytes.byteLength + 3) & ~3;
  const bp = (bin.byteLength + 3) & ~3;
  const out = new Uint8Array(28 + jp + bp);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, out.byteLength, true);
  v.setUint32(12, jp, true); v.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jp); out.set(jsonBytes, 20);
  v.setUint32(20 + jp, bp, true); v.setUint32(24 + jp, 0x004e4942, true);
  out.set(bin, 28 + jp);
  return out.buffer;
}

interface PrimSpec { pos: number[]; idx: number[]; uv?: number[]; material: number; extensions?: Json }

/** One mesh of the given primitives (POSITION + NORMAL (+ TEXCOORD_0)), one node. */
function meshGlb(prims: PrimSpec[], node: Json = {}): ArrayBuffer {
  const parts: Uint8Array[] = [];
  const views: Json[] = [];
  const accessors: Json[] = [];
  let len = 0;
  const add = (data: Float32Array | Uint16Array, type: string, ct: number, target: number, minmax = false): number => {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const padded = new Uint8Array((bytes.byteLength + 3) & ~3);
    padded.set(bytes);
    views.push({ buffer: 0, byteOffset: len, byteLength: bytes.byteLength, target });
    parts.push(padded); len += padded.byteLength;
    const n = { VEC3: 3, VEC2: 2, SCALAR: 1 }[type]!;
    const acc: Json = { bufferView: views.length - 1, componentType: ct, count: data.length / n, type };
    if (minmax) {
      acc.min = [0, 1, 2].map((c) => Math.min(...Array.from(data).filter((_, i) => i % 3 === c)));
      acc.max = [0, 1, 2].map((c) => Math.max(...Array.from(data).filter((_, i) => i % 3 === c)));
    }
    accessors.push(acc);
    return accessors.length - 1;
  };
  const primitives = prims.map((p) => {
    const nv = p.pos.length / 3;
    const attributes: Json = {
      POSITION: add(new Float32Array(p.pos), 'VEC3', FLOAT, 34962, true),
      NORMAL: add(new Float32Array(Array.from({ length: nv }, () => [0, 0, 1]).flat()), 'VEC3', FLOAT, 34962),
    };
    if (p.uv) attributes.TEXCOORD_0 = add(new Float32Array(p.uv), 'VEC2', FLOAT, 34962);
    return { attributes, indices: add(new Uint16Array(p.idx), 'SCALAR', U16, 34963), material: p.material, mode: 4,
      ...(p.extensions ? { extensions: p.extensions } : {}) };
  });
  const bin = new Uint8Array(len);
  let o = 0; for (const p of parts) { bin.set(p, o); o += p.byteLength; }
  return makeGlb({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Part', mesh: 0, ...node }],
    meshes: [{ name: 'Part', primitives }],
    materials: [{ name: 'a' }, { name: 'b' }],
    accessors, bufferViews: views, buffers: [{ byteLength: len }],
  }, bin);
}

const CUBE = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1].map((v) => v * 0.1);
const FIVE = [0, 2, 1, 0, 3, 2, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];
/** A 100 mm cube whose top face is a second primitive lifted by `d` metres. */
function cubeGlb(d: number, node: Json = {}, ext?: Json): ArrayBuffer {
  const top = [0, 0, 0.1 + d, 0.1, 0, 0.1 + d, 0.1, 0.1, 0.1 + d, 0, 0.1, 0.1 + d];
  return meshGlb([
    { pos: CUBE, idx: FIVE, material: 0 },
    { pos: top, idx: [0, 1, 2, 0, 2, 3], uv: [0, 0, 1, 0, 1, 1, 0, 1], material: 1, extensions: ext },
  ], node);
}

// ─── Decoding ───────────────────────────────────────────────────────────

function decode(glb: ArrayBuffer): { json: Json; read: (ai: number) => number[] } {
  const dv = new DataView(glb);
  const jl = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jl)));
  const bin = 20 + jl + 8;
  const read = (ai: number): number[] => {
    const a = json.accessors[ai]; const bv = json.bufferViews[a.bufferView];
    const n = { VEC3: 3, VEC2: 2, SCALAR: 1 }[a.type as 'VEC3']!;
    const cs = a.componentType === FLOAT || a.componentType === 5125 ? 4 : 2;
    const stride = bv.byteStride ?? n * cs;
    const out: number[] = [];
    for (let i = 0; i < a.count; i++) for (let k = 0; k < n; k++) {
      const p = bin + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0) + i * stride + k * cs;
      out.push(a.componentType === FLOAT ? dv.getFloat32(p, true) : a.componentType === 5125 ? dv.getUint32(p, true) : dv.getUint16(p, true));
    }
    return out;
  };
  return { json, read };
}

/** Open edges of mesh 0 by exact position over all its primitives. */
function openEdgesByPosition(glb: ArrayBuffer): number {
  const { json, read } = decode(glb);
  const ids = new Map<string, number>();
  const edges = new Map<string, number>();
  for (const p of json.meshes[0].primitives) {
    const P = read(p.attributes.POSITION);
    const I = read(p.indices);
    const id = (v: number): number => {
      const k = `${P[3 * v]},${P[3 * v + 1]},${P[3 * v + 2]}`;
      if (!ids.has(k)) ids.set(k, ids.size);
      return ids.get(k)!;
    };
    for (let t = 0; t < I.length; t += 3) {
      const c = [id(I[t]), id(I[t + 1]), id(I[t + 2])];
      for (let e = 0; e < 3; e++) {
        const a = c[e], b = c[(e + 1) % 3];
        const k = a < b ? `${a}_${b}` : `${b}_${a}`;
        edges.set(k, (edges.get(k) ?? 0) + 1);
      }
    }
  }
  return [...edges.values()].filter((n) => n === 1).length;
}

const kernel = await loadMeshWeldKernel(WASM);

describe('closeWeldGlbSync (plan-783)', () => {
  it('closes a two-primitive mesh by position and keeps the primitive layout', () => {
    const input = cubeGlb(3e-6);
    expect(openEdgesByPosition(input)).toBe(8);
    const { glb, stats } = closeWeldGlbSync(input, kernel.weld);
    expect(openEdgesByPosition(glb)).toBe(0);
    expect(stats.meshesWelded).toBe(1);
    expect(stats.maxDisplacement).toBeLessThanOrEqual(1e-5);
    const before = decode(input).json;
    const { json, read } = decode(glb);
    expect(json.meshes[0].primitives.map((p: Json) => [p.material, Object.keys(p.attributes).sort()]))
      .toEqual(before.meshes[0].primitives.map((p: Json) => [p.material, Object.keys(p.attributes).sort()]));
    expect(json.nodes).toEqual(before.nodes);
    expect(json.extensionsUsed).toBeUndefined();
    const top = json.meshes[0].primitives[1];
    expect(read(top.attributes.POSITION).slice(0, 3)).toEqual([0, 0, Math.fround(0.1)]);
    const acc = json.accessors[top.attributes.POSITION];
    expect(acc.max[2]).toBe(Math.fround(0.1));
    // the input buffer is untouched
    expect(openEdgesByPosition(input)).toBe(8);
  });

  it('is deterministic', () => {
    const a = closeWeldGlbSync(cubeGlb(3e-6), kernel.weld).glb;
    const b = closeWeldGlbSync(cubeGlb(3e-6), kernel.weld).glb;
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('splits a T-junction and interpolates the attributes of the new vertex', () => {
    const glb = meshGlb([
      { pos: [0, 0, 0, 0.1, 0, 0, 0.1, 0.1, 0, 0, 0.1, 0], idx: [0, 1, 2, 0, 2, 3], uv: [0, 0, 1, 0, 1, 1, 0, 1], material: 0 },
      { pos: [0, -0.1, 0, 0.1, -0.1, 0, 0.1, 0, 0, 0.05, 0, 0, 0, 0, 0], idx: [0, 1, 2, 0, 2, 3, 0, 3, 4], material: 1 },
    ]);
    const { glb: out, stats } = closeWeldGlbSync(glb, kernel.weld);
    expect(stats.splits).toBe(1);
    const { json, read } = decode(out);
    const a = json.meshes[0].primitives[0];
    const pos = read(a.attributes.POSITION);
    const uv = read(a.attributes.TEXCOORD_0);
    const nrm = read(a.attributes.NORMAL);
    const k = pos.length / 3 - 1; // the split vertex is appended
    expect(pos.slice(3 * k)).toEqual([Math.fround(0.05), 0, 0]);
    expect(uv.slice(2 * k)).toEqual([0.5, 0]);
    expect(nrm.slice(3 * k)).toEqual([0, 0, 1]);
    expect(read(a.indices).length).toBe(9); // one triangle became two
  });

  it('leaves a mesh alone when a primitive is compressed', () => {
    const input = cubeGlb(3e-6, {}, { KHR_draco_mesh_compression: { bufferView: 0, attributes: {} } });
    const { glb, stats } = closeWeldGlbSync(input, kernel.weld);
    expect(stats.meshesSkipped).toBe(1);
    expect(Buffer.from(glb).equals(Buffer.from(weldGlbVertices(input).glb))).toBe(true);
  });

  it('scales the tolerance by the referencing node (0.01 mm in the world)', () => {
    const { stats } = closeWeldGlbSync(cubeGlb(3e-6, { scale: [1000, 1000, 1000] }), kernel.weld);
    expect(stats.meshesWelded).toBe(0); // 3e-6 local = 3 mm in the world
  });
});

describe('closeWeldGlb client + weldCadImport (plan-783)', () => {
  afterEach(() => {
    __resetMeshWeldClient();
    vi.unstubAllGlobals();
  });
  const cadlink = (extra: Partial<CADLinkExtras> = {}): CADLinkExtras =>
    ({ File: 'part.step', Sha256: 'x', Quality: 'standard', ImportScaleFactor: 0.001, ZIsUpVector: true, ...extra });

  it('runs inline without a Worker and records the algorithm version', async () => {
    __setMeshWeldClientHooks({ createWorker: () => null, wasmSource: WASM });
    const input = cubeGlb(3e-6);
    const r = await closeWeldGlb(input, 'cube');
    expect(r.closedVersion).toBe(1);
    expect(r.mode).toBe('wasm');
    expect(openEdgesByPosition(r.glb)).toBe(0);
    expect(input.byteLength).toBeGreaterThan(0); // never detached
    const w = await weldCadImport(input, cadlink({ CloseMeshes: 1 }));
    expect(w.cadlink.CloseMeshes).toBe(1);
  });

  it('falls back to the lossless weld with CloseMeshes 0 when the kill-switch is set', async () => {
    __setMeshWeldClientHooks({ createWorker: () => null, wasmSource: WASM });
    vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'rv.weld.wasm' ? 'off' : null) });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const input = cubeGlb(3e-6);
    const w = await weldCadImport(input, cadlink({ CloseMeshes: 1 }));
    expect(w.cadlink.CloseMeshes).toBe(0);
    expect(Buffer.from(w.glb).equals(Buffer.from(weldGlbVertices(input).glb))).toBe(true);
  });

  it('closeMeshes off (absent) = the lossless bytes and an unchanged CADLink', async () => {
    const input = cubeGlb(3e-6);
    const w = await weldCadImport(input, cadlink());
    expect('CloseMeshes' in w.cadlink).toBe(false);
    expect(Buffer.from(w.glb).equals(Buffer.from(weldGlbVertices(input).glb))).toBe(true);
  });
});
