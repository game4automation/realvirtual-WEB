// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Group, Object3D } from 'three';
import type { RVUberMaterial } from './rv-uber-material';
import type { PickBuildPort } from './rv-pick-build-port';
import type { ByteOrigin } from './rv-script-trust';
import type { ParametricRunOptions } from './rv-parametric-request';

/** Shared with the Problems surface without importing the on-demand generator. */
export const PROBLEM_VARIANT_BUDGET = 'parametric-variant-budget';

/**
 * How the {@link ModelCache} reaches the session's uber material and renderer
 * kind (plan-752 Phase 2).
 *
 * Injected rather than imported: the cache is an engine module and must not
 * know `RVViewer`. The placement instancer passes `() => viewer.placementUberMaterial`, which
 * is null exactly when the loader itself skipped the uber bake (an authoring
 * load: editor / STEP inspection) — so the master skips it too (S4).
 */
export interface ModelCacheUberOptions {
  /** The receiving opening, captured before asynchronous byte work. */
  documentOpenId?: () => number | undefined;
  /** The session's shared uber material, or null to skip the master bake. */
  uber?: () => RVUberMaterial | null;
  /** Renderer kind, only consulted when {@link uber} returns null-ish and the
   *  bake has to mint its own (tests, embedders). */
  isWebGPU?: () => boolean;
  /** Pick-structure build port for the chunk bake (plan-756). Test seam —
   *  `createPickBuildPort({ createWorker: () => null })`; default: the ONE shared
   *  worker pool, so a suite stays worker-free. */
  pickPort?: () => PickBuildPort | undefined;
  /** Runs ONCE on the master before `bake()` — default: the naming-convention
   *  scan ({@link applyNamingScanToMaster}). Idempotent by contract. */
  prepareMaster?: (master: Group) => void;
  /** Activate component features after the naming scan, before prepare and bake. */
  ensureComponentTypes?: (types: Iterable<string>) => Promise<void>;
  /**
   * plan-757 Phase 2b (F10): apply the asset's OWN `<glb>.kin.json` sidecar to
   * the decoded master — the rule `loadGLB` applies per composed frame
   * (`applyFrameSidecars`): an UNSIGNED file gets its adjacent sidecar, a
   * signed file declares itself self-contained and gets none. Default true;
   * `false` = self-contained load (the loader's `loadKinematicsSidecar: false`).
   */
  loadKinematicsSidecar?: () => boolean;
  /**
   * plan-650 §2.6a: may a parametric generator run NOW? The viewer answers with the
   * standstill guard (`canRegenerate`). Default: allowed. A variant that needs a generator
   * run while this says no is refused (`ParametricDeferredError`), never generated.
   */
  canRunParametricGenerator?: (family: Object3D, origin: ByteOrigin, opts?: ParametricRunOptions) => boolean | object | Promise<boolean | object>; // object: a `Three` consent token (rv-parametric-native)
  /** Test seam for the per-asset LRU and the scene-wide count and byte limits. */
  parametricLimits?: { perAsset?: number; budget?: number; budgetBytes?: number };
}

