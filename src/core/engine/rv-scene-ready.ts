// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-ready.ts — the ONE join point "the scene is complete" (plan-753
 * structure hardening, part 2).
 *
 * `model-loaded` means: the document's own GLB is parsed, registered and
 * announced to the plugins. It does NOT mean the scene is complete — the
 * placed references of a layout document are materialised asynchronously
 * AFTER it (`viewer.placements`, one bake per asset), which takes seconds on a
 * real layout. Until then they are missing from the scene graph, the
 * NodeRegistry, the SignalStore, snap pairing, bounds and transport topology.
 *
 * The contract, three names:
 *   - `viewer.placements.state` — `'idle' | 'materializing'`;
 *   - the viewer event `placements-materialized` — exactly once per load, also
 *     with zero references, `{ aborted: true }` when the document changed first;
 *   - `viewer.whenSceneReady()` — no load in flight, placements idle, no init
 *     work in flight (`rv-init-work.ts`) and the placements simulation hold
 *     released (plan-2645 P1: it outlives `placements-materialized` until the
 *     initial regeneration settled, {@link installPlacementsSimHold}).
 *
 * Everything that needs the WHOLE scene joins here instead of growing its own
 * `await` chain. Consumers that follow `layout-content-added` incrementally
 * (clip tools, AAS resolution, the planner's snap pairing, the transport
 * topology) are correct without it.
 */

import { Vector3 } from 'three';
import type { PlacementsProgress, PlacementsSettledInfo } from './rv-placement-instancer';
import { initWorkPending, whenInitWorkSettled } from './rv-init-work';
import { isFollowerBoot } from './rv-follower-flag';

/** Counts loads in flight; `whenIdle()` resolves when none is. */
export class SceneLoadGate {
  private _inFlight = 0;
  private _failed = 0;
  private _loadingListeners = new Set<(loading: boolean) => void>();
  private _waiters: Array<() => void> = [];

  get loading(): boolean { return this._inFlight > 0; }

  /**
   * Tracked loads that rejected (failed or superseded), monotonic. A consumer
   * that waited for the scene compares it before and after to tell a completed
   * load from one that ended in an error (plan-633 path-topology check).
   */
  get failedLoads(): number { return this._failed; }

  /** Observe transitions without adding work to the gate. */
  onLoadingChanged(listener: (loading: boolean) => void): () => void {
    this._loadingListeners.add(listener);
    return () => { this._loadingListeners.delete(listener); };
  }

  /** A factory marks loading BEFORE its synchronous clearModel/listeners can run. */
  track<T>(work: Promise<T> | (() => Promise<T>)): Promise<T> {
    if (++this._inFlight === 1) for (const listener of this._loadingListeners) listener(true);
    let p: Promise<T>;
    try { p = typeof work === 'function' ? work() : work; }
    catch (error) { p = Promise.reject(error); }
    const done = (): void => {
      if (--this._inFlight > 0) return;
      for (const listener of this._loadingListeners) listener(false);
      if (this._waiters.length === 0) return;
      const waiters = this._waiters;
      this._waiters = [];
      for (const w of waiters) w();
    };
    p.then(done, () => { this._failed++; done(); });
    return p;
  }

  whenIdle(): Promise<void> {
    if (this._inFlight === 0) return Promise.resolve();
    return new Promise<void>((resolve) => { this._waiters.push(resolve); });
  }
}

/** What {@link whenSceneReady} needs of the viewer. */
export interface SceneReadyHost {
  readonly sceneLoadGate: SceneLoadGate;
  readonly placements: { readonly state: 'idle' | 'materializing'; whenMaterialized(): Promise<void> };
}

/**
 * Resolves when no load is in flight, every deferred placement of the
 * document on screen is materialised and no init work loads. A document change while waiting is followed: the
 * promise then resolves for the NEW document. Never rejects — a failed load
 * leaves "nothing in flight", which is ready.
 */
export async function whenSceneReady(host: SceneReadyHost, onReady?: () => void): Promise<void> {
  // Bounded only by what the user does: each pass waits for a real transition.
  for (;;) {
    while (host.sceneLoadGate.loading || host.placements.state === 'materializing' || initWorkPending()) {
      await host.sceneLoadGate.whenIdle();
      await host.placements.whenMaterialized();
      await whenInitWorkSettled();
    }
    // Ready means "no longer held" (plan-753): the hold ends after the tracked
    // regeneration settled, a few turns after the conditions above. The work it
    // waits for never awaits whenSceneReady() (only planner-parametric tracks work).
    const release = simHoldRelease.get(host)?.();
    if (!release) break;
    await release;
  }
  onReady?.();
}

/** Outcome of {@link awaitSceneReady}. */
export interface SceneReadyReport {
  /** False when the budget ran out first — the scene is still filling up. */
  ready: boolean;
  placements: Pick<PlacementsProgress, 'total' | 'materialized' | 'pending' | 'missing'>;
  /** Present exactly when `ready` is false. */
  hint?: string;
}

/**
 * {@link whenSceneReady} with a time budget — for callers behind a transport
 * timeout (the MCP open verbs): answer "still filling" instead of hanging.
 */
export async function awaitSceneReady(
  host: SceneReadyHost & { readonly placements: SceneReadyHost['placements'] & { readonly progress: PlacementsProgress } },
  budgetMs: number,
): Promise<SceneReadyReport> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = await Promise.race([
    whenSceneReady(host).then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, budgetMs)); }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  const { total, materialized, pending, missing } = host.placements.progress;
  const report: SceneReadyReport = { ready: ready && pending === 0, placements: { total, materialized, pending, missing } };
  if (!report.ready) {
    report.hint = pending > 0
      ? `${pending} of ${total} placed references are still materializing — nodes, signals and `
        + 'web_query("layout.list", {}) are incomplete until then. Re-read web_status (placements.pending) before relying on them.'
      // All placed, but the hold still waits (initial regeneration, e.g. a parametric part awaiting code consent).
      : 'All placed references are materialized, but the initial regeneration has not settled yet (the simulation is held, '
        + `pause reason "${PLACEMENTS_PAUSE_REASON}"; a parametric part may be waiting for code consent in the viewer). Re-check web_status before relying on generated geometry.`;
  }
  return report;
}

// ─── Camera refit ───────────────────────────────────────────────────────

/** What {@link installPlacementsRefit} needs of the viewer. */
export interface PlacementsRefitHost {
  readonly camera: { readonly position: Vector3 };
  readonly controls: { readonly target: Vector3 };
  on(event: string, cb: (data: unknown) => void): () => void;
  getPlugin?(id: string): unknown;
  frameSceneContent(animate?: boolean): void;
}

const POSE_EPS_SQ = 1e-10;

/**
 * Frame the COMPLETE layout once its placements arrived. The load's own fit
 * (`loadModel` inline, `loadScene` → `frameSceneContent`) only saw what was in
 * the graph at that time — for a layout document an empty root. Re-fits
 * exactly when nobody moved the camera since that framing: no user input, no
 * camera preset, no FPV. Allocation-free after install.
 */
export function installPlacementsRefit(viewer: PlacementsRefitHost): () => void {
  const pos = new Vector3();
  const target = new Vector3();
  let armed = false;
  const snapshot = (): void => {
    pos.copy(viewer.camera.position);
    target.copy(viewer.controls.target);
    armed = true;
  };
  const offs = [
    viewer.on('model-loaded', snapshot),
    viewer.on('scene-loaded', snapshot),
    viewer.on('placements-materialized', (data) => {
      const info = data as PlacementsSettledInfo;
      if (!armed || info.aborted || info.materialized === 0) return;
      armed = false;
      if (viewer.camera.position.distanceToSquared(pos) > POSE_EPS_SQ) return;
      if (viewer.controls.target.distanceToSquared(target) > POSE_EPS_SQ) return;
      const camStart = viewer.getPlugin?.('camera-startpos') as { resolvePreset?: (v: unknown) => unknown } | undefined;
      if (camStart?.resolvePreset?.(viewer)) return;
      if ((viewer.getPlugin?.('fpv') as { isActive?: boolean } | undefined)?.isActive === true) return;
      viewer.frameSceneContent();
    }),
  ];
  return () => { for (const off of offs) off(); };
}

// ─── Simulation hold ────────────────────────────────────────────────────

/** Pause reason held while placements materialise (Sim toolbar tooltip: "paused by: …"). */
export const PLACEMENTS_PAUSE_REASON = 'placements-materializing';

/** What {@link installPlacementsSimHold} needs of the viewer. */
export interface PlacementsSimHoldHost {
  readonly sceneLoadGate?: SceneLoadGate;
  readonly placements: { readonly progress: PlacementsProgress; whenMaterialized?(): Promise<void> };
  on(event: string, cb: (data: unknown) => void): () => void;
  setSimulationPaused(reason: string, paused: boolean): void;
}

/**
 * Hold the fixed-timestep simulation while the scene is incomplete. A source
 * whose successor conveyor is not materialised yet would run its MUs into a
 * line end that is none — and with "Vanish MUs" on, the snap-connectivity gate
 * deletes them, because the pairing of a missing neighbour cannot exist. The
 * hold is a named pause reason (`setSimulationPaused`), so it composes with the
 * user's pause / the planner's drag hold and shows up in the Sim toolbar — the
 * busy indication the user gets without a new UI element. Rendering continues.
 */
// Viewer-scoped work, registered synchronously before a lazy rebuild can yield.
const placementLoadWork = new WeakMap<object, (work: Promise<unknown>) => void>();
// Viewer -> promise of the current hold's release, null while not held.
const simHoldRelease = new WeakMap<object, () => Promise<void> | null>();
export function trackPlacementLoadWork(viewer: object, work: Promise<unknown>): void {
  placementLoadWork.get(viewer)?.(work);
}

export function installPlacementsSimHold(viewer: PlacementsSimHoldHost, log?: (msg: string) => void): () => void {
  let generation = 0;
  let materializing = false;
  let held = false;
  let disposed = false;
  const pending = new Set<Promise<unknown>>();
  let released: { promise: Promise<void>; resolve: () => void } | null = null;
  const pause = (value: boolean): void => {
    if (isFollowerBoot() || held === value) return;
    held = value;
    if (value) {
      let resolve!: () => void;
      released = { promise: new Promise<void>(r => { resolve = r; }), resolve };
    } else {
      released?.resolve();
      released = null;
    }
    viewer.setSimulationPaused(PLACEMENTS_PAUSE_REASON, value);
  };
  const settle = async (): Promise<void> => {
    const token = ++generation;
    // Let all synchronous model/placement listeners enqueue their first rebuild.
    await Promise.resolve();
    await viewer.sceneLoadGate?.whenIdle();
    await viewer.placements.whenMaterialized?.();
    do {
      await whenInitWorkSettled();
      await Promise.allSettled([...pending]);
    } while ((pending.size || initWorkPending()) && token === generation && !disposed);
    if (token === generation && !disposed && !materializing && !viewer.sceneLoadGate?.loading && !initWorkPending()) pause(false);
  };
  const track = (work: Promise<unknown>): void => {
    if (!held || disposed) return;
    pending.add(work);
    const done = (): void => { pending.delete(work); };
    void work.then(done, done);
  };
  placementLoadWork.set(viewer, track);
  const releaseOf = (): Promise<void> | null => released?.promise ?? null;
  simHoldRelease.set(viewer, releaseOf);
  const clear = (): void => {
    ++generation;
    materializing = false;
    pending.clear();
    pause(!disposed && viewer.sceneLoadGate?.loading === true);
  };
  const offs = [
    ...(viewer.sceneLoadGate ? [viewer.sceneLoadGate.onLoadingChanged(loading => {
      if (loading) { ++generation; pause(true); }
      else void settle(); // Also releases loads that failed before model-loaded.
    })] : []),
    viewer.on('model-loaded', () => { pause(true); void settle(); }),
    viewer.on('placements-state-changed', data => {
      materializing = (data as { state: string }).state === 'materializing';
      if (materializing) {
        ++generation;
        pause(true);
        log?.(`Placements: ${viewer.placements.progress.pending} pending; simulation held until initial regeneration settles`);
      } else {
        void settle();
      }
    }),
    viewer.on('model-cleared', clear),
  ];
  if (viewer.sceneLoadGate?.loading) pause(true);
  return () => {
    disposed = true;
    for (const off of offs) off();
    if (placementLoadWork.get(viewer) === track) placementLoadWork.delete(viewer);
    if (simHoldRelease.get(viewer) === releaseOf) simHoldRelease.delete(viewer);
    clear();
    released?.resolve(); // dispose always lets waiters go
    released = null;
  };
}
