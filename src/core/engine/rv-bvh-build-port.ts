// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * BVHBuildPort — asynchronous three-mesh-bvh construction behind an
 * injectable port (plan-240, Baustein 3).
 *
 * The scene loader used to build every BVH synchronously inside `loadGLB()`,
 * stalling the main thread for 800+ ms on large models. This module moves the
 * `MeshBVH` construction behind a small port abstraction, mirroring the
 * transport-worker pattern of `websocket-realtime-interface.ts`
 * (createPort / worker port / inline fallback / mock port for tests):
 *
 *   - **Worker port** (default): wraps `GenerateMeshBVHWorker` from
 *     `three-mesh-bvh/worker`. ONE worker instance is created lazily on the
 *     first build and reused across model loads; builds run strictly
 *     sequentially (the library worker handles one job at a time).
 *     The worker path TRANSFERS the geometry's position/index buffers for the
 *     duration of the build and restores them on resolve — it is therefore
 *     only used for static geometries whose typed arrays exclusively own their
 *     underlying ArrayBuffer (see `isTransferSafeGeometry`). Dynamic or
 *     explicitly non-transferable geometries use private worker copies when
 *     position/index are plain attributes, otherwise the inline path.
 *     Other unsafe geometries (e.g. shared GLB views) also fall back inline.
 *     Note on `ParallelMeshBVHWorker`: it needs `crossOriginIsolated`
 *     (COOP/COEP headers) which our deploys do not guarantee — we stick to
 *     the single `GenerateMeshBVHWorker` to keep the port simple; the
 *     sequential queue already keeps the main thread free.
 *
 *   - **Inline budget port** (fallback / no `Worker`): builds `MeshBVH`
 *     synchronously on the main thread but yields to the event loop between
 *     geometries via a MessageChannel macrotask once a time budget is
 *     exhausted (NOT `setTimeout(0)` — clamped; NOT `requestIdleCallback` —
 *     unavailable on Safari). Total build time is similar, but frames keep
 *     rendering in between.
 *
 *   - **Mock port** (tests): inject via the `factory` parameter of
 *     `createBVHPort()` to bypass real worker setup.
 *
 * The port deliberately does NOT assign `geometry.boundsTree` — the caller
 * (`computeBVHAsync` in rv-scene-loader.ts) owns the assignment so it can
 * enforce the load-generation guard before every write.
 */

import { BufferGeometry, BufferAttribute, DynamicDrawUsage, Mesh } from 'three';
import type { InterleavedBufferAttribute } from 'three';

// ─── Types ──────────────────────────────────────────────────────────

export interface BVHBuildOptions {
  /** Rechecked at queue execution and immediately before transferring buffers. */
  shouldAbort?: () => boolean;
  /** Build in indirect mode (preserves the original index-buffer ordering —
   *  required by the merged raycast geometries' face-range tables). */
  indirect?: boolean;
  /** When false, the port must NOT transfer the geometry's buffers to a
   *  worker (e.g. the caller detected that the underlying ArrayBuffer is
   *  shared or belongs to an authored document). The worker builds an
   *  indirect tree on private copies when supported, otherwise inline. */
  transferable?: boolean;
}

/** Async BVH build port. `generate` resolves with the built MeshBVH instance
 *  (typed `unknown` so consumers don't need the three-mesh-bvh types). */
export interface BVHBuildPort {
  generate(geometry: BufferGeometry, options?: BVHBuildOptions): Promise<unknown>;
  dispose(): void;
  /**
   * Resolves once no build is queued or running. While a worker build is in
   * flight the geometry's position/index buffers are DETACHED (transferred);
   * code that must read those CPU buffers synchronously — the cinematic scene
   * copy (plan-550) — waits for this instead of touching the transfer path.
   */
  whenIdle?(): Promise<void>;
}

/** Minimal surface of three-mesh-bvh's GenerateMeshBVHWorker. */
interface MeshBVHWorkerLike {
  generate(geometry: BufferGeometry, options?: Record<string, unknown>): Promise<unknown>;
  dispose(): void;
}

// Shared across ports: an export can borrow geometries from several loads.
let bufferReadHolds = 0;
let readersReleased = Promise.resolve();
let releaseReaders: (() => void) | undefined;
const activeTransfers = new Set<Promise<void>>();
let transfersStarted = 0;

/** Hold new direct transfers, then wait for buffers already away to return.
 * Nested/concurrent readers own independent, idempotent releases. No queued
 * build is cancelled or removed, and an idle port needs no frame wait. */
export function holdBVHGeometryBuffers(): {
  ready: Promise<void>;
  transferred: () => boolean;
  release: () => void;
} {
  if (bufferReadHolds++ === 0) {
    readersReleased = new Promise<void>((resolve) => { releaseReaders = resolve; });
  }
  const started = transfersStarted;
  let released = false;
  return {
    ready: activeTransfers.size === 0 ? Promise.resolve() : Promise.all([...activeTransfers]).then(() => undefined),
    transferred: () => transfersStarted !== started,
    release() {
      if (released) return;
      released = true;
      if (--bufferReadHolds === 0) {
        releaseReaders?.();
        releaseReaders = undefined;
      }
    },
  };
}

function beginBufferTransfer(): () => void {
  transfersStarted++;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  activeTransfers.add(pending);
  return () => {
    activeTransfers.delete(pending);
    finish();
  };
}

// ─── Prototype patches ──────────────────────────────────────────────

/** Bypass WorkerBase.generate: three-mesh-bvh@0.9.15 discards its
 * rejecting finally-promise. Own settlement and cancellation here, retaining
 * the library's serialization and buffer restoration in runTask. */
interface RawBVHWorker {
  worker: Worker | null;
  runTask(worker: Worker, geometry: BufferGeometry, options?: Record<string, unknown>): Promise<unknown>;
  dispose(): void;
}

/** Port-own abort (disposed port / stale request) — not a worker failure. */
class BVHAbortError extends Error {}

function ownWorker(raw: RawBVHWorker, onDead: (reason: Error) => void): MeshBVHWorkerLike {
  let cancel: ((reason: Error) => void) | undefined;
  let dead: Error | undefined;
  const fail = (reason: Error) => {
    if (dead) return;
    dead = reason;
    // Reject with the worker failure before retirement can cancel as disposal.
    cancel?.(reason);
    onDead(reason);
  };
  const installErrorHandlers = () => {
    if (!raw.worker || dead) return;
    raw.worker.onerror = (event) => {
      event.preventDefault?.();
      fail(new Error(`BVH worker failed: ${event.message || 'could not load worker'}`));
    };
    raw.worker.onmessageerror = () => {
      fail(new Error('BVH worker failed to deserialize a message'));
    };
  };
  // Replace WorkerBase's throwing constructor handler, including before runTask.
  installErrorHandlers();
  return {
    async generate(geometry, options) {
      if (dead) throw dead;
      if (!raw.worker) throw new Error('BVH worker is disposed');
      if (cancel) throw new Error('BVH worker is already running');
      const aborted = new Promise<never>((_, reject) => { cancel = reject; });
      try {
        return await Promise.race([raw.runTask(raw.worker, geometry, options), aborted]);
      } finally {
        cancel = undefined;
        // runTask owns onerror while running; restore our idle handler afterward.
        installErrorHandlers();
      }
    },
    dispose() {
      try {
        if (raw.worker) {
          raw.worker.onmessage = null;
          raw.worker.onerror = null;
          raw.worker.onmessageerror = null;
          raw.dispose();
        }
      } finally {
        cancel?.(new BVHAbortError('BVHBuildPort is disposed'));
      }
    },
  };
}

/** Check all geometry storage before a build, export or attribute copy.
 * A view distinguishes valid empty arrays from detached buffers even without
 * ArrayBuffer.detached. Counts survive detachment and must match array lengths.
 * Interleaved storage uses its full record stride, including sibling fields. */
export function assertAttached(geometry: BufferGeometry): void {
  const check = (name: string, attribute: BufferAttribute | InterleavedBufferAttribute, expectedLength?: number) => {
    const data = 'isInterleavedBufferAttribute' in attribute && attribute.isInterleavedBufferAttribute
      ? (attribute as InterleavedBufferAttribute).data
      : null;
    const array = data ? data.array : attribute.array;
    const length = expectedLength ?? (data ? data.count * data.stride : attribute.count * attribute.itemSize);
    try { new Uint8Array(array.buffer); }
    catch { throw new Error(`has an empty or detached "${name}" buffer`); }
    if (array.length !== length) {
      throw new Error(`has an inconsistent "${name}" buffer (expected ${length} elements, found ${array.length})`);
    }
  };
  for (const [name, attribute] of Object.entries(geometry.attributes)) check(name, attribute);
  if (geometry.index) check('index', geometry.index, geometry.index.count);
  for (const [name, attributes] of Object.entries(geometry.morphAttributes)) {
    attributes?.forEach((attribute, index) => check(`${name}[${index}]`, attribute));
  }
}

let patchesPromise: Promise<void> | null = null;

/**
 * Install the three-mesh-bvh prototype patches (`computeBoundsTree`,
 * `disposeBoundsTree`, `acceleratedRaycast`) exactly once.
 *
 * Must run BEFORE any raycast that should consume an assigned
 * `geometry.boundsTree` — `acceleratedRaycast` falls back to the native
 * three.js raycast while `boundsTree` is undefined, so raycasting works
 * (slower) from the moment this resolves, and speeds up per geometry as the
 * async build assigns trees.
 */
export function ensureBVHPrototypePatches(): Promise<void> {
  if (!patchesPromise) {
    // Dynamic import — three-mesh-bvh stays out of the startup bundle chunk.
    patchesPromise = import('three-mesh-bvh').then((bvh) => {
      BufferGeometry.prototype.computeBoundsTree = bvh.computeBoundsTree;
      BufferGeometry.prototype.disposeBoundsTree = bvh.disposeBoundsTree;
      Mesh.prototype.raycast = bvh.acceleratedRaycast;
    });
  }
  return patchesPromise;
}

// ─── Transfer-safety check ──────────────────────────────────────────

interface TypedArrayLike {
  buffer: ArrayBufferLike;
  byteOffset: number;
  byteLength: number;
}

function hasDynamicAttributes(geometry: BufferGeometry): boolean {
  const dynamic = (attribute: BufferAttribute | InterleavedBufferAttribute): boolean => {
    const data = 'isInterleavedBufferAttribute' in attribute && attribute.isInterleavedBufferAttribute
      ? attribute.data
      : attribute as BufferAttribute;
    return data.usage === DynamicDrawUsage || data.version > 0;
  };
  return (geometry.index !== null && dynamic(geometry.index))
    || Object.values(geometry.attributes).some(dynamic)
    || Object.values(geometry.morphAttributes).some(attributes => attributes?.some(dynamic));
}

/**
 * A geometry may only go through the direct-transfer path when its position/index
 * typed arrays each exclusively own their ArrayBuffer. GLTFLoader frequently
 * creates attributes as VIEWS into a shared per-bufferView ArrayBuffer —
 * transferring such a view's buffer would detach every sibling geometry's
 * data and `postMessage` would throw on duplicate transferables.
 */
export function isTransferSafeGeometry(geometry: BufferGeometry): boolean {
  const pos = geometry.getAttribute('position');
  if (!pos) return false;
  // Live rendering must keep dynamic buffers attached: needsUpdate during a
  // worker transfer otherwise triggers "Resizing buffer attributes" in three.
  if (hasDynamicAttributes(geometry)) return false;
  if ((pos as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute) return false;
  try { assertAttached(geometry); } catch { return false; }
  const posArr = pos.array as unknown as TypedArrayLike;
  if (posArr.byteOffset !== 0 || posArr.byteLength !== posArr.buffer.byteLength) return false;

  const index = geometry.index;
  if (index) {
    if ((index as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute) return false;
    const idxArr = index.array as unknown as TypedArrayLike;
    if (idxArr.byteOffset !== 0 || idxArr.byteLength !== idxArr.buffer.byteLength) return false;
    if (idxArr.buffer === posArr.buffer) return false;
  }
  return true;
}

// ─── Macrotask yield (inline budget path) ───────────────────────────

/** Yield one macrotask via MessageChannel (React-scheduler pattern —
 *  `setTimeout(0)` is clamped to 4 ms+, `requestIdleCallback` is Safari-gated). */
function yieldMacrotask(): Promise<void> {
  if (typeof MessageChannel === 'undefined') {
    // Non-browser environment (SSR) — a microtask is the best we can do.
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/** Max synchronous build time between yields on the inline path. */
const INLINE_BUDGET_MS = 8;

// ─── Default port implementation ────────────────────────────────────

class DefaultBVHPort implements BVHBuildPort {
  /** Sequential job queue — the library worker runs one build at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private worker: MeshBVHWorkerLike | null = null;
  private workerPromise: Promise<MeshBVHWorkerLike | null> | null = null;
  /** Set after a worker-level failure — all further builds go inline. */
  private workerDead: boolean;
  private disposed = false;
  /** Timestamp of the last event-loop yield on the inline path. */
  private lastYield = 0;

  constructor(inlineOnly = false) {
    this.workerDead = inlineOnly;
  }

  generate(geometry: BufferGeometry, options?: BVHBuildOptions): Promise<unknown> {
    if (this.disposed) return Promise.reject(new Error('BVHBuildPort is disposed'));
    const job = this.queue.then(() => this.generateOne(geometry, options));
    // Keep the chain alive even when a job rejects — the rejection still
    // propagates to THIS job's caller via `job`.
    this.queue = job.catch(() => undefined);
    return job;
  }

  async whenIdle(): Promise<void> {
    // Jobs queued while we wait extend the chain — wait until it stops growing.
    let q: Promise<unknown>;
    do {
      q = this.queue;
      await q;
    } while (q !== this.queue && !this.disposed);
  }

  dispose(): void {
    this.disposed = true;
    // The adapter rejects the active job; queued jobs reject at entry.
    this.worker?.dispose();
    this.worker = null;
    this.workerPromise = null;
  }

  private async generateOne(geometry: BufferGeometry, options?: BVHBuildOptions): Promise<unknown> {
    this.checkActive(options);
    assertAttached(geometry);

    const workerPossible = !this.workerDead && typeof Worker !== 'undefined';
    let wantWorker = workerPossible && options?.transferable !== false && isTransferSafeGeometry(geometry);
    // `transferable: false` means "do not detach THIS geometry's buffers" —
    // they are shared with a sibling geometry or a zero-copy highlight proxy.
    // It never meant "build on the main thread": a placement pick bundle of
    // 2.9M triangles measured 9.7 s inline (2026-09-16). Hand the worker a
    // private COPY of the arrays instead; the copy's buffers are what gets
    // transferred, the original stays untouched, and the finished tree is
    // re-pointed at the original geometry (identical layout; built INDIRECT so
    // the index order of the original stays the one the tree addresses).
    // Dynamic attributes also need this path, even for a runtime initial load
    // with no explicit transferable override.
    const wantWorkerCopy = workerPossible
      && (options?.transferable === false || hasDynamicAttributes(geometry))
      && hasPlainPositionAndIndex(geometry);

    if (wantWorker || wantWorkerCopy) {
      const worker = await this.getWorker();
      this.checkActive(options);
      assertAttached(geometry);
      if (worker) {
        if (wantWorker) {
          // Recheck after every await: another export may have acquired a hold
          // before this continuation resumes. Nothing awaits between this gate
          // and registering/starting the direct transfer below.
          while (bufferReadHolds > 0) await readersReleased;
          this.checkActive(options);
          assertAttached(geometry);
        }
        // A live writer may have updated an attribute during worker startup or
        // a reader hold. Switch to copies before any buffers leave this thread.
        wantWorker = wantWorker && isTransferSafeGeometry(geometry);
        // Termination cannot return transferred buffers. Keep recovery copies
        // on the direct path, also usable for inline fallback after errors.
        const position = geometry.getAttribute('position');
        const index = geometry.index;
        const savedPosition = wantWorker ? position.array.slice() : null;
        const savedIndex = wantWorker && index ? index.array.slice() : null;
        let input: BufferGeometry | undefined;
        let finishTransfer: (() => void) | undefined;
        try {
          // GenerateMeshBVHWorker passes options through to `new MeshBVH()`
          // in the worker, serializes the (indirect-aware) result and
          // restores the transferred buffers on resolve.
          input = wantWorker ? geometry : copyForTransfer(geometry);
          // A non-indirect MeshBVH REORDERS the index of the geometry it is
          // built on, and the worker writes that reordered index back onto ITS
          // input. On the copy path that is the throwaway copy — the original
          // keeps its authored order, so a direct tree re-pointed at it would
          // address the wrong triangles (2026-09-22: every imported STEP part
          // above one leaf was unpickable in the editor; native triangle test
          // hit, BVH missed). An indirect tree never touches the index, so it
          // is the only kind the copy path may hand back.
          const indirect = options?.indirect === true || input !== geometry;
          this.checkActive(options);
          assertAttached(input);
          if (wantWorker) finishTransfer = beginBufferTransfer();
          const tree = await worker.generate(input, { indirect });
          if (input !== geometry) {
            (tree as { geometry?: BufferGeometry }).geometry = geometry;
          }
          const result = await this.rebrandToMainEntry(tree);
          this.checkActive(options);
          return result;
        } catch (e) {
          if (savedPosition) (position as BufferAttribute).array = savedPosition;
          if (savedIndex && index) index.array = savedIndex;
          // A real worker failure retires the worker EVEN when the request went
          // stale meanwhile: the port outlives model loads, and a cached dead
          // worker would swallow the next load's jobs. Our own abort errors say
          // nothing about the worker's health.
          if (!(e instanceof BVHAbortError)) {
            console.warn('[BVHBuildPort] worker build failed — falling back to inline builds:', e);
            this.retireWorker();
          }
          this.checkActive(options);
        } finally {
          // Includes the recovery copies on failure, so readers never wake up
          // between a worker rejection and restoration of the original arrays.
          finishTransfer?.();
          if (input && input !== geometry) input.dispose();
        }
      }
    }

    const __t0 = performance.now();
    try { return await this.generateInline(geometry, options); }
    finally { performance.measure('rv:bvh.inline', { start: __t0 }); }
  }

  private checkActive(options?: BVHBuildOptions): void {
    if (this.disposed) throw new BVHAbortError('BVHBuildPort is disposed');
    if (options?.shouldAbort?.()) throw new BVHAbortError('BVH build request is stale');
  }

  private getWorker(): Promise<MeshBVHWorkerLike | null> {
    if (!this.workerPromise) {
      // Dynamic import keeps the worker chunk out of the startup bundle.
      this.workerPromise = import('three-mesh-bvh/worker')
        .then((mod) => {
          if (this.disposed) return null;
          const worker = ownWorker(
            new mod.GenerateMeshBVHWorker() as unknown as RawBVHWorker,
            () => this.retireWorker(),
          );
          if (this.disposed) {
            worker.dispose();
            return null;
          }
          this.worker = worker;
          return worker;
        })
        .catch((e) => {
          console.warn('[BVHBuildPort] worker unavailable — using inline builds:', e);
          this.workerDead = true;
          return null;
        });
    }
    return this.workerPromise;
  }

  private retireWorker(): void {
    this.workerDead = true;
    try {
      this.worker?.dispose();
    } catch {
      /* ignore */
    }
    this.worker = null;
    this.workerPromise = null;
  }

  /** Cross-entry class-identity fix: `three-mesh-bvh/worker` is a SEPARATE
   *  bundler entry with its OWN copy of the MeshBVH class, and
   *  `GenerateMeshBVHWorker.generate` deserializes the finished tree with THAT
   *  copy on the main thread. `MeshBVH.bvhcast` in the main entry guards
   *  `otherBvh instanceof MeshBVH` against the MAIN copy, so a worker-built
   *  tree throws 'MeshBVH: "intersectsTriangles" callback can only be used
   *  with another MeshBVH.' the first time the collision narrowphase runs
   *  (plan-394; the inline test paths never hit this because they build with
   *  the main entry). Re-branding the instance onto the main entry's
   *  prototype unifies class identity — same package version, identical
   *  instance layout, methods carry no per-copy state. */
  private async rebrandToMainEntry(tree: unknown): Promise<unknown> {
    const { MeshBVH } = await import('three-mesh-bvh');
    if (tree instanceof Object && !(tree instanceof MeshBVH)) {
      Object.setPrototypeOf(tree, MeshBVH.prototype);
    }
    return tree;
  }

  private async generateInline(geometry: BufferGeometry, options?: BVHBuildOptions): Promise<unknown> {
    const { MeshBVH } = await import('three-mesh-bvh');
    const now = performance.now();
    if (now - this.lastYield > INLINE_BUDGET_MS) {
      await yieldMacrotask();
      this.lastYield = performance.now();
    }
    this.checkActive(options);
    assertAttached(geometry);
    // Direct MeshBVH construction (NOT computeBoundsTree) — the caller owns
    // the `geometry.boundsTree` assignment (load-generation guard).
    return new MeshBVH(geometry, options?.indirect ? { indirect: true } : undefined);
  }
}

/** A geometry the copy-for-transfer path can reproduce: plain (non-interleaved)
 *  position attribute and, if indexed, a plain index. */
function hasPlainPositionAndIndex(geometry: BufferGeometry): boolean {
  const pos = geometry.getAttribute('position');
  if (!pos || (pos as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute) return false;
  const index = geometry.index;
  if (index && (index as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute) return false;
  return true;
}

/** A throwaway geometry whose position/index arrays are PRIVATE copies, so the
 *  worker can take their buffers without touching the source geometry. Only
 *  what `MeshBVH` reads is copied (position + index + groups). */
function copyForTransfer(geometry: BufferGeometry): BufferGeometry {
  const out = new BufferGeometry();
  const pos = geometry.getAttribute('position');
  out.setAttribute('position', new BufferAttribute(pos.array.slice(), pos.itemSize, pos.normalized));
  const index = geometry.index;
  if (index) out.setIndex(new BufferAttribute(index.array.slice(), index.itemSize, index.normalized));
  for (const g of geometry.groups) out.addGroup(g.start, g.count, g.materialIndex);
  return out;
}

/** Inline-only port — used by tests and available as an explicit fallback.
 *  Same budget-yield behavior as the default port's inline path, never
 *  touches `Worker`. */
export function createInlineBVHPort(): BVHBuildPort {
  return new DefaultBVHPort(true);
}

/**
 * Create a BVH build port.
 *
 * @param factory  Test seam — when provided, the factory result is returned
 *                 instead of the default worker/inline port (tests can inject
 *                 a mock port here to bypass real worker setup).
 */
export function createBVHPort(factory?: () => BVHBuildPort): BVHBuildPort {
  if (factory) return factory();
  return new DefaultBVHPort();
}
