// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mesh-weld-worker — runs the whole closed-mesh weld (GLB parse, kernel, rewrite) off
 * the main thread (plan-783). Protocol in {@link ./rv-mesh-weld-client}.
 *
 * Posts `beat` messages while working (the client's watchdog), answers `done` with the
 * welded bytes (transferred). When the kernel cannot be used, the lossless weld still runs
 * here and comes back as `fallbackGlb`.
 */

import wasmUrl from './rv_mesh_weld.wasm?url';
import { closeWeldGlbSync } from './rv-glb-closed-weld';
import { weldGlbVertices } from './rv-glb-weld';
import { WeldAbiMismatch, WeldTrap, loadMeshWeldKernel, type MeshWeldKernel } from './rv-mesh-weld-wasm';
import type { WeldWorkerRequest, WeldWorkerResponse } from './rv-mesh-weld-protocol';

const ctx = self as unknown as {
  onmessage: ((ev: { data: WeldWorkerRequest }) => void) | null;
  postMessage: (msg: WeldWorkerResponse, transfer?: Transferable[]) => void;
};

let kernel: Promise<MeshWeldKernel> | null = null;
const BEAT_MS = 250;

ctx.onmessage = (ev) => {
  void handle(ev.data);
};

async function handle(req: WeldWorkerRequest): Promise<void> {
  const { id, glb } = req;
  let last = 0;
  const beat = (): void => {
    const now = Date.now();
    if (now - last < BEAT_MS) return;
    last = now;
    ctx.postMessage({ id, type: 'beat' });
  };
  beat();
  let k: MeshWeldKernel;
  try {
    kernel ??= loadMeshWeldKernel(wasmUrl);
    k = await kernel;
  } catch (err) {
    kernel = null; // instantiate/CSP failures are retried on the next import
    const fallback = weldGlbVertices(glb).glb;
    ctx.postMessage(
      { id, type: 'done', ok: false, reason: String((err as Error)?.message ?? err), abi: err instanceof WeldAbiMismatch, fallbackGlb: fallback },
      [fallback],
    );
    return;
  }
  try {
    const { glb: out, stats } = closeWeldGlbSync(glb, k.weld, beat);
    ctx.postMessage({ id, type: 'done', ok: true, glb: out, stats }, [out]);
  } catch (err) {
    const trap = err instanceof WeldTrap;
    ctx.postMessage({ id, type: 'done', ok: false, reason: String((err as Error)?.message ?? err), trap });
  }
}
