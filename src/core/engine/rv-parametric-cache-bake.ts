// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The parametric variant path of {@link ModelCache} (plan-650 Phase 5, plan-2362), loaded on
 * demand so the boot path does not carry it. ModelCache hands over the few internals this path
 * needs ({@link ParametricCacheInternals}); the rules are unchanged:
 *
 * - Decode a tree of its own (never the shared master — parallel variants must not share a
 *   throwaway tree), resolve the family inputs, and bake the variant under
 *   `<bakedKey>#param:<variantHash>` — or hand back the base bake when every family is at its
 *   baked values. Epoch = the BASE key's: an invalidation while the generator runs discards it.
 * - plan-2362 R2-2: the executor feature is activated and standstill + consent are asked before
 *   any generator run. A generation failure reports a Problem and shows the BASE bake, unaliased
 *   (a later retry generates again); a bake failure stays a load error (bake-picking 3).
 */
import type { Group, Object3D } from 'three';
import type { BakedAsset } from './rv-bake-chunk';
import type { ParametricBakeResult } from './rv-native-placement-fallback';
import { nativeConsentFailure } from '../project/rv-native-consent-protocol';
import { PARAMETRIC_COMPONENT_TYPE, canonicalRequestKey, type ParametricRequest } from './rv-parametric-component';
import type { ByteOrigin } from './rv-script-trust';
import { checkParametricRequest, type ParametricRunOptions } from './rv-parametric-request';
import { BakeAbortedError } from './rv-bake-pipeline';
import { isDerivedKeyOf, PARAMETRIC_VARIANTS_PER_ASSET, PARAMETRIC_VARIANT_BUDGET, PARAMETRIC_VARIANT_BYTE_BUDGET, ParametricVariantBudgetError, type AcquireFn } from './rv-model-cache';
import { bakedAssetGeometryBytes, variantFingerprint } from './rv-parametric-variant-budget';
import type { ModelCacheUberOptions } from './rv-model-cache-options';
import {
  activateParametricFeatures, bakeParametricVariant, clearParametricGenerationProblem,
  disposeParametricTree, parametricFallback, resolveParametricVariant,
} from './rv-parametric-variant';

/** The ModelCache internals of the parametric path (private fields, reached by this module only). */
export interface ParametricCacheInternals {
  _epoch: Map<string, number>;
  _baked: Map<string, BakedAsset>;
  _bakedInflight: Map<string, Promise<BakedAsset>>;
  _paramAlias: Map<string, string>;
  _paramInflight: Map<string, Promise<ParametricBakeResult>>;
  _paramUse: Map<string, number>;
  _paramVariants: Map<string, { bytes: number; fingerprint?: string }>;
  _referenceClaims: Map<string, unknown>;
  _decodeMeta: WeakMap<object, { byteOrigin?: ByteOrigin }>;
  _paramStats: { generatorRuns: number; cacheHits: number; variantBakes: number };
  _uberOptions: {
    ensureComponentTypes?: (types: Iterable<string>) => Promise<void>;
    canRunParametricGenerator?: (family: Object3D, origin: ByteOrigin, opts?: ParametricRunOptions) => boolean | object | Promise<boolean | object>;
    parametricLimits?: ModelCacheUberOptions['parametricLimits'];
  };
  _decode(cacheKey: string, acquire: AcquireFn, opts: { cache: boolean }): Promise<Group>;
  _sharedBake(cacheKey: string, bakedKey: string, acquire: AcquireFn): Promise<BakedAsset>;
  _bakeTree(cacheKey: string, bakedKey: string, master: Group, epoch: number, isEpochCurrent: () => boolean, deferIntake?: boolean): Promise<BakedAsset>;
  _intake(bakedKey: string, asset: BakedAsset): BakedAsset;
  _touchVariant(key: string): void;
  _retireKey(key: string): void;
}

// Automatic placements in ONE opening share its cancellation lifetime and may
// join generation. A different opening or an explicit command never joins it.
const loadJobs = new WeakMap<ParametricCacheInternals, WeakMap<AbortSignal, Map<string, Promise<ParametricBakeResult>>>>();

// Count only jobs still in this cache's in-flight map. Invalidation drops the reservation too.
const reservations = new WeakMap<Promise<BakedAsset>, number>();
const baseSizes = new WeakMap<BakedAsset, number>();

function estimateBytes(c: ParametricCacheInternals, bakedKey: string, prefix: string): number {
  const base = c._baked.get(bakedKey);
  if (base) {
    const bytes = baseSizes.get(base) ?? bakedAssetGeometryBytes(base);
    baseSizes.set(base, bytes);
    return bytes;
  }
  let bytes = 0, count = 0;
  for (const [k, v] of c._paramVariants) if (k.startsWith(prefix)) { bytes += v.bytes; count++; }
  return count ? Math.ceil(bytes / count) : 0;
}

/**
 * Before admission, reserve one slot and its estimated bytes. After publication,
 * keep the new bake even if it alone overshoots by up to its own size. Never
 * evict a referenced asset. Prefer this asset's idle variants, then global LRU.
 */
function evictVariants(c: ParametricCacheInternals, cacheKey: string, estimate: number, keep?: string): void {
  const limits = c._uberOptions.parametricLimits;
  const budgetBytes = limits?.budgetBytes ?? PARAMETRIC_VARIANT_BYTE_BUDGET;
  const budget = limits?.budget ?? PARAMETRIC_VARIANT_BUDGET;
  const perAsset = limits?.perAsset ?? PARAMETRIC_VARIANTS_PER_ASSET;
  let used = 0, count = c._paramVariants.size, local = 0;
  const idle: string[] = [];
  for (const [k, v] of c._paramVariants) {
    used += v.bytes;
    if (isDerivedKeyOf(k, cacheKey)) local++;
    if (k !== keep && c._baked.get(k)?.instances === 0) idle.push(k);
  }
  for (const job of c._bakedInflight.values()) {
    const bytes = reservations.get(job);
    if (bytes !== undefined) { used += bytes; count++; }
  }
  const over = () => used + estimate > budgetBytes || (!keep && count >= budget);
  if (!over() && (!keep || local <= perAsset)) return;
  idle.sort((a, b) => Number(isDerivedKeyOf(b, cacheKey)) - Number(isDerivedKeyOf(a, cacheKey))
    || (c._paramUse.get(a) ?? 0) - (c._paramUse.get(b) ?? 0));
  for (const key of idle) {
    const same = isDerivedKeyOf(key, cacheKey);
    if (!over() && (!keep || local <= perAsset || !same)) break;
    used -= c._paramVariants.get(key)!.bytes;
    count--;
    if (same) local--;
    c._retireKey(key);
  }
  if (!keep && over()) throw new ParametricVariantBudgetError(used, budgetBytes, count, budget);
}

function liveVariant(c: ParametricCacheInternals, key: string): BakedAsset | undefined {
  const asset = c._baked.get(key);
  return asset && !asset.disposed && !asset.retired ? asset : undefined;
}

/** One intake per job, after the executor leases are attached and before any waiter resumes. */
function publishVariant(
  c: ParametricCacheInternals, cacheKey: string, prefix: string, key: string,
  asset: BakedAsset, inputHashes: ReadonlySet<string>,
): BakedAsset {
  let target = c._paramAlias.get(key) ?? key;
  let existing = liveVariant(c, target);
  if (!existing) {
    const bytes = bakedAssetGeometryBytes(asset);
    const fingerprint = variantFingerprint(asset, inputHashes);
    if (fingerprint !== undefined) {
      for (const [k, v] of c._paramVariants) {
        if (v.bytes !== bytes || v.fingerprint !== fingerprint || !k.startsWith(prefix)) continue;
        existing = liveVariant(c, k);
        if (existing) { target = k; c._paramAlias.set(key, k); break; }
      }
    }
    if (!existing) {
      c._intake(key, asset);
      if (c._baked.get(key) !== asset) return asset;
      c._paramVariants.set(key, { bytes, fingerprint });
      target = key;
    }
  }
  if (existing && existing !== asset) asset.dispose();
  c._touchVariant(target);
  evictVariants(c, cacheKey, 0, target);
  return existing ?? asset;
}

/**
 * The ONE resolution of a parametric request: request key → alias (warm) →
 * in-flight join → {@link bakeParametricRequest}. Two placements with the same
 * values share one job and one `BakedAsset`; values that normalize to the
 * baked default resolve to the BASE bake.
 */
export function sharedParametric(
  c: ParametricCacheInternals, infix: string, requestInfix: string, epoch: number,
  cacheKey: string, bakedKey: string, acquire: AcquireFn,
  requests: readonly ParametricRequest[],
  run?: ParametricRunOptions,
): Promise<ParametricBakeResult> {
  const reqKey = bakedKey + requestInfix + canonicalRequestKey(requests);
  const alias = c._paramAlias.get(reqKey);
  if (alias) {
    const hit = liveVariant(c, alias);
    if (hit) { c._touchVariant(alias); return Promise.resolve(hit); }
    c._paramAlias.delete(reqKey);
  }
  // Controlled jobs share finished assets, never another consumer's dialog/lifetime.
  if (run) {
    if (run.requestedByCommand || run.allowConsentDialog || !run.signal) {
      return bakeParametricRequest(c, infix, epoch, cacheKey, bakedKey, acquire, requests, reqKey, run);
    }
    let openings = loadJobs.get(c);
    if (!openings) { openings = new WeakMap(); loadJobs.set(c, openings); }
    let jobs = openings.get(run.signal);
    if (!jobs) { jobs = new Map(); openings.set(run.signal, jobs); }
    const key = `${epoch}:${reqKey}`;
    const existing = jobs.get(key);
    if (existing) return existing;
    const job = bakeParametricRequest(c, infix, epoch, cacheKey, bakedKey, acquire, requests, reqKey, run);
    jobs.set(key, job);
    const activeJobs = jobs;
    const settle = () => { if (activeJobs.get(key) === job) activeJobs.delete(key); };
    job.then(settle, settle);
    return job;
  }
  const existing = c._paramInflight.get(reqKey);
  if (existing) return existing;
  const job = bakeParametricRequest(c, infix, epoch, cacheKey, bakedKey, acquire, requests, reqKey);
  c._paramInflight.set(reqKey, job);
  const settle = (): void => {
    if (c._paramInflight.get(reqKey) === job) c._paramInflight.delete(reqKey);
  };
  job.then(settle, settle);
  return job;
}


let nextControlledBake = 0;
export async function bakeParametricRequest(
  c: ParametricCacheInternals, infix: string, epoch: number,
  cacheKey: string, bakedKey: string, acquire: AcquireFn,
  requests: readonly ParametricRequest[], reqKey: string,
  run?: ParametricRunOptions,
): Promise<ParametricBakeResult> {
  const isEpochCurrent = (): boolean => !run?.signal?.aborted && (c._epoch.get(cacheKey) ?? 0) === epoch;
  checkParametricRequest(run?.signal);
  const tree = await c._decode(cacheKey, acquire, { cache: false });
  let consumed = false;
  let baking = false;
  let featureFailed = false;
  try {
    if (!isEpochCurrent()) throw new BakeAbortedError(cacheKey);
    await activateParametricFeatures(c._uberOptions.ensureComponentTypes, (f) => { featureFailed = f; });
    const prepared = await resolveParametricVariant(tree, requests);
    if (!isEpochCurrent()) throw new BakeAbortedError(cacheKey);
    if (!prepared.variantHash) {
      const base = c._baked.get(bakedKey) ?? await c._sharedBake(cacheKey, bakedKey, acquire);
      if (c._baked.get(bakedKey) === base) c._paramAlias.set(reqKey, bakedKey);
      return base;
    }
    const prefix = bakedKey + infix;
    const requestedKey = prefix + prepared.variantHash;
    let variantKey = requestedKey;
    const claims = c._referenceClaims.get(bakedKey);
    const warmKey = c._paramAlias.get(requestedKey) ?? requestedKey;
    const warm = liveVariant(c, warmKey);
    if (warm) {
      c._paramAlias.set(reqKey, warmKey);
      c._touchVariant(warmKey);
      return warm;
    }
    let job = run ? undefined : c._bakedInflight.get(variantKey);
    if (!job) {
      // Separate consent lifetimes still count towards the shared variant budget.
      const jobKey = run ? `${variantKey}#request:${++nextControlledBake}` : variantKey;
      const estimate = estimateBytes(c, bakedKey, prefix);
      evictVariants(c, cacheKey, estimate);
      consumed = true;
      job = bakeParametricVariant({
        prepared, tree,
        gate: c._uberOptions.canRunParametricGenerator, run, origin: c._decodeMeta.get(tree)?.byteOrigin, isCurrent: isEpochCurrent,
        stats: c._paramStats, abort: () => new BakeAbortedError(cacheKey),
        bake: async (hash) => {
          variantKey = prefix + hash;
          if (claims) c._referenceClaims.set(variantKey, claims);
          return c._bakeTree(cacheKey, variantKey, tree, epoch, isEpochCurrent, true);
        },
      }).then(asset => {
        if (!isEpochCurrent()) {
          asset.dispose();
          checkParametricRequest(run?.signal);
          throw new BakeAbortedError(cacheKey);
        }
        reservations.delete(job!);
        const hashes = new Set(prepared.families.map(f => f.inputs.inputHash));
        const published = publishVariant(c, cacheKey, prefix, variantKey, asset, hashes);
        const target = c._paramAlias.get(variantKey) ?? variantKey;
        if (requestedKey !== target && c._baked.get(target) === published) c._paramAlias.set(requestedKey, target);
        return published;
      });
      reservations.set(job, estimate);
      c._bakedInflight.set(jobKey, job);
      const settle = (): void => {
        if (c._bakedInflight.get(jobKey) === job) c._bakedInflight.delete(jobKey);
      };
      job.then(settle, settle);
    }
    baking = true;
    const asset = await job;
    const target = c._paramAlias.get(requestedKey) ?? requestedKey;
    if (c._baked.get(target) === asset) c._paramAlias.set(reqKey, target);
    clearParametricGenerationProblem(cacheKey);
    return asset;
  } catch (e) {
    checkParametricRequest(run?.signal);
    if (!isEpochCurrent() || e instanceof BakeAbortedError || e instanceof ParametricVariantBudgetError) throw e;
    // Commands must report genuine generation failures, never accept a base fallback.
    if (run?.requestedByCommand && !nativeConsentFailure(e)) throw e;
    parametricFallback(e, baking, cacheKey);
    const base = c._baked.get(bakedKey);
    if (base) return nativeConsentFailure(e) ? { fallbackAsset: base, consentRequired: e } : base;
    // R2-2: the fallback BASE bake must not wait on the executor feature that just failed to load.
    const opts = c._uberOptions, ensure = opts.ensureComponentTypes;
    if (featureFailed && ensure) opts.ensureComponentTypes = (types) => ensure([...types].filter((t) => t !== PARAMETRIC_COMPONENT_TYPE));
    try {
      const fallbackAsset = await c._sharedBake(cacheKey, bakedKey, acquire);
      return nativeConsentFailure(e) ? { fallbackAsset, consentRequired: e } : fallbackAsset;
    }
    finally { if (featureFailed && ensure) opts.ensureComponentTypes = ensure; }
  } finally {
    // A tree that was not handed to the variant bake is ours to free.
    if (!consumed) disposeParametricTree(tree);
  }
}

/** plan-2362: retire a preview-owned asset (instance leases still protect it). */
export function retireBakedAsset(cache: object, asset: BakedAsset): void {
  const c = cache as ParametricCacheInternals;
  for (const [key, cached] of c._baked) if (cached === asset) c._retireKey(key);
}
