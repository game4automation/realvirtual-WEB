// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Public collision port (plan-2517, Phase 1; bake-picking rule 15 amendment,
 * 2026-11-26). Only contracts, ownership and dispatch live here. The provider
 * owns its copies; baked geometry and pick arrays remain read-only. Without a
 * provider the existing TS function receives the original operands and scratch.
 */
import { ensureFeatureIfDeclared } from '../rv-feature-loader';
import { readLocalStorage } from '../rv-safe-storage';
import { setRenderIdleHook } from '../rv-render-idle-hooks';
import { partsOverlap, type NarrowCounters, type NarrowPart, type NarrowWitness } from './rv-collision-narrowphase';
import type { BufferGeometry, Mesh } from 'three';
import type { GapResult } from '../../plugins/mcp-bridge/rv-mesh-gap';

export const COLLISION_KERNEL_ABI_VERSION = 2;

/** Geometry is borrowed; each matrix is a snapshot captured inside withPose. */
export interface GapGeometrySource {
  readonly mesh: Mesh;
  readonly start: number;
  readonly count: number;
}
export interface GapKernelSource { readonly part: number; readonly world: Float64Array }
export interface GapKernelTarget {
  readonly sources: readonly (GapGeometrySource & { readonly world: Float64Array })[];
  readonly triangles: number;
}
/** Raw ABI v2 values, in world metres. Containment names the contained operand. */
export interface GapKernelResult {
  readonly distance: number;
  readonly closestA: readonly [number, number, number];
  readonly closestB: readonly [number, number, number];
  readonly srcA: number; readonly triA: number; readonly srcB: number; readonly triB: number;
  readonly overlap: boolean;
  readonly containedAinB: boolean;
  readonly containedBinA: boolean;
}

/** Narrow host seam; importing this port never imports the viewer at runtime. */
export type CollisionKernelViewer = NonNullable<Parameters<typeof ensureFeatureIfDeclared>[0]>
  & { readonly isSimulationPaused?: boolean };

/** Ownership identity, allocated once per manager / probe pool / gap viewer. */
export interface CollisionKernelScope { readonly label: string }

/** Provider-owned memory and cumulative geometry-build time in milliseconds.
 * cachedBytes is the kernel-estimated reclaimable storage, including an upload
 * only when all its parts are unowned. evictions counts LRU part removals.
 */
export interface CollisionKernelStats {
  parts: number; bytes: number; buildMs: number;
  cachedParts: number; cachedBytes: number; evictions: number;
  /** Phase 6 memory budget and time-sliced builds (optional for older providers).
   * usedBytes = booked live + build scratch + cache; committedBytes = WASM
   * memory size (never shrinks); longestMainThreadMs = longest synchronous
   * kernel admission/upload/build work of one collision tick, including idle
   * work and charged resident accounting (indivisible operations may overrun). */
  budgetSource?: 'auto' | 'setting' | 'dev-flag' | 'code'; deviceMemoryGB?: number | null;
  budgetBytes?: number; usedBytes?: number; committedBytes?: number; cacheBytes?: number;
  declines?: number; declinesByReason?: Readonly<Record<string, number>>;
  pendingBuilds?: number; budgetExhausted?: boolean; longestMainThreadMs?: number;
}

/** acquirePart results besides a positive ready handle (plan-2517 Phase 6).
 * DECLINED = declined-permanent (geometry, rebuild rate, allocation failure; cached).
 * PENDING = a build job runs; asked again in the next query epoch.
 * DECLINED_BUDGET = no room now; asked again once the provider freed bytes. */
export const KERNEL_PART_DECLINED = 0;
export const KERNEL_PART_PENDING = -1;
export const KERNEL_PART_DECLINED_BUDGET = -2;

/**
 * F10: TS supplies candidates in their existing order (roles stay in TS).
 * Matrices are column-major f64, two consecutive 16-element matrices per pair;
 * tolerances are world metres, reference scales are optional per pair.
 * `out` receives 1/0/<0 per pair. `first-hit` stops at the first 1 and returns
 * its index, or -1; `all` fills every result and returns the first hit index.
 * Phase 1 never dispatches batches. Gap has a separate source-set contract.
 */
export interface CollisionKernelBatch {
  readonly pairs: Uint32Array;
  readonly matrices: Float64Array;
  readonly margin: number;
  readonly eps: number;
  readonly toleranceReferences?: Float64Array;
  readonly mode: 'first-hit' | 'all';
}

/**
 * Optional commercial implementation; no collision mathematics in this port.
 * Handles are positive integers, 0 declines a part (budget / unsupported data).
 * Repeated acquisitions may return a shared handle: the PORT owns references,
 * and calls releaseHandle exactly once after its last owning scope releases.
 * releaseHandle means no port scope owns the handle. The provider may keep it
 * as an evictable LRU entry; reacquisition must protect it before returning.
 * The provider validates geometry versions (F5) and frees only its own memory.
 * Asset-dispose binding and geometry-version validation are provider duties in
 * Phase 2; stale handles must decline with a negative overlap result.
 */
export interface CollisionKernelProvider {
  readonly abiVersion: number;
  /** Opt in to acquisition of slow readers; provider validates mesh/attribute
   * identity and decodes supported layouts without changing TS fallback. */
  readonly supportsPositionReaders?: boolean;
  /** Positive handle, or KERNEL_PART_DECLINED / _PENDING / _DECLINED_BUDGET. */
  acquirePart(scope: CollisionKernelScope, part: NarrowPart): number;
  acquireGapPart?(scope: CollisionKernelScope, source: GapGeometrySource): number;
  /** Must tolerate stale handles, including an asset disposed with live scopes. */
  releaseHandle(handle: number): void;
  /** Drop this scope's claim on a pending build (one part, or every claim when
   * part is null). The last claim gone cancels the job and frees its reservation. */
  releasePending?(scope: CollisionKernelScope, part: NarrowPart | null): void;
  /** Cheap pending jobs/uploads/demand check, without scanning residents or ageing.
   * Optional for older providers; queried only before host-owned idle epochs. */
  hasPendingWork?(): boolean;
  /** Collision tick seam: the outermost query begins/ends. Pending builds advance
   * inside beginTick within the shared per-tick time budget. endTick receives
   * activity for every query, including box rejection before acquisition.
   * Idle work requires no query AND a paused host or an explicit idle epoch. */
  beginTick?(): void;
  endTick?(hasQuery?: boolean, simulationPaused?: boolean, idleEpoch?: boolean): void;
  /** Increments whenever the provider freed bytes; a budget decline retries only then. */
  readonly budgetEpoch?: number;
  readonly budgetBytes?: number;
  /** Purge unowned cache entries used by a gap scope, or all on fail/reset. */
  clearCache?(scope?: CollisionKernelScope): void;
  /**
   * 1 hit, 0 clear, negative = answer this pair through TS. Never mutate inputs.
   * All geometry/transform/tolerance semantics, including non-finite inputs,
   * must match partsOverlap (F3); counters/witness are deliberately not exposed.
   */
  overlap(ha: number, hb: number, worldA: Float64Array, worldB: Float64Array,
    margin: number, eps: number, toleranceReference?: number): number;
  overlapBatch?(batch: CollisionKernelBatch, out: Int32Array): number;
  gap?(sourcesA: readonly GapKernelSource[], sourcesB: readonly GapKernelSource[]): GapKernelResult | null;
  stats(): CollisionKernelStats;
}

class KernelScope implements CollisionKernelScope {
  constructor(readonly label: string) {}
  readonly parts = new Map<NarrowPart, number>();
  /** Non-ready entries only: query epoch and budget epoch of the last answer. */
  readonly retry = new Map<NarrowPart, { epoch: number; budget: number; budgetBytes?: number }>();
  readonly gapSources = new Map<Mesh, Map<string, { geometry: BufferGeometry; handle: number }>>();
  /** Part aliases within this scope; global references count scopes only. */
  readonly handles = new Map<number, number>();
}

const scopes = new Set<KernelScope>();
const viewerGapScopes = new WeakMap<CollisionKernelViewer, KernelScope>();
const references = new Map<number, number>();
const warned = new Set<string>();
let viewers = new WeakMap<CollisionKernelViewer, { disabled: boolean; requested: boolean }>();
let fallbacks = 0;
let fallbackReason = '';
let queryDepth = 0;
let queryProvider: CollisionKernelProvider | null = null;
let disabledQueryDepth = 0;
/** F6 snapshot counter: one epoch per outermost beginKernelQuery. */
let queryEpoch = 0;
let tickProvider: CollisionKernelProvider | null = null;
let tickHasQuery = false;
let tickIdleEpoch = false;
let tickViewer: CollisionKernelViewer | null = null;
/** Shared provider: all viewers in one animation frame share one idle allowance. */
let lastIdleFrameStamp: number | undefined;

function warnOnce(reason: string): void {
  if (warned.has(reason)) return;
  warned.add(reason);
  console.warn(`[collision-kernel] ${reason}; using TypeScript collision detection.`);
}

function fallback(reason: string): void {
  fallbacks++;
  fallbackReason = reason;
  warnOnce(reason);
}

/** Clear mappings before calling external code, including after a trap. */
function invalidateHandles(provider: CollisionKernelProvider | null): void {
  const claimed = Array.from(scopes);
  for (const scope of scopes) { scope.parts.clear(); scope.retry.clear(); scope.gapSources.clear(); scope.handles.clear(); }
  scopes.clear();
  tickProvider = null; tickViewer = null;
  // Pending builds are claims without a handle: cancel them too (plugins 4).
  if (provider?.releasePending) for (const scope of claimed) {
    try { provider.releasePending(scope, null); }
    catch { warnOnce('pending release failed'); }
  }
  // Detach before invoking provider code so a throwing/reentrant release cannot
  // leave live mappings. Failure cleanup is best effort on a trapped instance.
  const handles = Array.from(references.keys());
  references.clear();
  if (provider) for (const handle of handles) {
    try { provider.releaseHandle(handle); }
    catch { warnOnce('handle release failed'); }
  }
  try { provider?.clearCache?.(); }
  catch { warnOnce('cache release failed'); }
}

class CollisionKernelRegistry {
  private _provider: CollisionKernelProvider | null = null;
  private _state: 'idle' | 'pending' | 'ready' | 'failed' = 'idle';
  private _detail = '';
  private replacement: CollisionKernelProvider | null = null;
  get provider(): CollisionKernelProvider | null { return this._provider; }
  get state(): 'idle' | 'pending' | 'ready' | 'failed' { return this._state; }
  get failureDetail(): string { return this._detail; }

  /** Loading never gates a collision query or a model load. */
  expect(): void { if (this._state === 'idle') this._state = 'pending'; }

  /** Failure is sticky for the session. Replacing a live provider is refused. */
  register(provider: CollisionKernelProvider): void {
    if (this._state === 'failed' || this._provider === provider) return;
    if (this.replacement && this.replacement !== provider) return;
    if (this._provider) { this.fail('provider replaced during session'); return; }
    if (provider.abiVersion !== COLLISION_KERNEL_ABI_VERSION) { this.fail('ABI mismatch'); return; }
    this._provider = provider;
    this._state = 'ready';
    this._detail = '';
    if (!this.replacement) fallbackReason = '';
    this.replacement = null;
  }

  /** Approved next-load budget replacement. Release old ownership, preserve
   * session diagnostics, and publish next only when its asynchronous load registers.
   * Failed sessions remain sticky; reset is the full-session teardown seam. */
  replaceProvider(next: CollisionKernelProvider): boolean {
    if (this._state === 'failed') return false;
    if (next.abiVersion !== COLLISION_KERNEL_ABI_VERSION) { this.fail('ABI mismatch'); return false; }
    const previous = this._provider;
    this._provider = null;
    queryProvider = null;
    this.replacement = next;
    this._state = 'pending';
    invalidateHandles(previous);
    return true;
  }

  /** Invalidate EVERY scope and permanently select TS, even inside a snapshot. */
  fail(detail: string): void {
    const provider = this._provider;
    this._provider = null;
    this.replacement = null;
    queryProvider = null;
    this._state = 'failed';
    this._detail = detail;
    invalidateHandles(provider);
    warnOnce(detail);
  }

  /** Explicit full-session teardown / test seam, never a model-load retry. */
  reset(): void {
    const provider = this._provider;
    this._provider = null;
    this.replacement = null;
    queryProvider = null;
    this._state = 'idle';
    this._detail = '';
    invalidateHandles(provider);
    fallbacks = 0;
    fallbackReason = '';
    warned.clear();
    viewers = new WeakMap();
    lastIdleFrameStamp = undefined;
  }
}

export const collisionKernelRegistry = new CollisionKernelRegistry();

/** No global strong ownership until a scope actually acquires a part. */
export function createKernelScope(label: string): CollisionKernelScope { return new KernelScope(label); }

/** One cache identity for a viewer's gap queries. clearModel emits model-cleared also
 * before every replacement load and during viewer.dispose(). The listener
 * captures only the scope; neither this WeakMap nor the callback roots a viewer.
 */
export function gapKernelScope(viewer: CollisionKernelViewer & {
  on?: (event: 'model-cleared', listener: () => void) => unknown;
}): CollisionKernelScope {
  let scope = viewerGapScopes.get(viewer);
  if (!scope) {
    scope = new KernelScope('web_check_gap');
    viewerGapScopes.set(viewer, scope);
    const owned = scope;
    viewer.on?.('model-cleared', () => {
      releaseScope(owned);
      try { collisionKernelRegistry.provider?.clearCache?.(owned); }
      catch (error) { collisionKernelRegistry.fail(`clearCache: ${String(error)}`); }
    });
  }
  return scope;
}

/** Drop one owner's references. The emptied scope can be reused after rebuild. */
export function releaseScope(scope: CollisionKernelScope): void {
  const owned = scope as KernelScope;
  const provider = collisionKernelRegistry.provider;
  scopes.delete(owned);
  owned.parts.clear();
  owned.retry.clear();
  owned.gapSources.clear();
  // Report the scope even without a positive handle: its pending builds lose this owner.
  if (provider?.releasePending) {
    try { provider.releasePending(owned, null); }
    catch (error) {
      owned.handles.clear();
      fallbacks++;
      collisionKernelRegistry.fail(`releasePending: ${String(error)}`);
      return;
    }
  }
  for (const handle of owned.handles.keys()) {
    const remaining = (references.get(handle) ?? 1) - 1;
    if (remaining > 0) references.set(handle, remaining);
    else {
      references.delete(handle);
      try { provider?.releaseHandle(handle); }
      catch (error) {
        owned.handles.clear();
        fallbacks++;
        collisionKernelRegistry.fail(`releaseHandle: ${String(error)}`);
        return;
      }
    }
  }
  owned.handles.clear();
}

/**
 * Release only these parts, preserving every other cached part and scope.
 * Aliased parts sharing a handle keep it alive until the scope's last alias is
 * removed; the provider receives releaseHandle after its last owner is gone.
 * No temporary containers are allocated; only the supplied iterable is walked.
 */
export function releaseParts(scope: CollisionKernelScope, parts: Iterable<NarrowPart>): void {
  const owned = scope as KernelScope;
  const provider = collisionKernelRegistry.provider;
  try {
    for (const part of parts) releasePart(owned, part, provider);
  } catch (error) {
    fallbacks++;
    collisionKernelRegistry.fail(`releaseHandle: ${String(error)}`);
  }
}

/** Single-part release also serves stale pairs without a temporary iterable. */
function releasePart(owned: KernelScope, part: NarrowPart, provider: CollisionKernelProvider | null): void {
  const handle = owned.parts.get(part);
  if (handle === undefined) return;
  owned.parts.delete(part);
  owned.retry.delete(part);
  if (owned.parts.size === 0 && owned.gapSources.size === 0) scopes.delete(owned);
  if (handle === KERNEL_PART_PENDING) provider?.releasePending?.(owned, part);
  releaseOwnedHandle(owned, handle, provider);
}

function releaseOwnedHandle(owned: KernelScope, handle: number, provider: CollisionKernelProvider | null): void {
  if (handle <= 0) return;
  const aliases = (owned.handles.get(handle) ?? 1) - 1;
  if (aliases > 0) { owned.handles.set(handle, aliases); return; }
  owned.handles.delete(handle);
  const remaining = (references.get(handle) ?? 1) - 1;
  if (remaining > 0) references.set(handle, remaining);
  else {
    references.delete(handle);
    provider?.releaseHandle(handle);
  }
}

function releaseGapSource(owned: KernelScope, source: GapGeometrySource, provider: CollisionKernelProvider): void {
  const entries = owned.gapSources.get(source.mesh);
  const key = `${source.start}:${source.count}`;
  const entry = entries?.get(key);
  if (!entry) return;
  entries!.delete(key);
  if (entries!.size === 0) owned.gapSources.delete(source.mesh);
  if (owned.parts.size === 0 && owned.gapSources.size === 0) scopes.delete(owned);
  releaseOwnedHandle(owned, entry.handle, provider);
}

function viewerState(viewer: CollisionKernelViewer): { disabled: boolean; requested: boolean } {
  let state = viewers.get(viewer);
  if (!state) {
    const disabled = readLocalStorage('rv.collision.wasm') === '0';
    state = { disabled, requested: false };
    viewers.set(viewer, state);
  }
  return state;
}

/** F6: nested queries share the outer snapshot; a disabled viewer always uses TS. Warm calls allocate nothing. */
export function beginKernelQuery(viewer?: CollisionKernelViewer | null): void {
  beginKernelEpoch(viewer, true);
}

/** Host-owned paused frame: optional provider dispatch only, no activation or loop.
 * Render hosts pass the shared animation-frame timestamp to bound the global idle
 * allowance. Explicit non-frame epochs (e.g. settlement) may omit the stamp. */
export function runKernelIdleEpoch(viewer: CollisionKernelViewer, frameStamp?: number): void {
  const provider = collisionKernelRegistry.provider;
  if (queryDepth > 0 || !provider?.beginTick || viewer.isSimulationPaused !== true || viewerState(viewer).disabled) return;
  const stamped = frameStamp !== undefined && Number.isFinite(frameStamp);
  if (stamped && frameStamp === lastIdleFrameStamp) return;
  try { if (provider.hasPendingWork?.() === false) return; }
  catch (error) { fallbacks++; collisionKernelRegistry.fail(`hasPendingWork: ${String(error)}`); return; }
  // Claim before external tick code; empty/disabled hosts do not consume a frame.
  if (stamped) lastIdleFrameStamp = frameStamp;
  beginKernelEpoch(viewer, false);
  try { /* Pending work belongs to the provider tick seams. */ }
  finally { endKernelQuery(); }
}

// Loaded with the collision manager, never by render startup. Keep this module's
// callback for its lifetime; it captures no provider/host and is inert without a provider.
setRenderIdleHook(runKernelIdleEpoch);

function beginKernelEpoch(viewer: CollisionKernelViewer | null | undefined, hasQuery: boolean): void {
  // A nested production query makes an explicit idle epoch active as well.
  if (hasQuery) tickHasQuery = true;
  const disabled = viewer ? viewerState(viewer).disabled : false;
  if (queryDepth++ === 0) {
    queryProvider = disabled ? null : collisionKernelRegistry.provider;
    queryEpoch++;
    tickHasQuery = hasQuery; tickIdleEpoch = !hasQuery; tickViewer = viewer ?? null;
    // Phase 6: the outermost query is the collision tick; pending builds advance
    // here within the provider's shared time budget, never in the load path.
    tickProvider = queryProvider?.beginTick ? queryProvider : null;
    if (tickProvider) {
      try { tickProvider.beginTick!(); }
      catch (error) {
        tickProvider = null;
        fallbacks++;
        collisionKernelRegistry.fail(`beginTick: ${String(error)}`);
      }
    }
  } else if (disabled && disabledQueryDepth === 0) disabledQueryDepth = queryDepth;
}

/** Always pair with beginKernelQuery in finally, including early returns. */
export function endKernelQuery(): void {
  if (disabledQueryDepth === queryDepth) disabledQueryDepth = 0;
  if (queryDepth > 0 && --queryDepth === 0) {
    queryProvider = null;
    const provider = tickProvider, host = tickViewer, hasQuery = tickHasQuery, idleEpoch = tickIdleEpoch;
    tickProvider = null; tickViewer = null;
    if (provider && collisionKernelRegistry.provider === provider) {
      try { provider.endTick?.(hasQuery, host?.isSimulationPaused === true, idleEpoch); }
      catch (error) { fallbacks++; collisionKernelRegistry.fail(`endTick: ${String(error)}`); }
    }
  }
}

/** Lazy demand only; read the dev flag once and attempt activation once per viewer. */
export function requestCollisionKernel(viewer: CollisionKernelViewer | null | undefined, reason: string): void {
  if (!viewer) return;
  const state = viewerState(viewer);
  if (state.disabled) { warnOnce('disabled by rv.collision.wasm'); return; }
  if (state.requested) return;
  state.requested = true;
  if (collisionKernelRegistry.state === 'failed') return;
  try {
    if (typeof viewer.features?.isDeclared === 'function' && viewer.features.isDeclared('collision-kernel')) collisionKernelRegistry.expect();
    else { fallbackReason = 'feature not declared'; warnOnce(fallbackReason); }
    void ensureFeatureIfDeclared(viewer, 'collision-kernel', `command:${reason}`).catch((error: unknown) => {
      fallbacks++;
      collisionKernelRegistry.fail(`feature activation: ${String(error)}`);
    });
  } catch (error) {
    fallbacks++;
    collisionKernelRegistry.fail(`feature activation: ${String(error)}`);
  }
}

function acquire(provider: CollisionKernelProvider, scope: KernelScope, part: NarrowPart): number {
  if (queryDepth > 0) tickHasQuery = true;
  const cached = scope.parts.get(part);
  if (cached !== undefined) {
    // Ready handles and permanent declines stay cached (warm path: one lookup).
    if (cached >= 0) return cached;
    // Pending / budget: ask again in the next query epoch (F6 snapshot); a
    // budget decline only once the provider has freed bytes since.
    const stamp = scope.retry.get(part)!;
    if (queryDepth > 0 && stamp.epoch === queryEpoch) return cached;
    if (cached === KERNEL_PART_DECLINED_BUDGET && stamp.budget === (provider.budgetEpoch ?? 0) && stamp.budgetBytes === provider.budgetBytes) return cached;
  }
  const handle = provider.acquirePart(scope, part);
  if (!Number.isInteger(handle) || handle < KERNEL_PART_DECLINED_BUDGET) throw new Error('invalid part handle');
  scope.parts.set(part, handle);
  scopes.add(scope);
  if (handle < 0) {
    const stamp = scope.retry.get(part);
    if (stamp) { stamp.epoch = queryEpoch; stamp.budget = provider.budgetEpoch ?? 0; stamp.budgetBytes = provider.budgetBytes; }
    else scope.retry.set(part, { epoch: queryEpoch, budget: provider.budgetEpoch ?? 0, budgetBytes: provider.budgetBytes });
  } else if (cached !== undefined) scope.retry.delete(part);
  if (handle > 0) {
    const aliases = scope.handles.get(handle) ?? 0;
    scope.handles.set(handle, aliases + 1);
    if (aliases === 0) references.set(handle, (references.get(handle) ?? 0) + 1);
  }
  return handle;
}

/**
 * Same semantics as partsOverlap. The first branch directly forwards every
 * argument with no cache lookup or allocation. Provider hits leave counters and
 * witness untouched: these are speed hints only (F3), never semantic results.
 * Ready handles and permanent declines are cached once per part/scope; pending
 * and budget answers are states that retry per epoch (Phase 6). A pair with a
 * non-ready side answers through TS.
 */
export function overlapParts(scope: CollisionKernelScope, a: NarrowPart, b: NarrowPart,
  margin: number, eps: number, counters: NarrowCounters, witness: NarrowWitness | null = null,
  toleranceReference?: number): boolean {
  if (queryDepth > 0) tickHasQuery = true;
  const provider = queryDepth > 0 ? (disabledQueryDepth > 0 ? null : queryProvider) : collisionKernelRegistry.provider;
  if (!provider) return partsOverlap(a, b, margin, eps, counters, witness, toleranceReference);
  try {
    if ((a.position === null || b.position === null) && !provider.supportsPositionReaders) fallback('unsupported position reader');
    else {
      const ha = acquire(provider, scope as KernelScope, a);
      // A pending A still starts B's build, so both sides become ready together.
      const hb = ha > 0 || ha === KERNEL_PART_PENDING ? acquire(provider, scope as KernelScope, b) : 0;
      if (ha > 0 && hb > 0) {
        const result = provider.overlap(ha, hb, a.world, b.world, margin, eps, toleranceReference);
        if (result === 0 || result === 1) return result === 1;
        if (result < 0) {
          // F5: retry acquisition next time, retaining other scopes' owners.
          // The current pair still falls through to TS; declines stay cached.
          releasePart(scope as KernelScope, a, provider);
          releasePart(scope as KernelScope, b, provider);
        }
        fallback(`overlap status ${result}`);
      } else if (ha === KERNEL_PART_PENDING || hb === KERNEL_PART_PENDING) fallbacks++; // normal while building: no warning
      else fallback('part declined'); // detailed categories remain in declinesByReason
    }
  } catch (error) {
    fallbacks++;
    collisionKernelRegistry.fail(`provider: ${String(error)}`);
  }
  return partsOverlap(a, b, margin, eps, counters, witness, toleranceReference);
}

/** F6/F11: snapshot before demand, including synchronous feature registration.
 * null selects the unchanged TS gap implementation. Each query releases its
 * owners into the provider's LRU cache; model-cleared purges that viewer's cache.
 * Matrices are captured inside withPose.
 */
export function measureGapViaKernel(viewer: CollisionKernelViewer | null | undefined,
  scope: CollisionKernelScope, targetA: GapKernelTarget, targetB: GapKernelTarget,
  toleranceMm: number): GapResult | null {
  beginKernelQuery(viewer);
  tickHasQuery = true;
  try {
    requestCollisionKernel(viewer, 'web_check_gap');
    const provider = disabledQueryDepth > 0 ? null : queryProvider;
    if (!provider?.gap || !provider.acquireGapPart) return null;
    if (targetA.triangles + targetB.triangles > 200_000) return null;
    const owned = scope as KernelScope;
    const sources = (target: GapKernelTarget): GapKernelSource[] | null => {
      const result: GapKernelSource[] = [];
      for (const source of target.sources) {
        let entries = owned.gapSources.get(source.mesh);
        const key = `${source.start}:${source.count}`;
        let entry = entries?.get(key);
        if (entry && entry.geometry !== source.mesh.geometry) {
          releaseGapSource(owned, source, provider);
          fallback('gap geometry replaced'); return null;
        }
        if (!entry) {
          const handle = provider.acquireGapPart!(scope, source);
          // Pending/budget answers are never cached for gap: the scope ends with this query.
          if (!Number.isInteger(handle) || handle < 0) { fallback('gap part declined'); return null; }
          if (!entries) { entries = new Map(); owned.gapSources.set(source.mesh, entries); }
          entry = { geometry: source.mesh.geometry, handle };
          entries.set(key, entry); scopes.add(owned);
          if (handle > 0) {
            const aliases = owned.handles.get(handle) ?? 0;
            owned.handles.set(handle, aliases + 1);
            if (aliases === 0) references.set(handle, (references.get(handle) ?? 0) + 1);
          }
        }
        const handle = entry.handle;
        if (handle === 0) { fallback('gap part declined'); return null; }
        result.push({ part: handle, world: source.world });
      }
      return result;
    };
    const a = sources(targetA);
    const b = a && sources(targetB);
    if (!a || !b) return null;
    const r = provider.gap(a, b);
    if (!r || typeof r !== 'object') {
      // F5/F9: drop only this query's source aliases, preserving unrelated
      // targets and other scopes. Retry fresh acquisition on the next query.
      for (const source of targetA.sources) releaseGapSource(owned, source, provider);
      for (const source of targetB.sources) releaseGapSource(owned, source, provider);
      fallback('gap declined'); return null;
    }
    if (r.overlap) return {
      gapMm: 0, contact: true, overlap: true,
      contained: r.containedAinB || r.containedBinA,
      ...(r.containedBinA ? { containedIn: 'b' as const } : r.containedAinB ? { containedIn: 'a' as const } : {}),
      toleranceMm,
    };
    const r3 = (n: number): number => Math.round(n * 1000) / 1000;
    const mm = (p: readonly [number, number, number]): [number, number, number] =>
      [r3(p[0] * 1000), r3(p[1] * 1000), r3(p[2] * 1000)];
    const gapMm = r3(r.distance * 1000);
    return { gapMm, contact: gapMm <= toleranceMm, overlap: false, contained: false,
      toleranceMm, closestA: mm(r.closestA), closestB: mm(r.closestB) };
  } catch (error) {
    fallbacks++;
    collisionKernelRegistry.fail(`gap provider: ${String(error)}`);
    return null;
  } finally {
    try { releaseScope(scope); }
    finally { endKernelQuery(); }
  }
}

/** Read-only diagnostics: never requests/activates a feature (commands-mcp 5/7). */
export function collisionKernelStatus(viewer?: CollisionKernelViewer | null):
  Required<CollisionKernelStats> & { mode: 'rust' | 'ts'; reason: string; fallbacks: number } {
  const disabled = viewer ? viewerState(viewer).disabled : false;
  let provider = collisionKernelRegistry.provider;
  let stats: CollisionKernelStats | null = null;
  if (provider) {
    try { stats = provider.stats(); }
    catch (error) {
      fallbacks++;
      collisionKernelRegistry.fail(`stats: ${String(error)}`);
      provider = null;
    }
  }
  return {
    mode: provider && !disabled ? 'rust' : 'ts',
    reason: disabled ? 'disabled by rv.collision.wasm' : collisionKernelRegistry.failureDetail
      || fallbackReason || (provider ? 'ready' : collisionKernelRegistry.state === 'pending' ? 'loading' : 'not-registered'),
    parts: stats?.parts ?? 0, bytes: stats?.bytes ?? 0, buildMs: stats?.buildMs ?? 0,
    cachedParts: stats?.cachedParts ?? 0, cachedBytes: stats?.cachedBytes ?? 0,
    evictions: stats?.evictions ?? 0, fallbacks,
    budgetSource: stats?.budgetSource ?? 'auto', deviceMemoryGB: stats?.deviceMemoryGB ?? null,
    budgetBytes: stats?.budgetBytes ?? 0, usedBytes: stats?.usedBytes ?? 0,
    committedBytes: stats?.committedBytes ?? 0, cacheBytes: stats?.cacheBytes ?? 0,
    declines: stats?.declines ?? 0, declinesByReason: { ...(stats?.declinesByReason ?? {}) },
    pendingBuilds: stats?.pendingBuilds ?? 0, budgetExhausted: stats?.budgetExhausted ?? false,
    longestMainThreadMs: stats?.longestMainThreadMs ?? 0,
  };
}
