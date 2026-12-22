// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { clearQueryTail } from '../engine/rv-spatial-grid';
import { bootSkips, bootSubsystem, FollowerModeError } from '../engine/rv-follower-flag';
import { refreshCoupledTools, resetRobotToolChanges } from '../engine/rv-robot-tool-change-port';
import { robotTools } from '../engine/rv-robot-tools-port';
import type { Object3D } from 'three';
import { initializeComponents, runOnSceneReady, classifyPreplacedMUs, type DeferredLogic, type LoadResult } from '../engine/rv-scene-loader';
import { classifyPlacedPreplacedMUs, collectPlacementRoots } from '../engine/rv-preplaced-mus';
import { isSignatureUnlocked, persistSignatureUnlock } from '../rv-sig-store';
import type { SimLoadSnapshot } from '../engine/rv-sim-load-meter';
import type { RVTransportManager } from '../engine/rv-transport-manager';
import type { RVIKPath } from '../engine/rv-ik-path';
import { SignalBindingManager } from '../engine/rv-signal-binding-manager';
import { collectDeferredPlacements } from '../engine/rv-placement-instancer';
import { mergePlacedLogic } from '../engine/rv-placement-integrate';
import { buildInitContext, type InitContextBase, type InitSubsystems } from '../engine/rv-init-context';
import { whenInitWorkSettled } from '../engine/rv-init-work';
import { ConnectionModeController } from '../engine/rv-connection-mode';
import { TickStage } from '../rv-tick-stages';
import { suspendContinuousAgvs, activateContinuousAgvs } from '../../behaviors/Agv';
import { ContinuousRunner } from '../material-flow/continuous-runner';
import { isDesRestoring } from '../material-flow/des-restore-guard';
import { SimulationKernel } from '../material-flow/simulation-kernel';
import type { DesRunnerFactory } from '../material-flow/simulation-kernel';
import { memoizeAsync, type MemoizedAsync } from '../rv-memoize-async';
import type { BindContextHost } from '../behavior-runtime';
import type { RVViewer, LogicRunState } from '../rv-viewer';
import { callPlugin } from './rv-viewer-plugin-host';
import { requestCollisionDerivation } from './rv-collision-derive-activation';
/** Pause reason held from load until the native consent answer has regenerated the families. */
export const NATIVE_CONSENT_HOLD = 'native-consent';
let grantsModule: typeof import('../project/rv-native-grants') | null = null;

export class SimulationController {
  private _offSignalOutputs: (() => void) | null = null;
  private _placementsSettledLoad = -1;
  private _desRunnerFactory: DesRunnerFactory = null;
  private _desRunnerImport: MemoizedAsync<boolean> | null = null;
  private _emittingPauseChanged = false;
  private _simulationResetInProgress = false;
  private _simulationResetSeq = 0;
  private _desSceneGenWired = false;
  private _desRebindPending: { kernel: SimulationKernel; target: number } | null = null;
  private _desRebindDue = false;
  private _desScanWait: { ready: Promise<void>; kernel: SimulationKernel; load: number } | null = null;
  private simTickCount = 0;
  constructor(private readonly v: RVViewer) {
    // Register the continuation before byte intake can import this same module.
    // Native parsing awaits it; the settle handler below can then read it synchronously.
    void import('../project/rv-native-grants').then(m => { grantsModule = m; }, () => { /* ordinary refusal */ });
  }
  setSimulationPaused(reason: string, paused: boolean): void {
    if (this.v.followerMode?.active) throw new FollowerModeError();
    const changed = this.v.runtime.setPaused(reason, paused);
    if (changed) {
      this.v['_emitPauseChanged'](reason);
    }
  }
  clearPauseReasons(reason?: string): void {
    if (!this.v.runtime.pauseReasons.length) return;
    if (reason !== undefined) {
      if (!this.v.runtime.pauseReasons.includes(reason)) return;
      console.warn(`[SimControl] Force-clearing pause reason: '${reason}'`);
      const changed = this.v.runtime.setPaused(reason, false);
      if (changed) this.v['_emitPauseChanged'](reason);
      return;
    }
    const snapshot = [...this.v.runtime.pauseReasons];
    console.warn(`[SimControl] Force-clearing pause reasons: ${snapshot.join(', ')}`);
    let lastChanged = false;
    let lastReason = '';
    for (const r of snapshot) {
      lastChanged = this.v.runtime.setPaused(r, false) || lastChanged;
      lastReason = r;
    }
    if (lastChanged) this.v['_emitPauseChanged'](lastReason);
  }
  _emitPauseChanged(reason: string): void {
    if (this._emittingPauseChanged) return;
    this._emittingPauseChanged = true;
    try {
      this.v.emit('simulation-pause-changed', {
        paused: this.v.runtime.isPaused,
        reasons: this.v.runtime.pauseReasons,
        reason,
      });
    } finally {
      this._emittingPauseChanged = false;
    }
  }
  get isSimulationPaused(): boolean { return this.v.runtime.isPaused; }
  get simulationPauseReasons(): readonly string[] { return this.v.runtime.pauseReasons; }
  resetSimulation(): void {
    if (this.v.followerMode?.active) throw new FollowerModeError();
    this.v.features?.runHooks.registry?.assertIdle();
    // plan-681 §2.3: inside a structural transaction the reset is withheld and
    // performed ONCE by the close of the outermost transaction (the path-verb
    // resets of plan-453/628 end up here too).
    if (this.v['_structuralEditHolds']()) { this.v['_seResetOwed'] = true; this.v.structuralEditStats.heldResets++; return; }
    requestCollisionDerivation(this.v, true);
    // plan-2319: raised BEFORE the first `simulation-reset` listener runs and
    // lowered right before `simulation-reset-complete`, so a signal write of any
    // reset handler (e.g. a PLC start value) is recognisable as part of the reset
    // whatever the listener order. A withheld reset raises it when it really runs.
    this._simulationResetSeq = (this._simulationResetSeq ?? 0) + 1;
    this._simulationResetInProgress = true;
    try {
      this.v['_runSimulationResetPhases']();
    } finally {
      this._simulationResetInProgress = false;
    }

    // plan-2319: the reset has fully run — LAST, after the re-apply of the phases, so a
    // listener (SimulationReset) re-baselines on the final levels. A withheld
    // reset returned at the top and emits this only when it really runs.
    this.v.emit('simulation-reset-complete');
  }
  get simulationResetInProgress(): boolean { return this._simulationResetInProgress; }
  get simulationResetSeq(): number { return this._simulationResetSeq; }
  _runSimulationResetPhases(): void {
    // plan-2330 Phase 3a: a step edited while running takes effect here (inspector-editors 6).
    this.v['_applyModelSimStep']?.(); // optional: narrow fake viewers of the reset-contract tests do not carry the step setting
    // ── Phase 1: RESET ──────────────────────────────────────────────────────
    // Notify components FIRST so behavior FSMs / counters / bookkeeping are
    // restored before the engine drops the live MUs they may reference.
    this.v.emit('simulation-reset');

    this.v['_simTime'] = 0; // Plan 201 (E2): restart the sim clock
    this.v.signalStore?.updateScenarioFaults(0);
    this.v.blockageWatch.reset(true);

    // Drives back to their authored start pose (position/speed/jog/running).
    // Conveyor (transport-surface) drives keep their belt jog so belts resume
    // running like a freshly-loaded scene — see RVDrive.reset().
    for (const drive of this.v.drives) drive.reset();
    if (this.v.currentModelRoot) resetRobotToolChanges(this.v.currentModelRoot);

    // plan-733 F4: chain element poses follow the drives, so this MUST run after
    // the loop above. Deliberately not hooked to 'simulation-reset' — that event
    // is emitted at the top of this method, BEFORE the drives are reset, so a
    // chain reacting to it would re-pose from the stale drive position and stay
    // visibly offset until the next movement.
    this.v.chainManager.resetAll();
    // plan-459 F7: the web follows the drives for the same reason the chain
    // does — wound lengths, roll radii, roller angles and the texture offset are
    // all derived from drive state, so this must run after the loop above and
    // never from the 'simulation-reset' event.
    this.v.ribbonManager.resetAll();
    // plan-2333: the print follows the drive POSITION, so it is re-derived after
    // the drive resets as well — never from the 'simulation-reset' event.
    this.v.textureScrollManager?.resetAll();

    // Engine-level clear: live MUs, sensor occupancy, sources, grips, counters,
    // plus per-surface texture/transform accumulators.
    if (this.v.transportManager) this.v.transportManager.reset();
    if (this.v.logicEngine) {
      this.v.logicEngine.reset();
      // plan-538 F6 (1): root-owned outputs back to their GLB start values.
      this.v.logicEngine.resetOwnedOutputs?.();
    }
    // Plan 194 P1 (K3): also reset the kernel's active executor so the DES
    // runner clears its own state. No-op for the continuous runner beyond the
    // transportManager.reset() above (same target).
    if (this.v['_kernel']?.mode === 'des') this.v.playback?.stop();
    // Coupled faults and predictors belong to every run, including Continuous.
    for (const path of this.v.ikPaths ?? []) {
      if (path.workObjectBound || this.v['_kernel']?.mode === 'des') path.reset();
    }
    if (this.v['_kernel']?.mode === 'des') {
      for (const replay of this.v['replayRecordings']) replay.reset();
      this.v.sceneButtonManager.resetAll();
    }
    this.v.inViewerReset = true;
    try { this.v['_kernel']?.activeExecutor.reset(); }
    finally { this.v.inViewerReset = false; }
    // plan-516 F4: the resets above put every pre-placed MU (and its loads) back
    // on its authored pose and parent WITHOUT activating it — they serve model
    // unload and mode switches too. The simulation reset is the one caller that
    // re-registers them, after the executor reset so nothing clears them again.
    // (A free function, not the private method: the reset is also pinned on
    // narrow fake viewers.)
    activatePreplacedMUs(this.v.transportManager, this.v.logicRunState, this.v['_kernel']?.mode ?? 'continuous');
    // plan-538 F6 (2): sensor / zone feedback from the plant state before the
    // logic restarts (cylinders re-initialise in their simulation-start handler).
    refreshPlantFeedback(this.v.transportManager);
    this.v['_progressWiring']?.reset(); // seeds on the reset clock

    // ── Phase 2: RESETSTAT ──────────────────────────────────────────────────
    this.v.statisticsManager.resetAll(); // Plan 201: reset accumulators (registrations persist)
    this.v.emit('simulation-resetstat');

    // ── Phase 3: START ──────────────────────────────────────────────────────
    this.v.emit('simulation-start');

    // plan-502 (user decision 2026-09-26): restart the LogicSteps the reset
    // above put to Idle — every root from its first step, exactly as after a
    // load, so a demo sequence keeps running instead of staying dead until a
    // reload. After the start subscribers (components are in their start state
    // before the first step writes a signal), before the re-apply (live levels
    // still win). Only an engine that already ran: a reset must never start
    // logic a signature gate still holds.
    // plan-538 F1b: each root only when it is active for the current connection
    // state (`connectionState` is absent on the narrow fakes this is pinned on).
    if (this.v.logicEngine?.isStarted) {
      const state = (this.v as { connectionState?: 'Connected' | 'Disconnected' }).connectionState;
      bootSubsystem('logic-engine', () => this.v.logicEngine?.start(state === undefined ? undefined : state === 'Connected'));
    }

    // plan-427: put the PLC's CURRENT signal levels back onto the freshly reset
    // components. `drive.reset()` above wiped jog flags and speeds back to the
    // authored defaults, but the store is edge-driven — a level that was
    // already `true` before the reset would never fire again and the plant
    // would stay dead. Runs LAST on purpose: behaviors re-assert their own
    // levels inside the `simulation-start` handlers above, and where the two
    // overlap the live signal must win ("live signals always override local").
    this.v.signalReapply.reapplyAll();

    // plan-2404 Phase 2c (R2-1, signals 7): the reset transaction ends here. Every robot-motion release of the old
    // run above (manual stop on `simulation-reset`, path reset AFTER the drive reset, executor reset) is retired:
    // it starts no follower hold, and the first drive update after the reset sees a fresh epoch baseline. Owners
    // acquired by the restart (logic start, replayed StartPath) stay owners; their later release is a handover.
    robotTools.current?.retireRobotMotion?.(this.v.drives);

    // plan-539 F8c: the reset moved drive nodes to their start pose, but a
    // carrying surface below a static (matrixAutoUpdate=false) baked node keeps
    // its stale world matrix until the next full scene update. Its first tick
    // would then read the reset jump as platform motion and carry the freshly
    // restored MUs by it (Lift01 reset mid-travel: a pallet floating 350 mm up).
    // One forced world-matrix update makes the post-reset baseline current.
    (this.v as { scene?: { updateMatrixWorld(force?: boolean): void } }).scene?.updateMatrixWorld(true);
  }
  get simulationKernel(): SimulationKernel | null {
    return this.v['_getKernel']();
  }
  get simTime(): number {
    const des = this.v['_kernel']?.desControl();
    if (des) return des.simTime;
    return this.v['_simTime'];
  }
  get simLoad(): SimLoadSnapshot {
    return this.v.loop.loadMeter.read();
  }
  get fixedStepCount(): number {
    return this.simTickCount;
  }
  _activatePreplacedMUs(): void {
    activatePreplacedMUs(this.v.transportManager, this.v.logicRunState, this.v['_kernel']?.mode ?? 'continuous');
  }
  setDesRunnerFactory(factory: DesRunnerFactory): void {
    if (this._desRunnerFactory === factory) return;
    this._desRunnerFactory = factory;
    this.v['_kernel']?.registerDesRunnerFactory(factory);
  }
  loadDesRunnerFactory(): Promise<boolean> {
    if (this._desRunnerFactory) return Promise.resolve(true);
    this._desRunnerImport ??= memoizeAsync(async () => {
      const mod = await import('../../plugins/des/register-des-runner');
      this.v.setDesRunnerFactory(mod.createDesRunner);
      return this._desRunnerFactory !== null;
    });
    return this._desRunnerImport();
  }
  _getKernel(): SimulationKernel | null {
    if (!this.v.transportManager || !this.v['currentModel']) return null;
    if (this.v['_kernel']) return this.v['_kernel'];
    // Phase B: the runner composes the CoreSubsystems pipeline (drive loop +
    // visuals) around the transport→behaviours pair, and evaluates the
    // physics-plugin transport bypass per tick via the gate.
    const runner = new ContinuousRunner(
      this.v.transportManager,
      this.v.behaviors,
      this.v['_coreSubsystems'],
      () => !this.v['_physicsPluginActive'],
    );
    // plan-648 §2.4: the continuous kernel hands the vehicle ids over through the
    // Agv behaviour (the core does not import behaviours — the viewer wires them).
    runner.setTrafficHooks({ suspend: suspendContinuousAgvs, activate: activateContinuousAgvs });
    this.v['_kernel'] = new SimulationKernel({
      continuousRunner: runner,
      // Pass the viewer as the bind-context host so the DESRunner can discover
      // and bind placed material-flow components on start() (Plan 194 P5b).
      // Root is the WHOLE scene (not just currentModel): Planner-placed
      // LayoutObjects live under `_layoutRoot`, a sibling of currentModel, so the
      // DES scene-binding traversal must cover the full scene to find them. The
      // bind pass filters on the `LayoutObject` marker, so fixtures (lights,
      // ground, gizmos) are ignored. `scene` is also a stable reference across
      // model switches (currentModel is reassigned on load).
      topology: {
        root: this.v.scene,
        runHooks: this.v.features?.runHooks,
        host: this.v as unknown as BindContextHost,
        // plan-645 L4: the DES runner rebinds on its next start when this moved on.
        sceneGeneration: () => this.v['_sceneGeneration'],
      },
      // P5 wires the actual material-flow definitions in play; continuous
      // discovery already binds them via the BehaviorManager today.
      defs: [],
      // DES factory is `null` until the DES feature hands it over →
      // hasDesRunner() is false → the DES toggle stays hidden (P6).
      desRunnerFactory: this._desRunnerFactory,
      // Phase B: the DES runner composes the same CoreSubsystems pipeline so
      // drives/logic/visuals keep ticking at 60 Hz while the event queue runs.
      core: this.v['_coreSubsystems'],
      // Plan 194 P6: re-render the Sim mode-toggle UI on a successful switch.
      onModeChanged: (mode) => {
        // Reset-on-Switch dropped every MU of the outgoing executor: the progress sampler
        // and the blockage watch start over too, exactly as on resetSimulation(). Without
        // this the sampler kept the old MUs until its next sample, and a DES snapshot taken
        // right after continuous → DES threw "diag.blockage: sampled MU has no stable DES id".
        this.v.blockageWatch.reset(true);
        this.v['_progressWiring']?.reset();
        if (mode === 'des') this.v.dropManager.reset();
        // plan-516: back in continuous mode is a sim start for the pre-placed
        // MUs (the switch's clearMUs put them back static).
        if (mode === 'continuous') this.v['_activatePreplacedMUs']();
        this.v.emit('simulation-mode-changed', { mode });
      },
    });
    // Re-bind the DES executor once a scene is fully loaded. The initial DES
    // bind (on setMode('des')) can run BEFORE the async planner placements
    // exist (boot-into-DES via ?mode=des): `scene-loaded` fires after Phase 4
    // (planner.applyPlacements), so a reset here re-discovers the now-placed
    // LayoutObjects. No-op outside DES mode; harmless on a fresh scene in DES
    // (clearMUs + re-bind). Register once per viewer, across document kernels;
    // viewer.dispose() releases it via removeAllListeners(). Read the current kernel.
    if (!this._desSceneGenWired) {
    this._desSceneGenWired = true;
    this.v.on('scene-loaded', () => {
      if (this.v['_kernel']?.mode === 'des') this.v['_kernel'].reset();
    });
    // …and once more when the references of a layout document have arrived:
    // they materialise AFTER `scene-loaded` (plan-753), so the bind above saw
    // none of their DES components. A plain reset() would NOT rediscover them
    // (the runner discovers only while it has no instances); `rebindScene()`
    // drops the scene-discovered instances and binds the scene anew
    // (plan-612 CP1d-b). The user's reset button stays `reset()`.
    // plan-645 L4: every placed / removed layout content moves the scene
    // generation on - also while a load materialises and in continuous mode (c7:
    // the next DES start then rebinds). `placements-materialized` rebinds a DES
    // run only when the runner has not served the current generation yet, so a
    // repeated completion event rebinds once and an aborted load not at all.
    //
    // plan-687: `placements-materialized` fires ONCE PER LOAD (`sealLoad` →
    // `_loadOpen`), so layout content that lands AFTER the load while the
    // instancer materialises — a runtime placement via `materializeDeferred`
    // (MCP, plugin), the nested references of a planner drop — would raise the
    // generation and never be bound until the next reset (681 spike, A4).
    // Such a skip therefore records a DEBT (`_desRebindDue`) that the
    // instancer's transition to `idle` redeems through the SAME coalescing
    // funnel. Order inside `_notifyIdle` (rv-placement-instancer.ts): first
    // `_publishState()` (→ `placements-state-changed`, which only SCHEDULES a
    // microtask), then `_settleIfIdle()` (→ `placements-materialized`, which
    // rebinds synchronously and cancels the job) — so a load binds once, and
    // even if that order ever changed the `served >= target` check keeps it at
    // one. Rebinds can be withheld (plan-681 `structuralEdit`) at all THREE
    // places a rebind can originate: this handler, the scheduling in
    // `_scheduleDesRebind` and the scheduled microtask — each turns a withheld
    // rebind into the one debt, which `_takeDesRebindDue()` hands over.
    // Registered ONCE per viewer (a kernel is built per model; the handlers read `_kernel`).
    this.v.on('placements-materialized', (info) => {
      if (info.aborted || info.materialized <= 0) return;
      const k = this.v['_kernel'];
      if (k?.mode !== 'des') return;
      if (this._deferDesSceneRebind()) return;
      // plan-687 (a): withheld → the debt, redeemed by the transaction's close.
      if (this.v['_desRebindHeld']()) { this._desRebindDue = true; return; }
      const served = desBoundSceneGeneration(k);
      // NOTE: the exact spelling of the next line is pinned by
      // `tests/scene-ready-contract.test.ts` ("source pins"). A debt that
      // survives here is harmless — every delivery re-checks `served >= target`.
      if (served !== null && served === this.v['_sceneGeneration']) return;
      this._desRebindDue = false;
      this.v['_cancelDesRebind']();
      k.rebindScene();
    });
    // plan-645 L5 (ii): a planner drop / delete in DES -> ONE coalesced rebind
    // (during a load the settle above covers it).
    const onLayoutContent = (): void => {
      this.v['_sceneGeneration']++;
      // plan-687: owed until the instancer is idle — during a LOAD the settle
      // above redeems it, after the load the idle listener below does.
      if (this.v.placements.state === 'materializing') { this._desRebindDue = true; return; }
      this.v['_scheduleDesRebind']();
    };
    this.v.on('layout-content-added', onLayoutContent);
    this.v.on('layout-content-removed', onLayoutContent);
    // plan-687: redeem the debt when the instancer falls idle again.
    this.v.on('placements-state-changed', ({ state }) => {
      if (state !== 'idle' || !this._desRebindDue) return;
      // Withheld (plan-681): leave the debt standing — the close takes it over.
      if (this.v['_desRebindHeld']()) return;
      this._desRebindDue = false;
      // `total === 0` = the document was dropped (`clearDocument` zeroes the
      // counters before this idle): the debt belonged to a scene that is gone.
      // Same reading as `installPlacementsSimHold` (rv-scene-ready.ts).
      if (this.v.placements.progress.total === 0) return;
      this.v['_scheduleDesRebind']();
    });
    // LOP #520: emitted only by the DES binding when the snap scan completes after it bound.
    this.v.on('des-scene-binding-invalidated', () => { this.v['_sceneGeneration']++; this._scheduleDesRebind(); });
    // plan-687 (F5, belt and braces): a kernel built after `model-cleared` must
    // not inherit an old debt or job — `_scheduleDesRebind` checks the kernel
    // identity anyway, this drops the state outright.
    this.v.on('model-cleared', () => { this._desScanWait = null; this._desRebindDue = false; this.v['_cancelDesRebind'](); });
    }
    return this.v['_kernel'];
  }
  _desRebindHeld(): boolean { return this.v['_structuralEditHolds'](); }
  _structuralEditHolds(): boolean {
    const doc = this.v['_seDocument'];
    return this.v['_seDepth'] > 0 && !!doc && doc.load === this.v['_loadGeneration'] && doc.model === this.v['currentModel'];
  }
  _takeDesRebindDue(): boolean {
    const due = this._desRebindDue || this._desRebindPending !== null;
    this._desRebindDue = false;
    this.v['_cancelDesRebind']();
    return due;
  }
  _scheduleDesRebind(): void {
    if (bootSkips('des-runner')) return;
    const k = this.v['_kernel'];
    if (!k || k.mode !== 'des') return;
    // plan-687 (b): withheld → no job at all, the debt carries the intent.
    if (this.v['_desRebindHeld']()) { this._desRebindDue = true; return; }
    const target = this.v['_sceneGeneration'];
    if (this._desRebindPending) { this._desRebindPending.target = target; return; }
    const job = { kernel: k, target };
    this._desRebindPending = job;
    queueMicrotask(() => {
      if (this._desRebindPending !== job) return;
      // plan-687 (c): withheld since the job was scheduled, or a
      // materialisation started in the same synchronous block (binding now
      // would bind an interim scene and need a second rebind at the idle) →
      // the debt waits for the idle / the transaction's close.
      if (this.v['_desRebindHeld']() || this.v.placements.state === 'materializing') {
        this._desRebindPending = null;
        this._desRebindDue = true;
        return;
      }
      this._desRebindPending = null;
      if (this.v['_kernel'] !== job.kernel || job.kernel.mode !== 'des' || isDesRestoring()) return;
      if (this._deferDesSceneRebind()) return;
      const served = desBoundSceneGeneration(job.kernel);
      if (served !== null && served >= job.target) return;
      this._desRebindDue = false;
      job.kernel.rebindScene();
    });
  }
  _cancelDesRebind(): void {
    this._desRebindPending = null;
  }
  private _deferDesSceneRebind(): boolean {
    const ready = this.v['_kernel']?.activeExecutor.pendingSceneScan?.();
    if (!ready) return false;
    this._desRebindDue = true;
    if (this._desScanWait?.ready === ready) return true;
    this._desScanWait = { ready, kernel: this.v['_kernel']!, load: this.v.loadGeneration };
    // Capture only readiness: clear drops the old kernel even if readiness never settles.
    void ready.then(() => {
      const wait = this._desScanWait;
      if (wait?.ready !== ready) return;
      this._desScanWait = null;
      if (wait.kernel === this.v['_kernel'] && wait.load === this.v.loadGeneration) {
        this._desRebindDue = false;
        this._scheduleDesRebind();
      }
    }).catch(error => {
      if (this._desScanWait?.ready === ready) this._desScanWait = null;
      console.error('[DES] Deferred scene rebind failed:', error);
    });
    return true;
  }
  registerDeferredLogic(deferred: DeferredLogic): void {
    if (this.v.logicRunState === 'active') {
      initializeComponents(deferred.pending, deferred.context);
      runOnSceneReady(deferred.pending, deferred.context);
      return;
    }
    this.v['_deferredLogic'].push(deferred);
  }
  holdPlacementLogic(deferred: DeferredLogic, root: Object3D): void {
    this.v['_deferredLogic'].push(deferred);
    this.v['_heldPlacementLogicRoots'].push(root);
  }
  get allowUntrustedLogic(): boolean {
    return isSignatureUnlocked(this.v['_signatureModelName']);
  }
  initSubsystems(): InitSubsystems {
    return {
      gizmoManager: this.v.gizmoManager,
      lampManager: this.v.lampManager,
      webLabelManager: this.v.webLabelManager,
      outlineManager: this.v.outlineManager,
      energyChainManager: this.v.energyChainManager,
      sceneButtonManager: this.v.sceneButtonManager,
      chainManager: this.v.chainManager,
      ribbonManager: this.v.ribbonManager,
      textureScrollManager: this.v.textureScrollManager,
      transparency: this.v.transparency,
      machiningManager: this.v.machiningManager,
      collisionManager: this.v['_collisionSlot'],
      dropManager: this.v.dropManager,
      events: this.v,
      errorStore: this.v.errorStore,
      instructionStore: this.v.instructionStore,
      highlighter: this.v.highlighter,
      reapply: this.v.signalReapply,
    };
  }
  initContext(): InitContextBase | null {
    if (!this.v.registry || !this.v.signalStore || !this.v.transportManager) return null;
    return buildInitContext({
      registry: this.v.registry,
      signalStore: this.v.signalStore,
      transportManager: this.v.transportManager,
      scene: this.v.scene,
      ...this.v.initSubsystems(),
    });
  }
  async activateGatedLogic(): Promise<boolean> {
    if (this.v.logicRunState !== 'gated') return false;
    const generation = this.v['_loadGeneration'];
    const result = this.v['_lastLoadResult'];
    if (!result) return false;

    this.v.logicRunState = 'activating';
    this.v['_publishSignatureUiState']();
    this.v.emit('signature-state-changed', {
      signatureState: this.v['_signatureState'],
      logicRunState: this.v.logicRunState,
    });

    const deferred = this.v['_deferredLogic'].splice(0);
    for (const item of deferred) {
      initializeComponents(item.pending, item.context);
      if (generation !== this.v['_loadGeneration']) return false;
      runOnSceneReady(item.pending, item.context);
      if (generation !== this.v['_loadGeneration']) return false;
    }
    // plan-2325: init work (`rv-init-work.ts`) joins while still 'activating' (no tick).
    await whenInitWorkSettled();
    if (generation !== this.v['_loadGeneration']) return false;
    // plan-516 F1: only now do the sources know their templates — classify the
    // main model's MUs (idempotent; the load skipped it while gated).
    if (result.preplacedClassification?.enabled && result.transportManager) {
      classifyPreplacedMUs(result.root, result.transportManager, result.preplacedClassification.excluded);
      // plan-791: every placement the gate held classifies its own MUs now —
      // the main-model call above stops at placement roots.
      if (this.v.scene) {
        for (const placed of collectPlacementRoots(this.v.scene)) {
          classifyPlacedPreplacedMUs(placed, result.transportManager);
        }
      }
    }

    this.v['_attachLogicSystems'](result);
    if (generation !== this.v['_loadGeneration']) return false;
    // plan-757 F6: the placements the gate held — their components were
    // initialised with the deferred logic above, their LogicSteps join now.
    // (`?? []`: the activation lifecycle is also pinned on a bare fake viewer.)
    const held = (this.v['_heldPlacementLogicRoots'] ?? []).splice(0);
    for (const root of held) mergePlacedLogic(this.v, root);
    this.v.logicRunState = 'active';
    // plan-516: sim start of the pre-placed MUs classified above.
    activatePreplacedMUs(this.v.transportManager, this.v.logicRunState, this.v['_kernel']?.mode ?? 'continuous');
    persistSignatureUnlock(this.v['_signatureModelName']);
    this.v['_publishSignatureUiState']();
    this.v.emit('model-logic-activated', { result });
    this.v.emit('signature-state-changed', {
      signatureState: this.v['_signatureState'],
      logicRunState: this.v.logicRunState,
    });
    return true;
  }
  _attachLogicSystems(result: LoadResult): void {
    // The document's drives first; drives a PLACEMENT added while the document
    // was gated (integratePlacedContent pushes them at materialisation) stay in
    // the tick list — the user's release must not silence them (plan-757 F6).
    const placed = (this.v.drives ?? []).filter((d) => !result.drives.includes(d));
    this.v.drives = placed.length > 0 ? [...result.drives, ...placed] : result.drives;
    this.v.transportManager = result.transportManager;
    this.v.playback = result.playback;
    this.v['replayRecordings'] = result.replayRecordings;
    // `this.logicEngine` is null here on a load; on a late activation
    // `mergePlacedLogic` may already have created the mid-session engine for a
    // placement while the document was gated (plan-757 F6). That engine stays —
    // the document's own steps join it below (`_attachMainLogic`).
    this.v.ikPaths = result.registry.getAll<RVIKPath>('IKPath').map((record) => record.instance);
    this.v['_kernel'] = null;

    // F17: during load the ticket owns trust. At signature unlock the scope
    // may already have returned to its default, so also check the loaded model.
    if (!this.v.signalBindingManager && this.v.signalStore && this.v.registry && !bootSkips('signal-bindings')) {
      const live = this.v['_plannerSignalLinking'] && this.v['_loadTrust'].trusted
        && (this.v.logicRunState !== 'activating' || this.v.modelProvenance.trusted);
      this.v.signalBindingManager = live
        ? new SignalBindingManager(this.v.signalStore, this.v.registry)
        : this.v['_plannerSignalLinking']
          ? SignalBindingManager.forInternalLinks(this.v.signalStore, this.v.registry, result.root)
          : null;
    }
    // plan-539 F15: the model's Simulation / PLC start mode decides the
    // connection state BEFORE the first start (a live interface keeps it
    // connected; no component → the viewer default).
    // (`?.`: the load path is also pinned on narrow fakes without a controller.)
    const connectionMode = (this.v as { connectionMode?: ConnectionModeController }).connectionMode;
    const component = ConnectionModeController.find({ currentModelRoot: result.root, registry: result.registry });
    connectionMode?.attach(component, ConnectionModeController.outputNames(result.registry), {
      registry: result.registry, signalStore: this.v.signalStore,
      logicSteps: () => this.v.logicEngine?.stepByPath.values() ?? [],
    });
    this._offSignalOutputs?.();
    this._offSignalOutputs = null;
    if (connectionMode) {
      const generation = this.v['_loadGeneration'];
      const refresh = (): void => {
        void this.v.whenSceneReady().then(() => {
          if (generation !== this.v['_loadGeneration']) return;
          connectionMode.setModelOutputs(ConnectionModeController.outputNames(this.v.registry));
          connectionMode.refreshSignalScope();
        });
      };
      const offLayout = this.v.on('layout-content-added', refresh);
      // plan-2406 3C: completed component add/remove (and their history) refresh the Signal-scope registrations.
      const offStructure = this.v.on('editor-structure-changed', () => connectionMode.refreshSignalScope());
      const offClear = this.v.on('model-cleared', () => {
        this._offSignalOutputs?.();
        this._offSignalOutputs = null;
      });
      // plan-2406 3C: a pending controlled-stop notice must not outlive a simulation reset.
      const offReset = this.v.on('simulation-reset', () => connectionMode.cancelPendingStopNotice());
      this._offSignalOutputs = () => { offLayout(); offStructure(); offClear(); offReset(); };
      refresh();
    }
    // plan-538 F1b: the connection state is known before the first start, so a
    // document loaded while a PLC is already connected never starts (or writes
    // from) a `Disconnected` root.
    bootSubsystem('logic-engine', () => this.v.logicEngine?.start(this.v.connectionState === 'Connected'));
    this.v['_attachMainLogic'](result);
    if (this.v.playback && (result.recorderSettings?.playOnStart ?? false)) {
      bootSubsystem('recording-play-on-start', () => this.v.playback!.play());
    }
    this.v.followerMode?.reassert();
  }
  _attachMainLogic(result: LoadResult): void {
    // Complete = this load's settle already fired (a late activation), or
    // nothing is materialising and nothing is left to queue: the core queues the
    // deferred references only after `onModelLoaded`, so on the load path the
    // marks still in the tree are the placements to come (`?.`: the load path is
    // also pinned on narrow fakes without an instancer).
    const settled = this._placementsSettledLoad === this.v['_loadGeneration'];
    const placesNothing = (this.v.placements?.state ?? 'idle') === 'idle'
      && collectDeferredPlacements(result.root).length === 0;
    const holdNativeConsent = (): void => {
      const openId = this.v.documentOpenId;
      if (openId && grantsModule?.nativeGrants.inspectOpening(openId).unanswered.length) {
        const nativeHold = (on: boolean): void => {
          try { this.setSimulationPaused(NATIVE_CONSENT_HOLD, on); } catch { /* follower mode */ }
        };
        nativeHold(true);
        const offNative = this.v.on('model-cleared', () => { offNative(); nativeHold(false); });
      }
    };
    // Built → release `whenModelLogicBuilt()` synchronously, right here: its
    // continuations are queued before any `whenSceneReady()` continuation of
    // the same settle. Inline on purpose (narrow fakes borrow this method alone).
    const built = (): void => {
      // This simulation pause never delays logic completion or scene readiness.
      mergePlacedLogic(this.v, result.root);
      this.v['_mainLogicBuiltLoad'] = this.v['_loadGeneration'];
      const waiter = this.v['_mainLogicWaiter'];
      this.v['_mainLogicWaiter'] = null;
      waiter?.resolve();
    };
    if (settled || placesNothing) {
      holdNativeConsent();
      built();
      return;
    }
    const generation = this.v['_loadGeneration'];
    // The simulation holds still until every placement (incl. its parametric
    // variant) is materialised: a variant generator only runs at standstill
    // (`canRegenerate`), and a model that starts running (e.g. a hosted start in
    // DES) would otherwise keep the base geometry and wrong snaps.
    const HOLD = 'placements';
    const hold = (on: boolean): void => {
      try { this.setSimulationPaused(HOLD, on); } catch { /* follower mode: nothing to hold */ }
    };
    hold(true);
    const offClear = this.v.on('model-cleared', () => { offClear(); off(); hold(false); });
    const off = this.v.on('placements-materialized', (info) => {
      off();
      if (!info.aborted && generation === this.v['_loadGeneration']) {
        // Synchronous lookup of the prefetched module, while placements still
        // holds the clock: there must be no advancing frame between the holds.
        holdNativeConsent();
      }
      offClear();
      hold(false);
      if (info.aborted || generation !== this.v['_loadGeneration']) return;
      built();
    });
  }
  _isSimulationAdvancing(): boolean {
    return !this.v.followerMode?.active && !!this.v['currentModel'] && this.v.runtime.isAttached && !this.v.runtime.isPaused;
  }
  fixedUpdate(dt: number): void {
    // Stops kernel, logic, physics and all plugin ticks; frames remain live.
    if (this.v.followerMode?.active) return;
    // Signature provenance gate: do not advance simulation time or dispatch
    // ANY model logic stage until late activation has completed.
    if (this.v.logicRunState !== 'active') return;
    this.simTickCount++;
    // Plan 201 (E2): advance the continuous sim clock. In unified DES mode the
    // `simTime` getter overrides this with the executor's event time, so the
    // accumulation is harmless there. plan-2676: nominal - the speed factor is more steps.
    this.v['_simTime'] += dt;
    // Advance generic signal transformations before any model consumer runs.
    // DES owns event-time transitions through its participant instead.
    if (!this.v['_kernel']?.desControl()) this.v.signalStore?.updateScenarioFaults(this.v['_simTime']);

    // Phase B (runtime unification): the kernel-backed executor owns the core
    // subsystem pipeline once a model is loaded. Before that (`kernel` null)
    // the viewer drives the CoreSubsystems stages directly — same order, no
    // transport (there is none yet).
    const kernel = this.v['_getKernel']();

    // Retire previous-tick feedback before any trigger-producing model logic.
    this.v.emit('simulation-tick-start');

    // ── Early (pre-PRE): playback → LogicSteps → IK paths → replay ────────
    // Runs BEFORE interfaces flush incoming PLC signals (TickStage.PRE), so
    // these subsystems see last tick's signals — the historical order.
    if (kernel) {
      kernel.earlyTick(dt);
    } else {
      this.v['_coreSubsystems'].early(dt);
    }

    // ── TickStage.PRE ──────────────────────────────────────────────────────
    // 1. Legacy onFixedUpdatePre-Plugins (defensive snapshot — protects against
    //    a plugin that removes itself mid-iteration, e.g. via disablePlugin).
    for (const p of this.v._snapshotPrePlugins()) {
      callPlugin(p, 'onFixedUpdatePre', dt);
    }
    // 2. SimLoopFacade.onTick(PRE) callbacks — adapters flush incoming PLC signals here.
    this.v['_runTickCallbacks'](TickStage.PRE, dt);

    // ── TickStage.SIM (Core) ───────────────────────────────────────────────
    // Executor tick: drive loop (+ dirty flags + MU diff) → transport →
    // behaviour/material-flow fixedUpdate → visual managers (texture anims,
    // tank, gizmo, pipe). The physics-plugin transport bypass is evaluated per
    // tick inside the ContinuousRunner's gate (drives + visuals keep running).
    if (kernel) {
      kernel.tick(dt);
    } else {
      this.v['_coreSubsystems'].drives(dt);
      refreshCoupledTools();
      this.v['_coreSubsystems'].visuals(dt);
    }

    // 3. SimLoopFacade.onTick(SIM) callbacks — run AFTER all core SIM subsystems
    //    (Drive-Physics + Transport + TankFill + PipeFlow + Gizmo) have updated,
    //    so plugins reading drive positions or MU counts see the current-tick values.
    this.v['_runTickCallbacks'](TickStage.SIM, dt);
    if (!kernel?.desControl()) refreshCoupledTools();

    // 3b. Late pass: DES tween render / consumed-visual sweep (continuous:
    // no-op). Pre-kernel (no model) the BehaviorManager fan-out keeps its
    // historical post-SIM slot — with no model there are no binds, so this is
    // a harmless no-op iteration.
    if (kernel) {
      kernel.lateTick(dt);
    } else {
      this.v.behaviors.tick(dt);
    }

    // ── TickStage.POST ─────────────────────────────────────────────────────
    // 4. Legacy onFixedUpdatePost-Plugins (defensive snapshot).
    for (const p of this.v._snapshotPostPlugins()) {
      callPlugin(p, 'onFixedUpdatePost', dt);
    }
    // 5. SimLoopFacade.onTick(POST) callbacks — recorders, stats, adapter readback.
    this.v['_runTickCallbacks'](TickStage.POST, dt);
    this.v['_progressWiring']?.fixedStep();

    // 6. Render-backend drive bridge (plan-256) — additive, gated. Only when a
    //    non-Three backend is active: mirror the source value to the Omniverse
    //    prim. No effect on the Three path or the signal flush above.
    this.v['_pushRenderBackendDriveValue']();
  }
  _runTickCallbacks(stage: TickStage, dt: number): void {
    // Defensive snapshot (cached in the facade, invalidated on (un)subscribe):
    // a callback may register/unregister callbacks during execution.
    const snapshot = this.v._simLoop._snapshotTicks(stage);
    if (snapshot.length === 0) return;
    for (const entry of snapshot) {
      try {
        entry.callback(dt);
      } catch (e) {
        console.error(`[RVViewer] onTick(${TickStage[stage]}) callback error:`, e);
      }
    }
  }
  _tickOnce(dt: number): void {
    this.v['fixedUpdate'](dt);
    if (!this.v['_kernel']?.desControl()) refreshCoupledTools();
    if (this.v.collisionManager?.flushDue()) this.v.markRenderDirty();
  }
  get simStepHz(): number { return this.v.loop.fixedTimeStepHz; }
}
function activatePreplacedMUs(
  tm: RVTransportManager | null | undefined,
  logicRunState: LogicRunState | undefined,
  mode: string,
): void {
  if (!tm || logicRunState !== 'active' || mode !== 'continuous') return;
  const activate = (tm as Partial<RVTransportManager>).activatePreplaced;
  if (typeof activate === 'function') activate.call(tm);
}

function refreshPlantFeedback(tm: RVTransportManager | null | undefined): void {
  if (!tm) return;
  const mus = (tm as Partial<RVTransportManager>).mus;
  if (!Array.isArray(mus)) return;
  const sensors = (tm as Partial<RVTransportManager>).sensors ?? [];
  const physicsManaged = (tm as Partial<RVTransportManager>).physicsManagedSensors ?? null;
  for (const sensor of sensors) {
    if (physicsManaged !== null && physicsManaged.has(sensor)) continue;
    if (typeof sensor.checkOverlap !== 'function') continue;
    sensor.loadRoots = mus;
    sensor.updateAABB();
    sensor.checkOverlap(mus);
  }
  const zones = (tm as Partial<RVTransportManager>).zones;
  if (zones && zones.size > 0) {
    (tm as Partial<RVTransportManager>).refreshSurfaceBounds?.();
    // All live MUs as candidates — the MU grid is empty after the reset.
    const host = Object.create(tm) as RVTransportManager;
    host.zoneCandidates = (_box, out) => {
      const count = mus.length;
      for (let i = 0; i < count; i++) out[i] = mus[i];
      clearQueryTail(out, count);
      return count;
    };
    for (const zone of zones) {
      if (!zone.isOwner) continue;
      zone.updateBounds();
      zone.updateActivation();
      zone.evaluateDetect(host);
    }
  }
}

function desBoundSceneGeneration(k: SimulationKernel): number | null {
  const exec = k.activeExecutor as unknown as { boundSceneGeneration?: number | null };
  return typeof exec.boundSceneGeneration === 'number' ? exec.boundSceneGeneration : null;
}
