// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mesh-weld-wasm — loader for `rv_mesh_weld.wasm` (crate `native/rv-mesh-weld`, ABI in
 * its `ABI.md`). Raw C ABI, no imports, no wasm-bindgen.
 *
 * Every typed-array view onto the module memory is re-created after EVERY export call:
 * `memory.grow` detaches the old `ArrayBuffer`.
 */

import { CLOSED_WELD_ALGO_VERSION, type MeshWeldFn, type MeshWeldResult } from './rv-glb-closed-weld';

/** ABI version this loader speaks. */
export const MESH_WELD_ABI_VERSION = 1;

/** The kernel trapped (panic/unreachable/OOM) — the instance is poisoned. */
export class WeldTrap extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WeldTrap';
  }
}

/** The module's ABI or algorithm version does not match this build. */
export class WeldAbiMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WeldAbiMismatch';
  }
}

interface Exports {
  memory: WebAssembly.Memory;
  rvmw_abi_version(): number;
  rvmw_algo_version(): number;
  rvmw_alloc(len: number): number;
  rvmw_free(ptr: number, len: number): void;
  rvmw_weld(pos: number, vcount: number, idx: number, icount: number, ranges: number, nprims: number, params: number, nparams: number): number;
  rvmw_result_positions(): number;
  rvmw_result_indices(): number;
  rvmw_result_indices_len(): number;
  rvmw_result_prim_ranges(): number;
  rvmw_result_splits(): number;
  rvmw_result_splits_len(): number;
  rvmw_result_stats(): number;
  rvmw_result_stats_len(): number;
  rvmw_result_release(): void;
}

export interface MeshWeldKernel {
  abiVersion: number;
  algoVersion: number;
  /** Welds one mesh (see {@link MeshWeldFn}); throws {@link WeldTrap} on a trap. */
  weld: MeshWeldFn;
}

/** Instantiates the kernel from its bytes or URL and checks ABI + algorithm version. */
export async function loadMeshWeldKernel(source: ArrayBuffer | Uint8Array | string): Promise<MeshWeldKernel> {
  let module: WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance;
  if (typeof source === 'string') {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`rv_mesh_weld.wasm: HTTP ${response.status}`);
    module = await WebAssembly.instantiate(await response.arrayBuffer(), {});
  } else {
    const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
    module = await WebAssembly.instantiate(bytes, {});
  }
  const instance = 'instance' in module ? module.instance : module;
  return createKernel(instance.exports as unknown as Exports);
}

function createKernel(x: Exports): MeshWeldKernel {
  const abiVersion = x.rvmw_abi_version();
  const algoVersion = x.rvmw_algo_version();
  if (abiVersion !== MESH_WELD_ABI_VERSION || algoVersion !== CLOSED_WELD_ALGO_VERSION) {
    throw new WeldAbiMismatch(`rv_mesh_weld.wasm abi ${abiVersion}/algo ${algoVersion}, expected ${MESH_WELD_ABI_VERSION}/${CLOSED_WELD_ALGO_VERSION}`);
  }
  let poisoned = false;

  const copyIn = (data: Float32Array | Uint32Array | Float64Array): { ptr: number; len: number } => {
    const len = Math.max(data.byteLength, 1);
    const ptr = x.rvmw_alloc(len);
    // fresh view AFTER alloc (it may have grown memory)
    new Uint8Array(x.memory.buffer, ptr, data.byteLength).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return { ptr, len };
  };

  const weld: MeshWeldFn = (positions, indices, ranges, params) => {
    if (poisoned) throw new WeldTrap('rv_mesh_weld.wasm instance poisoned by an earlier trap');
    const allocs: { ptr: number; len: number }[] = [];
    try {
      const p = copyIn(positions); allocs.push(p);
      const i = copyIn(indices); allocs.push(i);
      const r = copyIn(ranges); allocs.push(r);
      const q = copyIn(params); allocs.push(q);
      const n = x.rvmw_weld(p.ptr, positions.length / 3, i.ptr, indices.length, r.ptr, ranges.length / 4, q.ptr, params.length);
      if (n < 0) return n;
      const nprims = ranges.length / 4;
      // views re-created after every export call
      const posPtr = x.rvmw_result_positions();
      const outPositions = new Float32Array(x.memory.buffer, posPtr, n * 3).slice();
      const idxLen = x.rvmw_result_indices_len();
      const idxPtr = x.rvmw_result_indices();
      const outIndices = new Uint32Array(x.memory.buffer, idxPtr, idxLen).slice();
      const prPtr = x.rvmw_result_prim_ranges();
      const outRanges = new Uint32Array(x.memory.buffer, prPtr, nprims * 2).slice();
      const spLen = x.rvmw_result_splits_len();
      const spPtr = x.rvmw_result_splits();
      const outSplits = spLen > 0 ? new Float64Array(x.memory.buffer, spPtr, spLen).slice() : new Float64Array(0);
      const stLen = x.rvmw_result_stats_len();
      const stPtr = x.rvmw_result_stats();
      const outStats = new Float64Array(x.memory.buffer, stPtr, stLen).slice();
      x.rvmw_result_release();
      const result: MeshWeldResult = { positions: outPositions, indices: outIndices, primRanges: outRanges, splits: outSplits, stats: outStats };
      return result;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        poisoned = true;
        throw new WeldTrap(`rv_mesh_weld.wasm trapped: ${err.message}`);
      }
      throw err;
    } finally {
      if (!poisoned) for (const a of allocs) x.rvmw_free(a.ptr, a.len);
    }
  };
  return { abiVersion, algoVersion, weld };
}
