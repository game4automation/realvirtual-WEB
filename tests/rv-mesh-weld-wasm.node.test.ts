// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-783: the checked-in closed-mesh weld kernel (`src/core/import/rv_mesh_weld.wasm`).
 * Toolchain-free: ABI/algorithm versions, the pin (wasm sha + source sha recipe from
 * native/rv-mesh-weld/ABI.md), a fixture that closes, determinism and error codes.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLOSED_WELD_ALGO_VERSION } from '../src/core/import/rv-glb-closed-weld';
import { MESH_WELD_ABI_VERSION, loadMeshWeldKernel } from '../src/core/import/rv-mesh-weld-wasm';

const ROOT = resolve(__dirname, '..');
const CRATE = join(ROOT, 'native/rv-mesh-weld');
const WASM = readFileSync(join(ROOT, 'src/core/import/rv_mesh_weld.wasm'));
const PIN = JSON.parse(readFileSync(join(CRATE, 'WASM_PIN.json'), 'utf8')) as {
  wasmSha256: string; srcSha256: string; abi: number; algo: number;
};

function sourceSha(): string {
  const files: string[] = ['Cargo.toml'];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.rs')) files.push(relative(CRATE, p).replace(/\\/g, '/'));
    }
  };
  walk(join(CRATE, 'src'));
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // ordinal
  const h = createHash('sha256');
  for (const f of files) {
    const content = readFileSync(join(CRATE, f), 'utf8').replace(/\r\n/g, '\n');
    h.update(Buffer.from(`${f}\0${content}\0`, 'utf8'));
  }
  return h.digest('hex');
}

/** Unit cube: primitive 0 = five faces, primitive 1 = the top face lifted by `d` (own vertices). */
function cube(d: number): { positions: Float32Array; indices: Uint32Array; ranges: Uint32Array } {
  const v = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1];
  const five = [0, 2, 1, 0, 3, 2, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];
  const top = [0, 0, 1 + d, 1, 0, 1 + d, 1, 1, 1 + d, 0, 1, 1 + d];
  return {
    positions: new Float32Array([...v, ...top]),
    indices: new Uint32Array([...five, 8, 9, 10, 8, 10, 11]),
    ranges: new Uint32Array([0, 8, 0, 30, 8, 4, 30, 6]),
  };
}

const PARAMS = new Float64Array([1e-5, 1e-3]);

describe('rv_mesh_weld.wasm (plan-783)', () => {
  it('has ABI 1 / algo 1 and matches WASM_PIN.json (wasm + source sha)', async () => {
    const k = await loadMeshWeldKernel(WASM);
    expect(k.abiVersion).toBe(MESH_WELD_ABI_VERSION);
    expect(k.algoVersion).toBe(CLOSED_WELD_ALGO_VERSION);
    expect(PIN.abi).toBe(MESH_WELD_ABI_VERSION);
    expect(PIN.algo).toBe(CLOSED_WELD_ALGO_VERSION);
    expect(createHash('sha256').update(WASM).digest('hex')).toBe(PIN.wasmSha256);
    // Source changed without rebuild + re-pin? Run native/rv-mesh-weld/build.ps1.
    expect(sourceSha()).toBe(PIN.srcSha256);
    const mod = await WebAssembly.compile(WASM);
    expect(WebAssembly.Module.imports(mod)).toEqual([]);
  });

  it('closes a two-primitive seam, keeps the representative, is deterministic', async () => {
    const k = await loadMeshWeldKernel(WASM);
    const { positions, indices, ranges } = cube(3e-6);
    const a = k.weld(positions, indices, ranges, PARAMS);
    const b = k.weld(positions, indices, ranges, PARAMS);
    if (typeof a === 'number' || typeof b === 'number') throw new Error(`kernel error ${a} ${b}`);
    expect(a.stats[0]).toBe(8); // open edges before
    expect(a.stats[1]).toBe(0); // open edges after
    expect(Array.from(a.positions.subarray(24, 27))).toEqual([0, 0, 1]);
    expect(Array.from(a.positions.subarray(0, 24))).toEqual(Array.from(positions.subarray(0, 24)));
    expect(Array.from(a.primRanges)).toEqual([0, 30, 30, 6]);
    expect(Buffer.from(a.positions.buffer).equals(Buffer.from(b.positions.buffer))).toBe(true);
    expect(Array.from(a.indices)).toEqual(Array.from(b.indices));
  });

  it('returns error codes for NaN and empty primitives and survives memory growth', async () => {
    const k = await loadMeshWeldKernel(WASM);
    const bad = cube(0);
    bad.positions[4] = NaN;
    expect(k.weld(bad.positions, bad.indices, bad.ranges, PARAMS)).toBe(-3);
    const empty = cube(0);
    empty.ranges[7] = 0;
    expect(k.weld(empty.positions, empty.indices, empty.ranges, PARAMS)).toBe(-5);
    // a large mesh forces memory.grow between calls; views must be re-created
    const n = 60_000;
    const pos = new Float32Array(n * 9);
    const idx = new Uint32Array(n * 3);
    for (let t = 0; t < n; t++) {
      pos.set([t, 0, 0, t + 1, 0, 0, t, 1, 0], t * 9);
      idx.set([t * 3, t * 3 + 1, t * 3 + 2], t * 3);
    }
    const big = k.weld(pos, idx, new Uint32Array([0, n * 3, 0, n * 3]), PARAMS);
    if (typeof big === 'number') throw new Error(`kernel error ${big}`);
    expect(big.positions.length).toBe(n * 9);
    const again = k.weld(cube(3e-6).positions, cube(3e-6).indices, cube(3e-6).ranges, PARAMS);
    expect(typeof again === 'number' ? again : again.stats[1]).toBe(0);
  });
});
