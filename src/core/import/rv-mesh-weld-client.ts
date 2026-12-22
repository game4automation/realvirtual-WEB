// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mesh-weld-client — the import sinks' entry to the closed-mesh weld (plan-783).
 *
 * Load this module ONLY with `await import()` (eager-bundle ratchet). It owns the
 * `new Worker(new URL('./rv-mesh-weld-worker.ts'))` reference; the worker never imports
 * this file, so it does not nest a copy of itself.
 *
 * Contract of {@link closeWeldGlb}:
 * - the caller's buffer is never detached (a copy is transferred);
 * - concurrent calls are independent (per-request pending map);
 * - `closedVersion` is the algorithm version actually applied, 0 on fallback. A fallback
 *   returns the LOSSLESS weld and warns once per session — it never fails the import;
 * - a kernel trap or ABI mismatch latches WASM off for the session; a watchdog timeout
 *   (no heartbeat for {@link WELD_WATCHDOG_MS}) or an instantiate/CSP failure only falls
 *   back for that request;
 * - kill-switch `localStorage['rv.weld.wasm'] = 'off' | 'false' | '0'`;
 * - without `Worker` (tests, workerless embeds) the same pipeline runs inline.
 */

import { readLocalStorage } from '../rv-safe-storage';
import { CLOSED_WELD_ALGO_VERSION, closeWeldGlbSync, type ClosedWeldStats } from './rv-glb-closed-weld';
import { markWeldedGlb, weldImportedGlb, weldModeOf } from './rv-glb-weld';
import { WeldAbiMismatch, WeldTrap, loadMeshWeldKernel, type MeshWeldKernel } from './rv-mesh-weld-wasm';
import type { WeldWorkerRequest, WeldWorkerResponse } from './rv-mesh-weld-protocol';

export { CLOSED_WELD_ALGO_VERSION } from './rv-glb-closed-weld';

/** localStorage kill-switch; default ON. */
export const MESH_WELD_WASM_FLAG_KEY = 'rv.weld.wasm';
/** Worker watchdog: this long without a heartbeat → terminate, fall back for that request. */
export const WELD_WATCHDOG_MS = 60_000;

export interface CloseWeldResult {
  glb: ArrayBuffer;
  /** Closed-weld algorithm version applied; 0 = fallback (lossless only). */
  closedVersion: number;
  stats: ClosedWeldStats | null;
  mode: 'wasm' | 'fallback';
}

/** Minimal Worker surface (injectable for tests). */
export interface WeldWorkerLike {
  postMessage(message: WeldWorkerRequest, transfer?: Transferable[]): void;
  onmessage: ((ev: { data: WeldWorkerResponse }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  terminate(): void;
}

// ─── Session state ──────────────────────────────────────────────────────

let latched = false;
let warned = false;
let worker: WeldWorkerLike | null = null;
let nextId = 1;
let inlineKernel: Promise<MeshWeldKernel> | null = null;
let inlineSource: ArrayBuffer | Uint8Array | null = null;
let createWorker: () => WeldWorkerLike | null = defaultCreateWorker;
let watchdogMs = WELD_WATCHDOG_MS;

interface Pending {
  resolve(r: WeldWorkerResponse & { type: 'done' }): void;
  /** Worker died / watchdog: settle as a non-latching failure. */
  abort(reason: string): void;
}
const pending = new Map<number, Pending>();

function defaultCreateWorker(): WeldWorkerLike | null {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('./rv-mesh-weld-worker.ts', import.meta.url), { type: 'module' }) as unknown as WeldWorkerLike;
}

/** False when the kill-switch is set or a trap/ABI mismatch latched the kernel off. */
export function isMeshWeldWasmEnabled(): boolean {
  if (latched) return false;
  try {
    const v = readLocalStorage(MESH_WELD_WASM_FLAG_KEY);
    if (v === 'off' || v === 'false' || v === '0') return false;
  } catch {
    /* storage unavailable — default ON */
  }
  return true;
}

/** Test hooks: worker factory (return null = inline), inline kernel bytes, watchdog. */
export function __setMeshWeldClientHooks(hooks: {
  createWorker?: () => WeldWorkerLike | null;
  wasmSource?: ArrayBuffer | Uint8Array | null;
  watchdogMs?: number;
}): void {
  if (hooks.createWorker) createWorker = hooks.createWorker;
  if (hooks.wasmSource !== undefined) { inlineSource = hooks.wasmSource; inlineKernel = null; }
  if (hooks.watchdogMs !== undefined) watchdogMs = hooks.watchdogMs;
}

/** Test hook: forget latch, worker, warnings and hooks. */
export function __resetMeshWeldClient(): void {
  killWorker('reset');
  latched = false;
  warned = false;
  inlineKernel = null;
  inlineSource = null;
  createWorker = defaultCreateWorker;
  watchdogMs = WELD_WATCHDOG_MS;
}

function killWorker(reason: string): void {
  const w = worker;
  worker = null;
  if (w) {
    w.onmessage = null;
    w.onerror = null;
    try { w.terminate(); } catch { /* already gone */ }
  }
  for (const [id, p] of [...pending]) {
    pending.delete(id);
    p.abort(reason);
  }
}

function ensureWorker(): WeldWorkerLike | null {
  if (worker) return worker;
  let w: WeldWorkerLike | null;
  try {
    w = createWorker();
  } catch {
    w = null;
  }
  if (!w) return null;
  w.onmessage = (ev) => {
    const msg = ev.data;
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.type === 'beat') {
      beatOf.get(msg.id)?.();
      return;
    }
    pending.delete(msg.id);
    p.resolve(msg);
  };
  w.onerror = () => killWorker('worker crashed');
  worker = w;
  return w;
}

/** Per-request heartbeat hooks (reset that request's watchdog). */
const beatOf = new Map<number, () => void>();

// ─── Public API ─────────────────────────────────────────────────────────

/**
 * Closed-mesh weld of import bytes. Never throws for the weld's sake; see the module doc.
 */
export async function closeWeldGlb(glb: ArrayBuffer, label = 'import'): Promise<CloseWeldResult> {
  if (!glb || typeof glb !== 'object') return { glb, closedVersion: 0, stats: null, mode: 'fallback' };
  if (weldModeOf(glb) === 'closed') return { glb, closedVersion: CLOSED_WELD_ALGO_VERSION, stats: null, mode: 'wasm' };
  const t0 = now();
  if (!isMeshWeldWasmEnabled()) return fallback(glb, label, 'disabled');
  const w = ensureWorker();
  if (!w) return runInline(glb, label, t0);

  const id = nextId++;
  const copy = glb.slice(0);
  const response = await new Promise<(WeldWorkerResponse & { type: 'done' }) | { aborted: string }>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        // the worker is stuck: kill it (this also settles every other in-flight request)
        if (pending.has(id)) killWorker('watchdog');
      }, watchdogMs);
    };
    const done = (r: (WeldWorkerResponse & { type: 'done' }) | { aborted: string }): void => {
      if (timer) clearTimeout(timer);
      beatOf.delete(id);
      resolve(r);
    };
    pending.set(id, { resolve: done, abort: (reason) => done({ aborted: reason }) });
    beatOf.set(id, arm);
    arm();
    try {
      w.postMessage({ id, glb: copy }, [copy]);
    } catch (err) {
      pending.delete(id);
      done({ aborted: String((err as Error)?.message ?? err) });
    }
  });

  if ('aborted' in response) return fallback(glb, label, response.aborted);
  if (response.ok) return succeed(response.glb, response.stats, label, t0);
  if (response.trap || response.abi) {
    latched = true;
    killWorker('latched');
  }
  return fallback(glb, label, response.reason, response.fallbackGlb);
}

async function runInline(glb: ArrayBuffer, label: string, t0: number): Promise<CloseWeldResult> {
  let kernel: MeshWeldKernel;
  try {
    inlineKernel ??= loadInlineKernel();
    kernel = await inlineKernel;
  } catch (err) {
    inlineKernel = null;
    if (err instanceof WeldAbiMismatch) latched = true;
    return fallback(glb, label, String((err as Error)?.message ?? err));
  }
  try {
    const { glb: out, stats } = closeWeldGlbSync(glb, kernel.weld);
    return succeed(out, stats, label, t0);
  } catch (err) {
    if (err instanceof WeldTrap) {
      latched = true;
      inlineKernel = null;
    }
    return fallback(glb, label, String((err as Error)?.message ?? err));
  }
}

async function loadInlineKernel(): Promise<MeshWeldKernel> {
  if (inlineSource) return loadMeshWeldKernel(inlineSource);
  const { default: url } = await import('./rv_mesh_weld.wasm?url');
  return loadMeshWeldKernel(url);
}

function succeed(out: ArrayBuffer, stats: ClosedWeldStats, label: string, t0: number): CloseWeldResult {
  markWeldedGlb(out, 'closed');
  const mb = (n: number): string => (n / (1024 * 1024)).toFixed(1);
  console.info(
    `[import] "${label}": closed-weld v${CLOSED_WELD_ALGO_VERSION} — meshes welded ${stats.meshesWelded}/${stats.meshes} ` +
    `(skipped ${stats.meshesSkipped}), open edges ${stats.openEdgesBefore.toLocaleString()} → ${stats.openEdgesAfter.toLocaleString()}, ` +
    `vertices ${stats.verticesBefore.toLocaleString()} → ${stats.verticesAfter.toLocaleString()} ` +
    `(${mb(stats.bytesBefore)} → ${mb(stats.bytesAfter)} MB, ${Math.round(now() - t0)} ms, wasm).`,
  );
  return { glb: out, closedVersion: CLOSED_WELD_ALGO_VERSION, stats, mode: 'wasm' };
}

function fallback(glb: ArrayBuffer, label: string, reason: string, losslessGlb?: ArrayBuffer): CloseWeldResult {
  if (!warned) {
    warned = true;
    console.warn(`[import] closed-mesh weld unavailable (${reason}) — "${label}" imported with the lossless weld only; meshes stay open.`);
  }
  let out: ArrayBuffer;
  if (losslessGlb) {
    out = losslessGlb;
    markWeldedGlb(out, 'lossless');
  } else {
    out = weldImportedGlb(glb, label);
  }
  return { glb: out, closedVersion: 0, stats: null, mode: 'fallback' };
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
