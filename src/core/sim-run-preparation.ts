// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SimEventFacade } from './sim-event-facade';

/**
 * Synchronous capabilities for one run; closed scopes reject further calls.
 * Owner removal closes the facade immediately. Resource teardown waits until
 * the outermost synchronous runner operation returns, including on failure.
 * Removal from an owner's own runner callback is deferred until that operation
 * ends; complete teardown is guaranteed at the latest when the run is released.
 * Whole-run release tears down immediately, including inside an operation.
 * An in-flight registration finishes before teardown; a replacement owner ID
 * has a new identity and cannot join this run.
 */
export interface SimRunPreparation {
  /** Registrations and progress holds are released automatically with this scope. */
  readonly events: SimEventFacade;
  /** Own a release; teardown runs releases once, in reverse order, isolating errors.
   *  A release supplied after scope closure runs immediately before the scope error. */
  own(release: () => void): void;
  /** Queue state reset after all ready owners have prepared, in owner-ID order. */
  resetState(fn: () => void): void;
  /** Queue feedback neutralization after all state resets. */
  neutralizeFeedback(fn: () => void): void;
  /** Queue this owner's input replay after all neutralization, before material starts. */
  replayInputs(fn: () => void): void;
}

/** Code may preload asynchronously; every fresh run prepares synchronously. */
export interface RunPreparation {
  /** Shared pending loads; failures are reported and retried on the next preloadAll. */
  preload?(): Promise<void>;
  /** Returning a thenable is an error. Reset, rebind and mode changes are forbidden here and in phases. */
  prepare(run: SimRunPreparation): void;
}

/** Registry identity and code readiness only; run resources belong to each runner. */
export interface PreparationEntry {
  /** The registered synchronous preparation. */
  readonly hook: RunPreparation;
  /** Code readiness persists across models, independently of run completeness. */
  readonly ready: boolean;
  /** Load code once on success; share pending work and retry failures. */
  load(): Promise<void>;
}

/**
 * Startup holder, shared before kernel creation. The registry is loaded at async
 * feature boundaries or synchronously by the already loaded DES runner. Pending
 * registrations are not code-ready until adopted, even without a preload hook.
 * Registration identity survives adoption; removal before adoption cannot revive
 * an owner. Neither this holder nor registry entries contain run resources.
 */
export interface RunHooks {
  /** Current unique owner IDs, including registrations made during a registry import. */
  readonly pending: Map<string, PendingPreparation>;
  /** Null until adoption; runners own their subscriptions and resource scopes. */
  registry: import('./rv-run-preparation-registry').RunPreparationRegistry | null;
}

/** One registration, retained across adoption without retaining a runner. */
export interface PendingPreparation {
  /** Synchronous preparation; preload failures are reported independently and retryable. */
  readonly hook: RunPreparation;
  /** Code-registration teardown, installed on adoption; never a run-resource release. */
  unregister?: () => void;
}

/**
 * Register a unique owner ID through PluginContext. Its idempotent handle also
 * runs automatically when the plugin is disabled or removed, releasing every
 * runner's scope. Preparation and its three phases reject reset/rebind/mode
 * reentry. Code readiness outlives models; incomplete participation lasts until
 * a fresh run and never holds cycle progress.
 */
export type RegisterRunPreparation = (id: string, hook: RunPreparation) => () => void;

/**
 * Runtime-host load seam: makes the discrete runner available (activates the
 * on-demand DES feature) and preloads run preparations. After either wait, only
 * a newer runtime request supersedes the switch; it commits on the current
 * kernel, as on origin/main. Direct kernel mode changes do not supersede it.
 * UI paths invalidate through the runtime before switching synchronously.
 * Failures reach the existing feature-error channel.
 */
export type EnsureDiscrete = () => Promise<void>;

/** The query is run state, never a waiting snapshot gate. */
declare module './sim-event-facade' {
  interface SimEventFacade {
    /** Missing owners persist until a new run, even after code loads; this never gates progress. */
    readonly incompleteRunOwners?: readonly string[];
  }
}
