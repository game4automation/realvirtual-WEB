// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ik-path.ts — TypeScript pendant of IKPath.cs (realvirtual Robotics Pro).
 *
 * Orchestrates a robot motion path by sequencing RVIKTarget waypoints. This is
 * the **replay engine** (plan-215 Phase 1): it drives the robot's axis drives to
 * each target's pre-computed `AxisPos` joint angles, with full functional parity
 * for the start/end/wait signal contract and LogicStep triggering.
 *
 * Parity scope:
 *   - PTP motion (synced + unsynced) via the axis drives' own physics, driving
 *     to the baked `AxisPos` joint angles
 *   - LIN motion (InterpolationToTarget === 'Linear'): cartesian straight TCP
 *     line (position lerp, orientation slerp) with a trapezoid speed profile
 *     (LinearSpeedToTarget mm/s, LinearAcceleration mm/s²) and a continuous IK
 *     re-solve per fixed step — mirrors IKPath.cs StartDriveLinear/DriveLinear.
 *     Needs the live WASM solver; without one (tier 'none'), when the free-tier
 *     robot limit is hit, or when a step is unreachable or configuration-jumping
 *     (guard rail, LIN_MAX_STEP_JUMP_DEG), the segment seamlessly falls back to
 *     joint-space PTP replay of the baked AxisPos (replay robustness must never
 *     break). The FIRST target of a path is always PTP,
 *     like Unity's forceFirstPTP (linear from an arbitrary start pose can cross
 *     unreachable IK zones).
 *   - Signal contract: SignalStart (read, rising-edge → startPath), SignalIsStarted
 *     / SignalEnded (written), per-target SetSignal + WaitForSignal + WaitForSeconds
 *   - LoopPath / StartNextPath chaining
 *   - Pick/Place at targets (via RVGrip)
 *   - Start via StartPath (sim start) AND via SignalStart AND via LogicStep_IKPath
 *
 * LIN-LIN zone blending (EnableBlending/BlendRadius): rv-ik-path-blend.ts via the optional provider;
 * mixed/PTP corners are implemented by plan-2502 Phases 1/2 with PTP dynamics and configuration checks.
 * Dynamic axes, blending across Loop/StartNextPath boundaries and the override limiter remain plan-2502b.
 *
 * Per-frame tick: RVViewer ticks all RVIKPath instances once per fixed step,
 * BEFORE the drive loop, so target/positionOverwrite writes apply the same frame.
 */

import { clearRobotReferenceProblems, resolveComp, resolveIKPathTarget } from './rv-ik-path-target';
import type { Object3D } from 'three';
import { MathUtils, Vector3, Quaternion } from 'three';
import type { ComponentSchema, ComponentContext, RVComponent } from './rv-component-registry';
import { registerComponent, loadSchemaFromSpec, queueLateComponentRef } from './rv-component-registry';
import { resolveRobotOrMount } from './rv-robot-mount-resolve';
import { clearRobotMountProblem, reportRobotMountResolution } from './rv-robot-mount-problems';
import { robotTools } from './rv-robot-tools-port';
import { isReleased } from '../rv-release-gate';
import { boundIKPointRobots } from './rv-ik-point-binding';
import { warnRobotPositionFollowers } from './rv-robot-follower-warning';
import { NodeRegistry, type ComponentRef } from './rv-node-registry';
import { clearIkPathRobotProblem, clearProblem, reportIkPathRobotUnresolved, reportIkTargetNoAngles, reportProblem, reportRobotIkAxesUnresolved } from '../hmi/problems-store';
import { isComponentReference } from './rv-node-path-rewrite.mjs';
import {
  createSignalWriter,
  type SignalStore,
  type SignalWriter,
} from './rv-signal-store';
import { isDriveExternallyCommanded, type RVDrive } from './rv-drive';
import { RVIKTarget } from './rv-ik-target';
import { wireBoolSignal } from './rv-signal-wiring';
import { slotBound, slotDeclare, slotUndeclare } from './rv-slot-io';
import { debug } from './rv-debug';
import { ikSolverRegistry, isSerialChain, solveChainForRobot, solveFrameFor, solvePieperForRobot, targetPoseInBase, type CobotSolveOpts, type IKSolution } from './rv-ik-solver';
import type { PathBlendRun } from './rv-path-blend-port';
import { MM_TO_METERS } from './rv-constants';
import { solutionAxisDelta, type SolutionAxisKinds } from './rv-ik-solution-utils';
import { resolveAxisPositions } from './rv-axis-angle-utils';
import { chainFk } from './rv-robot-fk';
import { recordResolvedReference } from './rv-resolved-reference-holders';
import {
  isAnyAxisOwned, axisOwner,
  registerAxisOwnershipParticipant,
} from './rv-axis-ownership';
import { commandAxisPosition, isDynamicAxis } from './rv-axis-contract';
import {
  externalAxisHooks, externalAxisOf, onExternalAxisLinksChanged, type ExternalAxisLink, type ExternalPathDriver,
} from './rv-external-axis-link';
// Type-only — rv-robot-ik imports runtime helpers from this file; a value import
// here would create a cycle. The instance is resolved via the registry at init.
import type { RVRobotIK } from './rv-robot-ik';
import { storedReadOptions } from './rv-carried-root-keys';
import { robotToolState } from './rv-robot-tool-tcp-port';
import { toolChangeAvailability } from './rv-robot-tool-change-port';
import { solveRobotToWorldPose } from './rv-ik-authoring';
import { closestSolutionIndex } from './rv-ik-solution-utils';
import { sameToolChangeConfiguration } from './rv-ik-tool-change-configuration';

export const WORKOBJECT_INPUTS = ['WorkObjectX', 'WorkObjectY', 'WorkObjectZ',
  'WorkObjectA', 'WorkObjectB', 'WorkObjectC', 'WorkObjectValid'] as const;
export const WORKOBJECT_OUTPUTS = ['TrackFault', 'InSync'] as const;

/** Bare and uncoupled paths stay bindable before the robot feature arrives. */
export function declareWorkObjectSlots(path: RVIKPath): void {
  for (const field of WORKOBJECT_INPUTS) slotDeclare(path, field, 'setter', {
    apply: () => robotTools.current?.coupled?.reapply(path, field),
  });
  for (const field of WORKOBJECT_OUTPUTS) slotDeclare(path, field, 'feedback', { initial: false });
}

interface PendingSignalReset { addr: string; at: number; }

/** One occurrence in the authored list. After removal, index denotes the next
 * occurrence (or the end); reorders follow that replacement, inserts at the
 * gap fill it. runIndex always identifies the frozen move's original arrival. */
export interface IKPathTargetCursor { index: number; runIndex: number; removed: boolean; }

type IKPathMotionSource = Pick<RVIKTarget, 'AxisPos' | 'ExternalAxisPos' | 'InterpolationToTarget'
  | 'SpeedToTarget' | 'LinearSpeedToTarget' | 'LinearAcceleration'> & {
    node: Pick<Object3D, 'matrixWorld' | 'userData'>;
    ToolChange?: RVIKTarget['ToolChange'];
    ExpectedTool?: RVIKTarget['ExpectedTool'];
    expectedToolNode?: () => Object3D | null;
    hasExpectedTool?: boolean;
  };

/** Motion inputs captured once per segment/window (plan-2552 J0).
 * Runtime state included in DES snapshots; never written to authored component data.
 * Keep the real target for actions/diagnostics; fallback uses this same destination. */
export class IKPathMotionSnapshot {
  readonly AxisPos: readonly number[];
  readonly ExternalAxisPos: number;
  readonly InterpolationToTarget: RVIKTarget['InterpolationToTarget'];
  readonly SpeedToTarget: number;
  readonly LinearSpeedToTarget: number;
  readonly LinearAcceleration: number;
  readonly matrixWorld: Object3D['matrixWorld'];
  readonly ToolChange: RVIKTarget['ToolChange'];
  readonly ExpectedTool: Object3D | null;
  readonly hasExpectedTool: boolean;
  /** Effective revision at dispatch, independent of the path-start PTP baseline. */
  dispatchToolRevision: number | null = null;

  constructor(target: IKPathMotionSource) {
    this.AxisPos = target.AxisPos.slice();
    this.ExternalAxisPos = target.ExternalAxisPos;
    this.InterpolationToTarget = target.InterpolationToTarget;
    this.SpeedToTarget = target.SpeedToTarget;
    this.LinearSpeedToTarget = target.LinearSpeedToTarget;
    this.LinearAcceleration = target.LinearAcceleration;
    this.matrixWorld = target.node.matrixWorld.clone();
    this.ToolChange = target.ToolChange ?? 'None';
    this.hasExpectedTool = target.hasExpectedTool ?? (target.ExpectedTool != null
      || target.node.userData?.realvirtual?.IKTarget?.ExpectedTool != null);
    const expected = target.ExpectedTool;
    this.ExpectedTool = target.expectedToolNode ? target.expectedToolNode()
      : expected && 'node' in expected ? expected.node : expected ?? null;
  }

  hasReplayAngles(axisCount: number): boolean {
    return axisCount > 0 && this.AxisPos.length === axisCount && this.AxisPos.every(Number.isFinite);
  }
}

export const pathBlendSlot: { createRun: ((path: RVIKPath) => PathBlendRun) | null } = { createRun: null };

/**
 * LIN guard rail: max per-axis angular change (deg) the live solve may request
 * in ONE fixed step (and between the PTP arrival state and the segment-start
 * solution). Normal LIN steps move each joint fractions of a degree; anything
 * near this bound is a solution-branch flip or stale baked data. Exceeding it
 * hands the ENTIRE remaining segment to joint-space PTP replay — the LIN live
 * solve must never make the motion worse than the plain AxisPos replay.
 */
export const LIN_MAX_STEP_JUMP_DEG = 30;

/** Wrapped distance treats full-turn representations as the same pose. */
export function linMaxJump(angles: readonly number[], current: readonly number[], kinds?: SolutionAxisKinds): number {
  let max = 0;
  for (let i = 0; i < angles.length; i++) {
    const d = solutionAxisDelta(angles[i], current[i], i, kinds);
    if (d > max) max = d;
  }
  return max;
}

/** Ordered guards preserve replay's first refusal, including the PTP arrival transition. */
export function linStartCheck(available: boolean, start: readonly number[] | null,
  current: readonly number[], endReachable = true, kinds?: SolutionAxisKinds): string | null {
  if (!available) return 'unavailable';
  if (!start) return 'start-unreachable';
  if (linMaxJump(start, current, kinds) > LIN_MAX_STEP_JUMP_DEG) return 'start-jump';
  return endReachable ? null : 'end-unreachable';
}

/** Same routing prerequisites as replay; budget inspection itself never claims. */
export function linAvailable(robot: RVRobotIK | null, axisCount: number): robot is RVRobotIK {
  return linCapable(robot, axisCount) && ikSolverRegistry.wouldGrantLiveSolve(robot.node.uuid);
}

/**
 * The solver capability half of {@link linAvailable}, without the live-solve budget. A snapshot restore checks the
 * budget against the claim set the restore projects, not against the claims the live run still holds.
 */
export function linCapable(robot: RVRobotIK | null, axisCount: number): robot is RVRobotIK {
  if (!robot) return false;
  if (axisCount !== 6) {
    const chain = robot.getJointChain();
    return isSerialChain(chain) && chain.axisCount === axisCount && ikSolverRegistry.canSolveChain;
  }
  return (!!robot.getOpwParams() || (robot.WristType === 'NonSpherical' && robot.hasToolTcp()) || (robot.WristType === 'Spherical' && !!robot.getOpwAdapter?.()))
    && (robot.WristType === 'NonSpherical' ? ikSolverRegistry.canSolveCobot && !!robot.getJointChain() : ikSolverRegistry.available);
}

/** Shared numerical step, with caller-owned buffers for the runtime hot path. */
export function linSolveStep(robot: RVRobotIK, pos: [number, number, number], quat: [number, number, number, number],
  seed: number[], warm: Float64Array, opts: CobotSolveOpts): number[] | null {
  const params = robot.getOpwParams();
  const serial = isSerialChain(robot.getJointChain());
  if (!serial && !params && !robot.hasToolTcp() && robot.WristType === 'NonSpherical') return null;
  for (let i = 0; i < robot.getAxisDrives().length; i++) warm[i] = seed[i];
  let sols: IKSolution[] | null = null;
  if (serial) {
    opts.opw = undefined; opts.warmStart = warm;
    sols = solveChainForRobot(robot, pos, quat, opts);
  } else if (robot.WristType === 'NonSpherical') {
    const chain = robot.getJointChain();
    if (chain && ikSolverRegistry.canSolveCobot) {
      opts.opw = params ?? undefined; opts.warmStart = warm;
      sols = ikSolverRegistry.solveCobot(chain, pos, quat, opts);
    }
  } else sols = solvePieperForRobot(robot, pos, quat);
  return sols ? ikSolverRegistry.selectClosest(sols, seed, robot.getAxisDrives()) : null;
}

export interface LinProfileState { distance: number; position: number; speed: number; decel: boolean; }

const linDecel = (v: number, r: number, dt: number, q: number): number => {
  const p = r / dt, n = Math.max(1, Math.ceil((2 * p + v - q) / (v + q) - 1e-9)), d = 2 * (n * v - p) / (n * (n + 1));
  return v > 0 && r > 0 && dt > 0 && n <= 1 + 2 * p / v + 1e-9 && d <= q * (1 + 1e-9) ? v - Math.max(d, 0) : -1;
};

/** WEB ends on distance with a re-computed deceleration (LOP #522), Unity may still snap.
 *  The schedule assumes a constant dt; a dt change while braking falls back to v - a*dt.
 *  `globalOverride` is an extra profile-speed factor; the path callers pass 1 since
 *  plan-2676 (the global simulation speed is more fixed steps, not a faster profile). */
export function linProfileStep(state: LinProfileState, speedMm: number, accelMm: number,
  dt: number, speedOverride: number, globalOverride: number, out: LinProfileState): number {
  const override = globalOverride * MathUtils.clamp(speedOverride, 0.0001, 10);
  const vMax = (Math.max(speedMm, 0.0001) / MM_TO_METERS) * override;
  const accel = Math.max(accelMm, 0.0001) / MM_TO_METERS;
  const r = Math.max(state.distance - state.position, 0), q = accel * dt, v = state.speed, D = state.distance;
  let decel = state.decel, speed = v < vMax ? Math.min(vMax, v + q) : vMax;
  decel ||= v > 0 && linDecel(speed, r - speed * dt, dt, q) < 0;
  if (decel && (speed = linDecel(v, r, dt, q)) < 0) speed = Math.max(v - q, 0);
  const position = state.position + speed * dt, end = D <= 1e-9 || position >= D - 1e-12 || speed <= 1e-12;
  out.distance = D; out.position = end ? D : position; out.speed = end ? 0 : speed; out.decel = decel;
  return end ? 1 : position / D;
}

export interface IKPathRunEvent {
  readonly type: 'started' | 'target-reached' | 'target-skipped' | 'lin-fallback' | 'finished' | 'cancelled' | 'held';
  readonly runSeq: number;
  readonly index?: number;
  readonly reason?: string;
}

/**
 * plan-2585: the ONE release of self starts (StartPath, SignalStart) for the plain and the coupled run.
 * A sample path (Role = Sample) starts by itself only with the gate `path.visual` and while its robot has
 * no program of its own; an explicit start (ik.path.run, LogicStep, StartNextPath) is never gated here.
 */
export function autoStartAllowed(path: RVIKPath): boolean {
  return path.Role !== 'Sample' || isReleased('path.visual') && robotTools.current?.sample?.autoStart(path) === true;
}

export class RVIKPath implements RVComponent {
  private _toolBaselines = new Map<Object3D, number>();
  private _toolHold: string | null = null;
  get toolChangeFailure(): string | null { return this._toolHold; }

  /** The authored joints are a configuration reference; never mutate them. */
  ptpAngles(target: RVIKTarget, motion = this._activeSegment ?? new IKPathMotionSnapshot(target)): readonly number[] | null {
    return this.toolChangedSinceStart() ? this.solveToolChangePtp(motion) : motion.AxisPos;
  }

  private solveToolChangePtp(target: IKPathMotionSnapshot): number[] | null {
    const robot = this._robot;
    if (!robot || !target.hasReplayAngles(this._axisDrives.length)) return null;
    const solved = solveRobotToWorldPose(robot, target.matrixWorld, target.AxisPos, undefined,
      { external: { mode: 'Fixed', valueMm: target.ExternalAxisPos } });
    const chain = robot.getJointChain();
    if (!chain) return null;
    const candidates = solved.solutions.filter(angles => sameToolChangeConfiguration(chain, target.AxisPos, angles));
    const index = closestSolutionIndex(candidates, target.AxisPos, this._axisDrives);
    return solved.reachable && index >= 0 ? candidates[index] : null;
  }

  /** A chain inherits the original revision even when the tool changes back. */
  toolChangedSinceStart(): boolean {
    if (!this._robot || !this._registry) return false;
    const baseline = this._toolBaselines.get(this._robot.node);
    return baseline !== undefined && robotToolState(this._robot.node, this._registry).revision !== baseline;
  }

  holdForToolChange(code: string): false {
    if (this._toolHold) return false;
    this._toolHold = code;
    this._activeMoving = false;
    this._linActive = false;
    this._blend?.abort('tool-change');
    reportProblem({ id: `tool-change:${this._nodePath}`, code, severity: 'warning', title: 'IKPath tool change held',
      detail: `${this.node.name}, target ${this.NumTarget}: ${code}. Restart the path or reset to retry.`, nodePath: this._nodePath });
    this.emitRun('held', this.NumTarget, code);
    return false;
  }

  /** Shared by the ordinary dispatcher and every enqueued blend segment. */
  precheckTool(target: RVIKTarget, motion: IKPathMotionSnapshot | null = this._activeSegment): boolean {
    if (this._toolHold) return false;
    // Controller dispatch can precede a motion snapshot. Only that route reads
    // the live assertion; a frozen null expectation must stay null.
    const hasExpectedTool = motion ? motion.hasExpectedTool : target.ExpectedTool != null
      || target.node.userData?.realvirtual?.IKTarget?.ExpectedTool != null;
    if (hasExpectedTool) {
      const expected = motion ? motion.ExpectedTool : target.expectedToolNode();
      if (!expected || !this._registry || !this._robot
        || robotToolState(this._robot.node, this._registry).tool !== expected)
        return this.holdForToolChange('tool-change-unexpected-tool');
    }
    if ((motion?.ToolChange ?? target.ToolChange) !== 'None') {
      const unavailable = this._robot ? toolChangeAvailability(this._robot) : 'tool-change-unavailable';
      if (unavailable) return this.holdForToolChange(unavailable);
      if (!target.ToolSeat || target.Pick || target.Place || target.PickAndPlace)
        return this.holdForToolChange('tool-change-invalid-tool');
    }
    return true;
  }
  private readonly _plannedTools = new Map<RVIKTarget, IKPathMotionSnapshot>();
  private readonly _deferredToolChanges = new Set<RVIKTarget>();

  planToolChanges(targets: readonly RVIKTarget[], motions: readonly IKPathMotionSnapshot[]): void {
    this._plannedTools.clear();
    targets.forEach((target, i) => {
      this._plannedTools.set(target, motions[i]);
      this._deferredToolChanges.delete(target);
    });
    this.reportDeferredToolChanges();
  }

  private observePlannedToolChanges(): void {
    if (!this.PathIsActive || !this._plannedTools.size) return;
    const before = this._deferredToolChanges.size;
    // Reuse the prototype visitor: no entry pairs, iterator or tick closure.
    this._plannedTools.forEach(this.observePlannedToolChange, this);
    if (this._deferredToolChanges.size !== before) this.reportDeferredToolChanges();
  }

  private observePlannedToolChange(motion: IKPathMotionSnapshot, target: RVIKTarget): void {
    if (target.ToolChange === motion.ToolChange) return;
    this._deferredToolChanges.add(target);
    // The notice lasts until replanning/reset, even if the field is edited back.
    // Already-notified targets need no further reads in this planning window.
    this._plannedTools.delete(target);
  }

  private reportDeferredToolChanges(): void {
    const id = `ik-path-tool-change-deferred:${this._nodePath}`;
    if (!this._deferredToolChanges.size) { clearProblem(id); return; }
    reportProblem({ id, code: 'ik-path-tool-change-deferred', severity: 'info',
      title: 'Tool change applies from the next planning',
      detail: `Tool change at ${[...this._deferredToolChanges].map(t => t.node.name).join(', ')} applies from the next run.`,
      nodePath: this._nodePath });
  }

  recordToolDispatch(motion: IKPathMotionSnapshot): void {
    // Ownership/live resumes re-dispatch the frozen motion with the current tool.
    if (this._robot && this._registry)
      motion.dispatchToolRevision = robotToolState(this._robot.node, this._registry).revision;
  }

  toolChangedSincePreviousDispatch(): boolean {
    const revision = this._segmentStart?.dispatchToolRevision;
    return revision != null && !!this._robot && !!this._registry
      && robotToolState(this._robot.node, this._registry).revision !== revision;
  }

  private _runSeq = 0;
  private readonly _runListeners = new Set<(event: IKPathRunEvent) => void>();
  private _observedTarget: 'moved' | 'skipped-no-angles' | null = null;

  /** Identity survives reset so a restarted LogicStep cannot impersonate an old run. */
  get runSeq(): number { return this._runSeq; }

  addRunListener(fn: (event: IKPathRunEvent) => void): () => void {
    this._runListeners.add(fn);
    return () => { this._runListeners.delete(fn); };
  }

  private emitRun(type: IKPathRunEvent['type'], index?: number, reason?: string): void {
    // Both replay and coupled paths announce activation here, even without listeners.
    if (type === 'started') this.reportPause(this.PathIsActive && this._ownershipPaused);
    if (!this._runListeners.size) return;
    const event: IKPathRunEvent = { type, runSeq: this._runSeq, index, reason };
    for (const fn of this._runListeners) {
      // Observers must never interrupt motion, signal writes or path chaining.
      try { fn(event); } catch (e) { console.warn('[RVIKPath] Run listener failed', e); }
    }
  }

  // Loaded from the rv-ODT specification (schema/v1/rv-odt.json, plan-187).
  // Path is listed so it shows in the inspector (rendered by a custom
  // reorderable-list field renderer). The runtime target list is resolved from
  // raw node extras in init(), NOT from this instance field (resolveComponentRefs
  // rewrites it to a path-string array — unused).
  // StartNextPath is resolved from authored extras, including after field edits/history.
  static readonly schema: ComponentSchema = loadSchemaFromSpec('IKPath');

  readonly node: Object3D;
  isOwner = true;

  // ── Authoring properties (parity with IKPath.cs) ──
  RobotIK: RVRobotIK | null = null;
  SpeedOverride = 1;
  SetNewTCP = false;
  DrawPath = true;
  DrawTargets = true;
  DebugPath = false;
  DebugBlending = false;
  StartPath = false;
  LoopPath = false;
  SignalStart: string | null = null;
  SignalHold: string | null = null;
  // plan-2561 R1: declared/loadable now; coordinated-motion runtime follows in R2.
  WorkObjectX: string | null = null;
  WorkObjectY: string | null = null;
  WorkObjectZ: string | null = null;
  WorkObjectA: string | null = null;
  WorkObjectB: string | null = null;
  WorkObjectC: string | null = null;
  WorkObjectValid: string | null = null;
  WorkObjectHomePos = new Vector3(); // glTF-frame mm, shared unityCoords boundary.
  WorkObjectHomeRot = new Quaternion(); // glTF-frame quaternion, shared unityEuler boundary.
  TrackJumpLimit = 50;
  TrackJumpLimitRot = 10;
  InSyncTolerance = 1;
  InSyncToleranceRot = 0.5;
  CarriageFollowMode: 'Off' | 'Ratio' | 'External' = 'Off';
  CarriageFollowRatio = 0.6;
  CarriageLag = 0;
  CarriageReserve = false;
  get carriageTracking() { return robotTools.current?.coupled?.carriageTracking(this) ?? null; }
  /** plan-2585 (web-only): `Sample` = the example path of a library robot; it yields to an own program. */
  Role: 'Program' | 'Sample' = 'Program';
  TrackFault: string | null = null;
  InSync: string | null = null;
  SignalIsStarted: string | null = null;
  SignalEnded: string | null = null;

  // ── Runtime status (read-only; surfaced via getLiveState) ──
  PathIsActive = false;
  PathIsFinished = false;
  NumTarget = 0;
  CurrentTarget: RVIKTarget | null = null;
  LastTarget: RVIKTarget | null = null;
  WaitForSignal = false;

  // ── Resolved in init() ──
  private _path: RVIKTarget[] = [];
  private _startNextPath: RVIKPath | null = null;
  private _axisDrives: RVDrive[] = [];
  private _store: SignalStore | null = null;
  private _context: ComponentContext | null = null;
  private _signalsInitialized = false;
  private readonly _authoredSignalSlots = new Set<string>();
  private _writer: SignalWriter | null = null;
  private _signalStartAddr: string | null = null;
  private _signalIsStartedAddr: string | null = null;
  private _signalEndedAddr: string | null = null;
  private _unsubStart: (() => void) | null = null;
  private _startSignalValue = false;
  private _signalHoldAddr: string | null = null;
  private _unsubHold: (() => void) | null = null;
  private _holdSignalValue = false;
  private _signalHeld = false;
  private readonly _heldDrives = new Set<RVDrive>();
  private _holdAxisWentExternal = false;

  // ── Internal state machine ──
  private _simTime = 0;
  private _startBefore = false;
  private _autoStartAllowedBefore = true;
  private _autoStartPending = true;
  /** plan-2585: the start cause, runtime only - true = StartPath/SignalStart (kept across loop and rail wait). */
  private _autoStarted = false;
  /** The next startPath() is a self start (or its continuation); read once by startPath. */
  _autoCall = false;
  get autoStarted(): boolean { return this._autoStarted; }
  private _resumeAfterHold = false;
  private _waitForStartTimer = 0;
  private _checkNextTargetTimer = 0;
  private _activeMoving = false;
  private _activeSegment: IKPathMotionSnapshot | null = null;
  /** Frozen predecessor, retained across ownership/live resumes and DES restore. */
  private _segmentStart: IKPathMotionSnapshot | null = null;
  private _targetCursor: IKPathTargetCursor | null = null;
  private _targetCursors = new Set<IKPathTargetCursor>();
  private _blend: PathBlendRun | null = null;
  private _waitSignalAddr: string | null = null;
  private _pendingReset: PendingSignalReset | null = null;
  get hasPendingWork(): boolean { return this._pendingReset !== null || this._waitForStartTimer > 0; }
  private _warnedNoDrives = false;
  /** Kept for the per-target diagnosis (target node paths). */
  private _registry: NodeRegistry | null = null;
  private _pathEvents: ComponentContext['events'];
  private _notifiedTargets: readonly RVIKTarget[] = [];
  /** Resolved once in `init()` — the Problems entries key and display on it. */
  private _nodePath = '';
  private _ownershipPaused = false;
  /** Latest event state; the lazy reporter reconciles this after loading. */
  claimPaused = false;
  /** A refused start survives claim release until the next tick; never snapshotted. */
  private _claimStart = false;
  /** Runtime-only explanation, formatted by the lazy reporter. */
  pausedBy: string | null = null;
  private _ownershipUnregister: (() => void) | null = null;
  private _unbindEvents: Array<() => void> = [];

  // ── LIN (cartesian) segment state — poses in the robot-local solve frame
  //    (`'chain'` or `'unity'`; see targetPoseInBase / solveFrameFor). ──
  private _robot: RVRobotIK | null = null;
  private _robotNode: Object3D | null = null;
  private _linActive = false;
  private _linTarget: RVIKTarget | null = null;
  private _linResume: Float64Array | null = null;
  private readonly _linStartPos = new Vector3();
  private readonly _linStartQuat = new Quaternion();
  private readonly _linEndPos = new Vector3();
  private readonly _linEndQuat = new Quaternion();
  private readonly _linProfile: LinProfileState = { distance: 0, position: 0, speed: 0, decel: false };
  private _linDist = 0;   // segment length [m]
  private _linPos = 0;    // distance travelled [m]
  private _linSpeed = 0;  // current speed [m/s]
  private _linDecel = false; // latched deceleration flag (IKPath.cs lineardeceleration)
  // Reusable unwrapped PTP destinations (per-target, not per-frame).
  private readonly _ptpDest: number[] = [];
  /**
   * plan-673 Phase 4 — per-axis setpoint speed (drive units/s) of a PTP segment
   * on a DYNAMIC axis. Empty while every axis of this path is kinematic.
   *
   * A dynamic axis cannot use the drive's own motion profile: with
   * `positionOverwrite` set, `updateMotion()` returns at the overwrite branch
   * before the profile runs, so `startMove()` would arm a profile that never
   * executes and the axis would simply never move. The planner therefore
   * generates the setpoint RAMP itself — one velocity-limited setpoint per
   * tick, which is also what a real controller sends. Commanding the
   * destination in one step instead would be a 180-degree step input into a
   * force-limited servo.
   */
  private readonly _ptpRampSpeed: number[] = [];
  /** True while a PTP setpoint ramp is running on at least one dynamic axis. */
  private _ptpRampActive = false;
  // Reusable solver inputs — no allocation in the per-step hot path.
  private readonly _p3: [number, number, number] = [0, 0, 0];
  private readonly _q4: [number, number, number, number] = [0, 0, 0, 1];
  private _warm = new Float64Array(0);
  private readonly _seed: number[] = [];
  private readonly _cobotOpts: CobotSolveOpts = {};
  private readonly _stepPos = new Vector3();
  private readonly _stepQuat = new Quaternion();

  // ── External axis (rail) - plan-2397 2.7a. Everything below is inert while `_ext` is null, which is the case
  //    for every robot without an `ExternalAxis` (F15: those keep today's branch bit for bit). ──
  private _ext: ExternalAxisLink | null = null;
  private _extUnsubscribe: (() => void) | null = null;
  /** The drives this path moves and must own: the robot's axes, plus the rail drive when there is one. */
  // External follow omits the rail. Retain the old binding until cancellation.
  private _ownedDrives: RVDrive[] = [];
  /** The rail segment driver (loaded with the feature); null until the first segment on a robot with an external axis. */
  private _extDriver: ExternalPathDriver | null = null;
  /** Deferred start: wait for external-axis activation, then retry. */
  private _railWait = false;
  private _cancelReason: string | undefined;
  /** plan-2404 Phase 2c (K1): the drives whose robot-motion record this run holds as owner (null: none); written by
   *  the lazy rv-robot-motion-epoch.ts through robotTools.pathMotion at start and every end. */
  motionDrives: readonly RVDrive[] | null = null;

  /** True while the robot has no rail link yet but the activation of the external-axis feature is in flight. */
  private railPending(): boolean { return this._ext === null && this._robot?.externalAxisDeclared() === true; }

  private reportRailWait(on: boolean): void {
    const id = `ik-path-external-axis-pending:${this._nodePath}`;
    if (!on) { clearProblem(id); return; }
    reportProblem({ id, severity: 'info', code: 'ik-path-external-axis-pending',
      title: `IKPath "${this.node.name}" waits for the external axis`,
      detail: 'The path start was held: the external axis of this robot is still being activated. The path starts when it is ready.',
      nodePath: this._nodePath });
  }

  /** Cancel the run with a named reason (the run event carries it; the external-axis driver uses it for a changed configuration). */
  cancelWithReason(reason: string, preserveExternalCommands = false): void {
    this._cancelReason = reason;
    try { this.cancel(preserveExternalCommands); } finally { this._cancelReason = undefined; }
  }

  constructor(node: Object3D) {
    this.node = node;
  }

  init(context: ComponentContext): void {
    const registry = context.registry;
    this._registry = registry;
    this._pathEvents = undefined;
    this._nodePath = registry.getPathForNode(this.node) ?? NodeRegistry.computeNodePath(this.node);
    this._store = context.signalStore;
    this._context = context;
    this._writer = createSignalWriter(
      context.signalStore,
      `component:IKPath:${this.node.name}`,
      'component',
    );
    declareWorkObjectSlots(this);

    // Read object refs DIRECTLY from node extras. We must NOT read them from
    // instance fields: resolveComponentRefs() (run by the loader before init)
    // iterates every instance property and rewrites ref-holding fields —
    // ref arrays become path-string arrays and single non-signal refs become
    // null — so any captured ref field is already corrupted by now. The raw
    // node.userData.realvirtual extras are untouched and authoritative.
    const raw = (this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['IKPath'] ?? {};
    this._authoredSignalSlots.clear();
    for (const slot of ['SignalStart', 'SignalHold', 'SignalIsStarted', 'SignalEnded']) {
      if (Object.prototype.hasOwnProperty.call(raw, slot)) this._authoredSignalSlots.add(slot);
    }

    // Resolve the ordered target list from raw extras.
    this.rebuildTargets(registry);
    this._pathEvents = context.events;

    // Resolve the chained path.
    clearRobotReferenceProblems(registry, this.node, 'IKPath', 'StartNextPath');
    const nextRef = raw['StartNextPath'];
    if (isRef(nextRef)) {
      this._startNextPath = resolveComp<RVIKPath>(registry, 'IKPath', nextRef, this.node, 'IKPath', 'StartNextPath');
    }
    recordResolvedReference(this, registry, this.node, 'IKPath', { StartNextPath: this._startNextPath }, true);

    this.reapplyConfig('RobotIK');
    // plan-2397: the external axis arrives with the on-demand feature, possibly after this path was bound.
    this._extUnsubscribe?.();
    this._extUnsubscribe = onExternalAxisLinksChanged(() => this.reapplyConfig('RobotIK'));
    for (const off of this._unbindEvents) off();
    this._unbindEvents = [];
    if (context.events) {
      // Removal is announced BEFORE the occurrence is unregistered. Unbind
      // directly; re-resolving here would still find the departing robot (R3).
      this._unbindEvents.push(context.events.on('layout-content-removed', (event) => {
        const root = (event as { root: Object3D }).root;
        // Host teardown is synchronous after this pre-removal notification.
        // Re-read after unregistering, also when an ambiguous mount was unbound.
        const ref = this.robotReference();
        if (isRef(ref) && ref.componentType === 'AssetSocket') queueMicrotask(() => {
          if (this._registry === registry) this.reapplyConfig('RobotIK');
        });
        for (let n: Object3D | null = this._robot?.node ?? null; n; n = n.parent) {
          if (n === root) { this.unbindRobot(this._robot!); break; }
        }
      }));
      this._unbindEvents.push(context.events.on('layout-content-added', () => {
        this.reapplyConfig('RobotIK');
      }));
      this._unbindEvents.push(context.events.on('placements-materialized', () => {
        this.reapplyConfig('RobotIK');
      }));
      this._unbindEvents.push(context.events.on('socket-swap-completed', () => this.reapplyConfig('RobotIK')));
      // Direct robot removal/reconstruction follows the same engine events.
      this._unbindEvents.push(context.events.on('editor-structure-changed', () => this.reapplyConfig('RobotIK')));
      this._unbindEvents.push(context.events.on('component-reloaded', () => this.reapplyConfig('RobotIK')));
      this._unbindEvents.push(context.events.on('component-field-changed', (e) => {
        const ref = this.robotReference();
        if (/^RobotIK(?:_\d+)?$/.test(e.componentType)
          || (isRef(ref) && ref.componentType === 'AssetSocket' && /^(AssetReference|AssetOverrides)(?:_\d+)?$/.test(e.componentType))) this.reapplyConfig('RobotIK');
      }));
      this._unbindEvents.push(context.events.on('model-cleared', () => this.dispose()));
    }

    this.rebindSignals(true);

    debug('loader',
      `  IKPath: ${this.node.name} targets=${this._path.length} axes=${this._axisDrives.length}` +
      ` start=${this.StartPath} loop=${this.LoopPath}`);
  }

  private rebindSignals(force = false): void {
    // Signal addresses (already resolved to strings by resolveComponentRefs).
    this._signalIsStartedAddr = typeof this.SignalIsStarted === 'string' ? this.SignalIsStarted : null;
    this._signalEndedAddr = typeof this.SignalEnded === 'string' ? this.SignalEnded : null;
    const nextStart = typeof this.SignalStart === 'string' ? this.SignalStart : null;
    if (!this._store) return;
    const nextHold = typeof this.SignalHold === 'string' ? this.SignalHold : null;
    if (force || !this._signalsInitialized || nextHold !== this._signalHoldAddr) {
      this._unsubHold?.();
      this._signalHoldAddr = nextHold;
      this._holdSignalValue = false;
      this._unsubHold = wireBoolSignal(this._store, nextHold,
        value => { this._holdSignalValue = value; },
        `IKPath "${this.node.name}": SignalHold`, this._context?.reapply,
        { instance: this, field: 'SignalHold' }).unsubscribe;
    }
    if (!force && this._signalsInitialized && nextStart === this._signalStartAddr) return;
    this._signalsInitialized = true;
    this._unsubStart?.();
    this._signalStartAddr = nextStart;
    this._startSignalValue = false;

    // Subscribe to SignalStart (PLCOutputBool: PLC writes, viewer reads).
    //
    // plan-427 F10 — the one slot that must distinguish a replay from a change.
    // `SignalStart` is edge-detected in fixedUpdate (`_startBefore`), and
    // `reset()` clears `_startBefore`. Re-applying a level that has been held
    // `true` since before the reset would therefore look like a fresh rising
    // edge and start the robot program by itself. On a replay we only
    // re-synchronise the edge BASELINE — the same value the next tick would
    // have computed — so a genuine false→true afterwards still starts the path.
    this._unsubStart = wireBoolSignal(
      this._store, this._signalStartAddr,
      (v, ctx) => {
        this._startSignalValue = v;
        if (ctx?.replay) this._startBefore = this.StartPath || v;
      },
      `IKPath "${this.node.name}": SignalStart`,
      this._context?.reapply,
    ).unsubscribe;
  }

  onSceneReady(): void {
    this.reapplyConfig('RobotIK');
  }

  /** Read authored configuration, never the field rewritten by reference resolution. */
  private robotReference(): unknown {
    return this.node.userData?.realvirtual?.['IKPath']?.['RobotIK'];
  }

  reapplyConfig(fieldName?: string): void {
    const registry = this._registry;
    if (!registry) return;
    robotTools.current?.coupled?.reapply(this, fieldName);
    if (!fieldName || ['SignalStart', 'SignalHold', 'SignalIsStarted', 'SignalEnded'].includes(fieldName)) {
      const raw = this.node.userData?.realvirtual?.IKPath;
      // init() consumes the resolved instance slots, including programmatic
      // bindings. Only an authored clear/unset should remove one of them.
      // Remember presence so undoing the first binding also unsubscribes it.
      for (const slot of ['SignalStart', 'SignalHold', 'SignalIsStarted', 'SignalEnded'] as const) {
        const authored = Object.prototype.hasOwnProperty.call(raw ?? {}, slot);
        if ((fieldName === slot || authored || this._authoredSignalSlots.has(slot)) && raw?.[slot] == null) this[slot] = null;
        if (authored) this._authoredSignalSlots.add(slot);
        else this._authoredSignalSlots.delete(slot);
      }
      this.rebindSignals();
    }
    if (!fieldName || fieldName === 'Path') this.rebuildTargets(registry);
    if (!fieldName || fieldName === 'StartNextPath') {
      clearRobotReferenceProblems(registry, this.node, 'IKPath', 'StartNextPath');
      const nextRef = this.node.userData?.realvirtual?.IKPath?.StartNextPath;
      this._startNextPath = isRef(nextRef) ? resolveComp<RVIKPath>(registry, 'IKPath', nextRef, this.node, 'IKPath', 'StartNextPath') : null;
      recordResolvedReference(this, registry, this.node, 'IKPath', { StartNextPath: this._startNextPath }, true);
    }
    if (fieldName && fieldName !== 'RobotIK' && fieldName !== 'CarriageFollowMode') return;
    const ref = this.robotReference();
    const empty = ref === undefined || ref === null;
    const resolution = resolveRobotOrMount(registry, ref, { node: this.node, component: 'IKPath', field: 'RobotIK' });
    const robot = empty ? registry.findInParent<RVRobotIK>(this.node, 'RobotIK')
      : resolution?.state === 'robot' ? resolution.robot : null;
    // Replay needs the authored Axis[] even before a RobotIK instance exists.
    // Only an empty reference inherits; an explicit miss must stay unbound.
    let robotNode = robot?.node ?? null;
    if (empty && !robotNode) {
      for (let n: Object3D | null = this.node; n; n = n.parent) {
        if (n.userData?.realvirtual?.['RobotIK']) { robotNode = n; break; }
      }
    }
    this.bindRobot(robot, robotNode);
    if (isRef(ref)) {
      queueLateComponentRef(this as unknown as Record<string, unknown>, 'RobotIK', ref, registry, undefined, this.node,
        storedReadOptions(this.node, 'IKPath', 'RobotIK', ref));
    }
    clearIkPathRobotProblem(this._nodePath);
    clearRobotMountProblem(this._nodePath, 'IKPath');
    if (isRef(ref) && ref.componentType === 'AssetSocket' && resolution) {
      reportRobotMountResolution(resolution, this._nodePath, 'IKPath');
    } else if (!empty && !robot && resolution?.state !== 'pending' && resolution?.state !== 'disabled') {
      reportIkPathRobotUnresolved({ nodePath: this._nodePath, label: this.node.name, written: JSON.stringify(ref) });
    }
  }

  /** Robot and ordered drives change together, independent of component init order. */
  private bindRobot(robot: RVRobotIK | null, robotNode: Object3D | null = robot?.node ?? null): void {
    const drives = robotNode && this._registry ? resolveAxisDrivesFromNode(this._registry, robotNode) : [];
    const ext = externalAxisOf(robot);
    this.RobotIK = robot;
    if (robot === this._robot && robotNode === this._robotNode && drives.length === this._axisDrives.length
      && drives.every((drive, i) => drive === this._axisDrives[i]) && ext === this._ext
      && (!ext || this._ownedDrives.includes(ext.drive) === !(this.workObjectBound && this.CarriageFollowMode === 'External'))) return;
    const keepHold = this._signalHeld && this.holdInputActive();
    // Initial binding must leave StartPath's first rising edge armed.
    if (this._runSeq > 0 && !this._railWait) this._ext && this._extDriver ? this._extDriver.cancelForConfigChange('external-axis-config-changed: robot, joint or rail assignment changed during the run.') : this.cancel();
    this._ownershipUnregister?.();
    this._robot = robot;
    this._robotNode = robotNode;
    this._axisDrives = drives;
    this._ext = ext;
    // Without an external axis the owned set IS the axis list (same array: nothing changes for F15).
    this._ownedDrives = ext && !(this.workObjectBound && this.CarriageFollowMode === 'External') ? [...drives, ext.drive] : drives;
    if (this._warm.length !== drives.length) this._warm = new Float64Array(drives.length);
    this._warnedNoDrives = false;
    this.reportPause();
    this._ownershipPaused = false;
    const path = this;
    this._ownershipUnregister = registerAxisOwnershipParticipant({
      label: this.node.name, owner: this, get drives() { return path._ownedDrives; },
      activeRefusal: `IKPath '${this.node.name}' is running`,
      isActive: () => this.PathIsActive,
      pause: () => this.pauseForAxisOwnership(),
      resume: () => this.resumeAfterAxisOwnership(),
    });
    // Configuration changes retain their existing cancellation semantics, but
    // a still-high Hold also covers newly linked local axes until release.
    this.setSignalHeld(keepHold && this.PathIsActive && !this._ownershipPaused && !isAnyAxisOwned(this._ownedDrives));
  }

  /** Called before a robot is disposed; its authored address survives removal. */
  unbindRobot(robot: RVRobotIK): void {
    if (this._robot !== robot) return;
    this.bindRobot(null);
    const ref = this.robotReference();
    if (isRef(ref) && ref.componentType === 'AssetSocket') {
      clearIkPathRobotProblem(this._nodePath);
      clearRobotMountProblem(this._nodePath, 'IKPath');
    } else if (ref != null) reportIkPathRobotUnresolved({
      nodePath: this._nodePath, label: this.node.name, written: JSON.stringify(ref),
    });
  }

  /** How many axes the bound RobotIK DECLARES — so the diagnosis can tell
   *  "nothing was assigned" apart from "what was assigned did not resolve". */
  private declaredAxisCount(): number {
    const axis = this._robotNode?.userData?.realvirtual?.['RobotIK']?.['Axis'];
    return Array.isArray(axis) ? axis.length : 0;
  }

  // ── Lifecycle ──────────────────────────────────────────────────

  startPath(toolBaselines?: Map<Object3D, number>): void {
    if (this.workObjectBound) {
      this.bindRobot(this._robot, this._robotNode);
      if (robotTools.current?.coupled) robotTools.current.coupled.start(this);
      else reportProblem({ id: `ikpath-workobject:${this._nodePath}`, code: 'ikpath-workobject-runtime-unavailable',
        severity: 'warning', title: 'Coupled IKPath runtime unavailable',
        detail: 'The robot-tools feature or its coupled runtime port is not loaded, so a path with bound WorkObject slots cannot start.',
        nodePath: this._nodePath });
      return;
    }
    this._autoStarted = this._autoCall; this._autoCall = false;
    this._autoStartPending = false;
    if (this.robotReference() != null && !this._robot) return;
    if (this.PathIsActive) return;
    this._toolBaselines = toolBaselines ?? new Map();
    // A direct start takes over the tools' own soft claims (point pose, Jog) as before.
    if (this._ownershipPaused && !this._autoStarted) robotTools.current?.pathClaim?.(this);
    this._claimStart = this._ownershipPaused;
    if (this._claimStart) {
      this.PathIsFinished = false;
      this.reportPause(true); return;
    }
    // plan-2397 second rework (D): a rail whose feature is still activating is waited for, never driven without.
    if (this.railPending()) {
      const reason = this._robot!.externalAxisRefusal();
      if (reason) {
        this._railWait = false; this.reportRailWait(false);
        reportProblem({ id: `ik-path-external-axis-unavailable:${this._nodePath}`, severity: 'warning',
          code: reason.startsWith('external-axis-load-failed:') ? 'ik-path-external-axis-load-failed' : 'ik-path-external-axis-unavailable', title: 'IKPath external axis unavailable', detail: reason, nodePath: this._nodePath });
        // A refused start still owns a run number so waiting callers receive its terminal event.
        this._runSeq++;
        this.cancelWithReason(reason);
        this.emitRun('cancelled', undefined, reason); return;
      }
      this._railWait = true; this.reportRailWait(true); return;
    }
    this._railWait = false;
    this.reportRailWait(false);
    const refusal = robotTools.current?.pathStart(this);
    if (refusal) { this._runSeq++; this.emitRun('cancelled', undefined, refusal); return; }
    if (this._registry && this._robot) warnRobotPositionFollowers(this._registry, this._robot);
    this._runSeq++;
    this._toolHold = null;
    clearProblem(`tool-change:${this._nodePath}`);
    const visited = new Set<RVIKPath>();
    for (let path: RVIKPath | null = this; path && !visited.has(path); path = path.nextPath) {
      visited.add(path);
      if (path._robot && path._registry && !this._toolBaselines.has(path._robot.node))
        this._toolBaselines.set(path._robot.node, robotToolState(path._robot.node, path._registry).revision);
    }
    this.PathIsActive = true;
    robotTools.current?.pathMotion?.(this, this._ownedDrives);
    this.PathIsFinished = false;
    this.NumTarget = 0;
    this._activeSegment = null;
    this._segmentStart = null;
    this._targetCursor = null;
    this._targetCursors.clear();
    this.WaitForSignal = false;
    this._activeMoving = false;
    this._checkNextTargetTimer = 0;
    this._waitForStartTimer = 0.1; // inhibit immediate stale-StartPath re-trigger
    this.setSignal(this._signalIsStartedAddr, true);
    this.setSignal(this._signalEndedAddr, false);
    debug('logic', `IKPath "${this.node.name}": startPath (${this._path.length} targets)`);
    this.emitRun('started');
    this.checkNextTarget();
  }

  private checkNextTarget(): void {
    if (this.NumTarget < this._path.length) {
      this.driveToTarget(this._path[this.NumTarget]);
    } else {
      // Path end.
      this.PathIsActive = false;
      this.reportPause();
      robotTools.current?.pathMotion?.(this, null);
      this.PathIsFinished = true;
      this.setSignal(this._signalEndedAddr, true);
      this.setSignal(this._signalIsStartedAddr, false);
      debug('logic', `IKPath "${this.node.name}": finished`);
      this.emitRun('finished');
      if (this._startNextPath) {
        this._startNextPath.startPath(this._toolBaselines);
      } else if (this.LoopPath && (!this._autoStarted || autoStartAllowed(this))) {
        // plan-2585: a loop restart keeps the start cause; a displaced self-started sample does not restart.
        this._autoCall = this._autoStarted;
        this.startPath();
      }
    }
  }

  private driveToTarget(target: RVIKTarget, frozen?: IKPathMotionSnapshot): void {
    const motion = frozen ?? new IKPathMotionSnapshot(target);
    if (!frozen) {
      if (this._targetCursor) this._targetCursors.delete(this._targetCursor);
      this._targetCursor = this.createTargetCursor(this.NumTarget);
    }
    if (motion !== this._activeSegment) this._segmentStart = this._activeSegment;
    this.CurrentTarget = target;
    this._activeSegment = motion;
    const r = this._linResume; this._linResume = null; // never leaks past this call
    this._observedTarget = null;
    if (!frozen) this.planToolChanges([target], [motion]);
    if (!this.precheckTool(target, motion)) return;
    this.recordToolDispatch(motion);

    const axisCount = this._axisDrives.length;
    if (axisCount === 0) {
      if (!this._warnedNoDrives) {
        console.warn(`[RVIKPath] "${this.node.name}": no axis drives resolved — cannot replay path.`);
        // A console warning nobody reads is how this stayed invisible: a path
        // that moves nothing looks identical to one that is simply idle.
        reportRobotIkAxesUnresolved({
          nodePath: this._nodePath || this.node.name,
          label: this.node.name || this._nodePath,
          declared: this.declaredAxisCount(),
        });
        this._warnedNoDrives = true;
      }
      // No drives ⇒ allAxesAtTarget() is vacuously true ⇒ the fixedUpdate poll
      // advances on the next tick (never synchronously — see _activeMoving note).
      this._activeMoving = true;
      return;
    }

    if (!this.toolChangedSinceStart() && motion.hasReplayAngles(axisCount) && !resolveAxisPositions(motion.AxisPos, this._axisDrives, this._ptpDest)) {
      this.refuseLimitPose(target);
      return;
    }

    // plan-2397 2.7a A: only a robot with a usable ExternalAxis enters the rail branch; every other robot
    // continues below on today's code.
    // plan-2397 P6b: a blend chain may start here too (the rail is channel 6 of the chain); otherwise the rail driver.
    if (this._ext) { if (frozen || !this.tryBlend(target)) this.driveExternal(target, this._ext); return; }

    if (!frozen && this.tryBlend(target)) return;

    // LIN segment: cartesian TCP line with a continuous live IK solve
    // (IKPath.cs parity). First target is always PTP (Unity forceFirstPTP).
    // tryStartLinear returning false ⇒ joint-space PTP replay fallback.
    if (motion.InterpolationToTarget === 'Linear' && this.NumTarget > 0 && this.tryStartLinear(target, r)) {
      this._observedTarget = 'moved';
      this._activeMoving = true;
      return;
    }

    this.drivePtpToTarget(target);
  }

  private tryBlend(target: RVIKTarget): boolean {
    const change = this._activeSegment?.ToolChange ?? target.ToolChange;
    if (change !== 'None' && target.EnableBlending) reportProblem({ id: `ik-path-blend-tool-change:${this._nodePath}`,
      code: 'ik-path-blend-tool-change', severity: 'info', title: 'Tool change requires a stop',
      detail: 'Blending is refused at a tool change point.', nodePath: this._nodePath });
    if (change !== 'None' || this.toolChangedSinceStart()) { this._blend?.abort('tool-change'); return false; }
    try { this._blend ??= pathBlendSlot.createRun?.(this) ?? null; } catch { /* provider failure = no blending */ }
    if (this._blend) return this._blend.tryStart(target);
    if (target.EnableBlending) reportProblem({ id: `ik-path-blend-unsupported:${this._nodePath}`,
      severity: 'info', code: 'ik-path-blend-unsupported', title: 'IKPath blending unavailable',
      detail: 'No path blending provider is available; the target uses ordinary replay.', nodePath: this._nodePath });
    return false;
  }

  private refuseLimitPose(target: RVIKTarget): void {
    reportIkTargetNoAngles({
      nodePath: this._registry?.getPathForNode(target.node) ?? NodeRegistry.computeNodePath(target.node),
      label: target.node.name || '(unnamed target)',
      pathLabel: this.node.name || this._nodePath,
      axisCount: this._axisDrives.length,
      reason: 'AxisPos is unreachable: at least one axis has no representation within its joint limits.',
    });
    this._observedTarget = 'skipped-no-angles';
    this.emitRun('target-skipped', this.NumTarget, 'joint-limits');
    this._activeMoving = true;
  }

  /** Joint-space PTP replay to the target's baked AxisPos — also the universal
   *  fallback for LIN segments (no solver / free-limit / unreachable step).
   *  Each rotary destination is unwrapped to the 360° representation closest to
   *  the drive's CURRENT position (RobotIK.cs:556 parity — Unity re-solves and
   *  unwraps AxisPos before every PTP move; the exported values keep whatever
   *  representation Unity stored, which can be a full turn away from where the
   *  previous segment — especially a LIN live-solve — left the axis). */
  private drivePtpToTarget(target: RVIKTarget, motion = this._activeSegment ?? new IKPathMotionSnapshot(target)): void {
    const axisCount = this._axisDrives.length;
    const angles = this.ptpAngles(target, motion);
    if (!angles) { this.holdForToolChange('tool-change-no-solution'); return; }
    if (!motion.hasReplayAngles(axisCount)) {
      console.warn(`[RVIKPath] "${this.node.name}": target "${target.node.name}" has no replay angles (AxisPos) — skipping motion.`);
      // Skipping a waypoint changes the pose sequence the robot visits, so it
      // belongs in the panel and not only in the console (same id per target ⇒
      // a LoopPath re-report replaces, never appends).
      reportIkTargetNoAngles({
        nodePath: this._registry?.getPathForNode(target.node) ?? NodeRegistry.computeNodePath(target.node),
        label: target.node.name || '(unnamed target)',
        pathLabel: this.node.name || this._nodePath,
        axisCount,
      });
      this._observedTarget = 'skipped-no-angles';
      this.emitRun('target-skipped', this.NumTarget, 'no-angles');
      this._activeMoving = true; // drives left in place ⇒ poll advances next tick
      return;
    }

    this._observedTarget = 'moved';
    const speedFactor = MathUtils.clamp(this.SpeedOverride * motion.SpeedToTarget, 0.0001, 10);
    const synced = motion.InterpolationToTarget !== 'PointToPointUnsynced';

    // Shortest-way destinations (linear axes untouched — a gantry axis must
    // never be wrapped mod 360).
    if (!resolveAxisPositions(angles, this._axisDrives, this._ptpDest)) {
      this.refuseLimitPose(target);
      return;
    }

    // Synced PTP: longest axis dictates the move time; others scale their speed.
    let maxTime = 0;
    if (synced) {
      for (let i = 0; i < axisCount; i++) {
        const drive = this._axisDrives[i];
        const delta = Math.abs(this._ptpDest[i] - drive.currentPosition);
        const speed = Math.max(drive.TargetSpeed * speedFactor, 0.0001);
        maxTime = Math.max(maxTime, delta / speed);
      }
    }

    if (this._ptpRampSpeed.length !== axisCount) this._ptpRampSpeed.length = axisCount;
    this._ptpRampActive = false;
    for (let i = 0; i < axisCount; i++) {
      const drive = this._axisDrives[i];
      const dest = this._ptpDest[i];
      const delta = Math.abs(dest - drive.currentPosition);
      const speed = (synced && maxTime > 0)
        ? Math.max(delta / maxTime, 0.0001)
        : Math.max(drive.TargetSpeed * speedFactor, 0.0001);

      // plan-673 Phase 4, the cascade of rule 2: on a dynamic axis the planner
      // writes the SETPOINT and the physics decides whether the axis gets
      // there. `positionOverwrite` is NOT cleared — the physics authority owns
      // it, and handing the axis back to its own integration mid-move is
      // exactly the "last writer in the tick wins" race the contract exists to
      // prevent.
      if (isDynamicAxis(drive)) {
        drive.targetSpeed = speed;
        // The FINAL goal, so `isAtTarget` (with the axis's widened arrival
        // tolerance) answers the arrival poll below.
        drive.targetPosition = dest;
        // The planner is the ONE setpoint source for this segment: a stale
        // `isRunning` would also arm the drive's own setpoint ramp
        // (`stepDynamicSetpoint`) toward the same destination, and two ramps on
        // one command is an ambiguity nobody should have to debug.
        drive.isRunning = false;
        // Nothing has commanded the axis yet ⇒ start the ramp where the axis
        // actually is, so the first tick is not a step input.
        if (!Number.isFinite(drive.commandedPosition)) drive.commandPosition(drive.currentPosition);
        this._ptpRampSpeed[i] = speed;
        this._ptpRampActive = true;
        continue;
      }

      drive.positionOverwrite = false;
      this._ptpRampSpeed[i] = 0;
      drive.targetSpeed = speed;
      drive.startMove(dest);
    }

    // Arrival is detected by the next fixedUpdate poll (never synchronously here):
    // guarantees ≥1 tick per target, which prevents infinite recursion on
    // zero-delta targets and LoopPath/StartNextPath restarts.
    this._activeMoving = true;
  }

  // ── LIN (cartesian) segment execution ──────────────────────────

  /**
   * Try to start a LIN segment: capture the segment endpoints in the robot-local
   * frame and verify both are solvable AND configuration-continuous with the
   * current joint state. Returns false (⇒ PTP fallback) when there is no
   * RobotIK or no live solver for the chain, the
   * free-tier live-solve limit is reached, an endpoint has no IK solution, or
   * the start solution jumps > LIN_MAX_STEP_JUMP_DEG from the current angles
   * (stale baked data / configuration mismatch ⇒ never worse than replay).
   *
   * C# parity (IKPath.cs): the segment START pose is the PREVIOUS target's pose
   * — Unity stores `LastPlannedPosition/Rotation = CurrentTarget.position/rotation`
   * on PTP arrival (IKPath.cs:546-547) and StartDriveLinear uses exactly that
   * (IKPath.cs:381-388); GetTCPPos/RotGlobal is only the degenerate fallback.
   * The TCP node pose must NOT be used as the start: its orientation convention
   * in the GLB differs from the target/solver frame (180° tool flip), which
   * poisons the slerp and drives the Pieper solve into unreachable/flipped
   * configurations (the "IRB 1.27 m off the line" bug).
   */
  private tryStartLinear(target: RVIKTarget, r: Float64Array | null): boolean {
    const motion = this._activeSegment ??= new IKPathMotionSnapshot(target);
    const robot = this._robot;
    if (!linAvailable(robot, this._axisDrives.length)) return this.linFallback('unavailable');
    const start = this._segmentStart?.matrixWorld ?? this._path[this.NumTarget - 1]?.node.matrixWorld;
    if (!start) return this.linFallback('unavailable');
    if (!ikSolverRegistry.claimLiveSolve(robot.node.uuid)) return this.linFallback('unavailable');

    // Endpoints use the same target convention; the start is the previous
    // segment's frozen destination, even if its authored point was edited.
    // matrixWorld is read directly (frozen nodes have it baked). Interpolate the TCP in
    // the chain frame; Pieper's flange correction is applied only afterwards
    // in solvePieperForRobot, so a rotated/offset tool stays on the TCP line.
    const frame = solveFrameFor(robot.WristType, robot.getJointChain());
    targetPoseInBase(robot.node.matrixWorld, start, this._p3, this._q4, frame);
    this._linStartPos.set(this._p3[0], this._p3[1], this._p3[2]);
    this._linStartQuat.set(this._q4[0], this._q4[1], this._q4[2], this._q4[3]);
    targetPoseInBase(robot.node.matrixWorld, motion.matrixWorld, this._p3, this._q4, frame);
    this._linEndPos.set(this._p3[0], this._p3[1], this._p3[2]);
    this._linEndQuat.set(this._q4[0], this._q4[1], this._q4[2], this._q4[3]);
    if (this.toolChangedSincePreviousDispatch()) {
      const chain = robot.getJointChain();
      if (!chain) return this.linFallback('unavailable');
      const pose = chainFk(chain, this._axisDrives.map(d => d.currentPosition)).tcp;
      this._linStartPos.fromArray(pose.pos);
      this._linStartQuat.fromArray(pose.quat);
    }
    // resume-from-current start
    if (r) { this._linStartPos.fromArray(r); this._linStartQuat.fromArray(r, 3); }

    // Guard rail (replay must NEVER get worse than joint-space replay): the
    // START pose solution must match where the PTP replay parked the robot.
    // A large offset means the baked AxisPos and the live solve disagree
    // (stale export, different configuration branch) — joint-space replay of
    // the baked angles is then the trustworthy motion.
    const startAngles = this.solveStep(this._linStartPos, this._linStartQuat);
    this._seed.length = this._axisDrives.length;
    for (let i = 0; i < this._axisDrives.length; i++) this._seed[i] = this._axisDrives[i].currentPosition;
    const startReason = linStartCheck(true, startAngles, this._seed, true, this._axisDrives);
    if (startReason) return this.linFallback(startReason);

    // End pose must be solvable — Unity errors here; replay falls back to PTP.
    if (!this.solveStep(this._linEndPos, this._linEndQuat)) return this.linFallback('end-unreachable');

    this._linDist = this._linStartPos.distanceTo(this._linEndPos);
    this._linPos = 0;
    this._linSpeed = 0;
    this._linDecel = false;
    this._linTarget = target;
    this._linActive = true;
    return true;
  }

  private linFallback(reason: string): false {
    this.emitRun('lin-fallback', this.NumTarget, reason);
    return false;
  }

  /**
   * Advance the LIN trapezoid profile by one fixed step, interpolate the TCP
   * pose on the straight line (lerp/slerp) and re-solve the joints for it —
   * mirrors IKPath.cs DriveLinear. An unreachable step hands the remaining
   * motion over to joint-space PTP (never freeze mid-path).
   */
  private stepLinear(dt: number): void {
    const target = this._linTarget!;
    const motion = this._activeSegment;
    if (!motion) { this.cancelWithReason('active-segment-missing: LIN has no frozen motion'); return; }
    const profile = this._linProfile;
    profile.distance = this._linDist; profile.position = this._linPos;
    profile.speed = this._linSpeed; profile.decel = this._linDecel;
    const frac = linProfileStep(profile, motion.LinearSpeedToTarget, motion.LinearAcceleration,
      dt, this.SpeedOverride, 1, profile);
    this._linPos = profile.position; this._linSpeed = profile.speed; this._linDecel = profile.decel;
    const end = frac >= 1;
    this._stepPos.lerpVectors(this._linStartPos, this._linEndPos, frac);
    this._stepQuat.slerpQuaternions(this._linStartQuat, this._linEndQuat, frac);

    const rawAngles = this.solveStep(this._stepPos, this._stepQuat);
    const angles = rawAngles ? resolveAxisPositions(rawAngles, this._axisDrives) : null;
    if (rawAngles && !angles) {
      this._linActive = false;
      this._linTarget = null;
      if (this.toolChangedSinceStart()) { this.holdForToolChange('tool-change-no-solution'); return; }
      this.refuseLimitPose(target);
      return;
    }
    if (!angles || this.maxJumpFromCurrent(angles) > LIN_MAX_STEP_JUMP_DEG) {
      // Guard rail: unreachable step OR configuration jump (solution branch
      // flip — one fixed step never legitimately moves a joint this far).
      // Hand the ENTIRE remaining segment over to joint-space PTP replay of
      // the baked AxisPos (checked BEFORE applying, so the jump never renders;
      // no per-step ping-pong — worst case equals the plain replay).
      this._linActive = false;
      this._linTarget = null;
      this.linFallback(angles ? 'step-jump' : 'step-unreachable');
      this.drivePtpToTarget(target);
      return;
    }
    for (let i = 0; i < this._axisDrives.length; i++) {
      const d = this._axisDrives[i];
      // Continuous representation (RobotIK.cs:478-483 parity): the solver may
      // hand back any 360° branch (e.g. −179° while the axis sits at +181°) —
      // unwrap to the current position so currentPosition never jumps a turn
      // (chart speeds stay sane and the following PTP starts from a continuous
      // state). Same physical pose either way.
      const a = angles[i];
      // plan-673 Phase 4: on a DYNAMIC axis `commandAxisPosition` writes the
      // setpoint and leaves the position to the physics; `positionOverwrite`
      // stays with the physics authority in both branches. On a kinematic axis
      // this is byte-for-byte the old behaviour. A LIN segment is already a
      // per-tick stream of poses, so it needs no ramp of its own — the
      // interpolation IS the ramp.
      if (isDynamicAxis(d)) {
        d.targetPosition = a;
        commandAxisPosition(d, a);
        continue;
      }
      if (end) {
        // Final pose: snap, mark at-target so the arrival poll advances the
        // path on the next tick (same ≥1-tick guarantee as PTP).
        d.positionOverwrite = false;
        commandAxisPosition(d, a, true);
      } else {
        // Mid-path: overwrite mode — the drive loop (after this tick) applies
        // the transform and derives currentSpeed for charts.
        d.positionOverwrite = true;
        d.currentPosition = a;
      }
    }
    if (end) {
      this._linActive = false;
      this._linTarget = null;
    }
  }

  // ── External axis (rail) segments - plan-2397 2.7a: the thin dispatch; the driver loads with the feature ──

  /** True while a segment on a robot with an external axis is moving (the DES snapshot refuses such a state until Phase 7),
   *  a rail segment or a blend chain with the rail (plan-2397 P6b). */
  get externalAxisMotionActive(): boolean { return (this._extDriver?.active ?? false) || (this._ext !== null && (this._blend?.active ?? false)); }

  /** The usable external axis of the bound robot, or null. */
  get externalAxis(): ExternalAxisLink | null { return this._ext; }

  private driveExternal(target: RVIKTarget, ext: ExternalAxisLink): void {
    this._extDriver ??= externalAxisHooks()?.createPathDriver(this) ?? null;
    if (this._extDriver) this._extDriver.drive(target, ext);
    else { this._activeMoving = true; this._observedTarget = 'skipped-no-angles'; }
  }

  /**
   * plan-673 Phase 4 — one step of the PTP setpoint ramp on the dynamic axes.
   *
   * The setpoint moves toward the destination at the segment speed and stops
   * there; what the axis does with it is the physics' answer, which is the
   * whole point. The ramp is deliberately velocity-limited only and carries no
   * acceleration profile: the drive's own acceleration shaping belongs to its
   * motion integration, which a dynamic axis does not run, and a force-limited
   * actuator already rounds off the start of a move by saturating. Adding a
   * second S-curve here would shape a command whose execution is governed by
   * `forcerange` anyway.
   */
  private stepDynamicPtp(dt: number): void {
    let running = false;
    for (let i = 0; i < this._axisDrives.length; i++) {
      const speed = this._ptpRampSpeed[i] ?? 0;
      if (speed <= 0) continue;
      const drive = this._axisDrives[i];
      const dest = this._ptpDest[i];
      const from = Number.isFinite(drive.commandedPosition) ? drive.commandedPosition : drive.currentPosition;
      if (from === dest) continue;
      const step = speed * dt;
      const next = from < dest ? Math.min(dest, from + step) : Math.max(dest, from - step);
      commandAxisPosition(drive, next);
      if (next !== dest) running = true;
    }
    this._ptpRampActive = running;
  }

  /** Largest per-axis angular distance (deg, 360°-unwrapped) between a solve
   *  result and the drives' CURRENT positions — the configuration-jump metric
   *  for the LIN guard rail. */
  private maxJumpFromCurrent(angles: number[]): number {
    this._seed.length = this._axisDrives.length;
    for (let i = 0; i < this._axisDrives.length; i++) this._seed[i] = this._axisDrives[i].currentPosition;
    return linMaxJump(angles, this._seed, this._axisDrives);
  }

  /** Solve the joints for a robot-local TCP pose, routed by wrist type; warm
   *  start + closest-selection use the CURRENT drive angles (previous step) for
   *  step-to-step continuity — Unity references the previous target's AxisPos
   *  instead (IKPath.cs:1249-1252), which is equivalent at the segment start
   *  and strictly less continuous mid-segment. Returns the selected angles or null. */
  private solveStep(pos: Vector3, quat: Quaternion): number[] | null {
    const robot = this._robot;
    if (!robot) return null;
    this._p3[0] = pos.x; this._p3[1] = pos.y; this._p3[2] = pos.z;
    this._q4[0] = quat.x; this._q4[1] = quat.y; this._q4[2] = quat.z; this._q4[3] = quat.w;
    this._seed.length = this._axisDrives.length;
    for (let i = 0; i < this._axisDrives.length; i++) this._seed[i] = this._axisDrives[i].currentPosition;
    return linSolveStep(robot, this._p3, this._q4, this._seed, this._warm, this._cobotOpts);
  }

  private atTarget(): void {
    const target = this.CurrentTarget;
    if (target) {
      const seq = this._runSeq;
      if (this._observedTarget === 'moved') this.emitRun('target-reached', this._targetCursor?.runIndex ?? this.NumTarget);
      // A listener may stop/reset the path at arrival. No pending action survives it.
      if (!this.PathIsActive || this._runSeq !== seq) return;
      this.observePlannedToolChanges();
      const change = this._activeSegment?.ToolChange ?? target.ToolChange;
      if (change !== 'None') {
        // Rule A: the planned tool change owns this arrival. Live grip edits
        // apply at the next planning, never alongside or instead of the change.
        if (target.Pick || target.Place || target.PickAndPlace) {
          this._deferredToolChanges.add(target);
          this.reportDeferredToolChanges();
        }
        this._blend?.abort('tool-change');
        // The operation is frozen; the seat and its tolerance are arrival actions.
        const result = this._robot && target.ToolSeat?.change(this._robot, change === 'Take' ? 'take' : 'release');
        if (!result || !result.ok) { this.holdForToolChange(result ? result.code : 'tool-change-unavailable'); return; }
      }
      target.onAtTarget(change === 'None');
      // Schedule SetSignal reset (mirrors IKTarget.OnLeaveTarget timer).
      if (target.setSignalAddr && target.SetSignalDuration > 0) {
        this._pendingReset = { addr: target.setSignalAddr, at: this._simTime + target.SetSignalDuration };
      }
    }
    this.LastTarget = target;
    const cursor = this._targetCursor;
    this.NumTarget = cursor ? cursor.index + (cursor.removed ? 0 : 1) : this.NumTarget + 1;
    if (cursor) this._targetCursors.delete(cursor);
    this._targetCursor = null;

    // Wait for a signal at this target before advancing?
    if (target?.waitForSignalAddr) {
      this.WaitForSignal = true;
      this._waitSignalAddr = target.waitForSignalAddr;
    } else {
      this.readyForCheckNextTarget();
    }
  }

  private readyForCheckNextTarget(): void {
    this.WaitForSignal = false;
    this._waitSignalAddr = null;
    const wait = this.CurrentTarget?.WaitForSeconds ?? 0;
    if (wait > 0) {
      this._checkNextTargetTimer = wait;
    } else {
      this.checkNextTarget();
    }
  }

  private allAxesAtTarget(): boolean {
    // plan-673 Phase 4: a running setpoint ramp means the COMMAND has not
    // arrived yet. Without this a dynamic axis that happens to pass close to
    // its destination early would advance the path mid-move.
    if (this._ptpRampActive) return false;
    const change = this._activeSegment?.ToolChange ?? this.CurrentTarget?.ToolChange ?? 'None';
    for (const drive of this._ownedDrives) {
      if (!drive.isAtTarget) return false;
      // The positional arrival tolerance can become true one tick before the
      // drive has stopped. A tool change waits for that stop before requesting.
      if (change !== 'None' && (drive.isRunning || drive.currentSpeed !== 0
        || drive.jogForward || drive.jogBackward || drive.claimedMoveThisTick)) return false;
    }
    return true;
  }

  private setSignal(addr: string | null, value: boolean): void {
    if (addr && this._writer) this._writer.setByPath(addr, value);
  }

  // ── Per-frame tick (called by RVViewer before the drive loop) ──
  fixedUpdate(dt: number): void {
    const auto = autoStartAllowed(this);
    const level = this.StartPath || this._startSignalValue;
    // A withdrawn level retires its deferred start even during Hold or between
    // the ownership release callback and this tick's retry.
    if ((this._claimStart || this._railWait) && this._autoStarted && !level) {
      this._claimStart = this._railWait = false; this.reportPause();
    }
    // A released sample reconsiders the StartPath level in both runtime paths.
    // SignalStart edges consumed while blocked must never be replayed.
    if (auto && !this._autoStartAllowedBefore && this.StartPath) this._startBefore = false;
    this._autoStartAllowedBefore = auto;
    if (this.workObjectBound) {
      robotTools.current?.coupled?.init(this);
      if (!robotTools.current?.coupled) {
        if (level && !this._startBefore && auto) { this._autoCall = true; this.startPath(); }
        this._startBefore = level;
      }
      return;
    }
    if (this._signalHoldAddr || this._holdSignalValue || this._signalHeld) {
      // Poll in CoreSubsystems.early(), BEFORE TickStage.PRE interfaces flush PLC
      // inputs: a PRE write takes effect by the next tick (at most one motion tick).
      // Writers before this path loop, including forced/live values, apply now.
      // The subscription also supports replay and directly bound empty slots.
      const hold = this.holdInputActive();
      const available = !this._ownershipPaused && !isAnyAxisOwned(this._ownedDrives);
      this.setSignalHeld(hold && this.PathIsActive && available);
      if (hold) {
        // Consume SignalStart edges without latching a deferred start, even idle.
        // StartPath is a level-type auto start and is reconsidered on release.
        this._startBefore = level && !(this.StartPath && this._autoStartPending);
        return;
      }
    }
    if (this._resumeAfterHold) {
      this._resumeAfterHold = false;
      this.resumeFrozenTarget();
    }
    this.observePlannedToolChanges();
    if (this._waitForStartTimer > 0 && !this._ownershipPaused) this._waitForStartTimer -= dt;
    // Observe starts before the ownership gate. A refused start stays inactive,
    // reuses the deferred-start retry, and reports only at state transitions.
    const start = !this._startBefore && level && this._waitForStartTimer <= 0 && auto;
    if (!this.PathIsActive && (start || (this._claimStart || this._railWait) && !this._ownershipPaused
      && (!this._autoStarted || auto) && (!this.railPending() || this._robot?.externalAxisRefusal()))) {
      this._autoCall = start || this._autoStarted;
      this.startPath(start ? undefined : this._toolBaselines);
    }
    this._startBefore = level;
    if (this._ownershipPaused || isAnyAxisOwned(this._ownedDrives)) return;
    this._simTime += dt;

    // Pending SetSignal reset (deferred, sim-time based).
    if (this._pendingReset && this._simTime >= this._pendingReset.at) {
      this.setSignal(this._pendingReset.addr, false);
      this._pendingReset = null;
    }

    if (!this.PathIsActive) return;
    if (this._toolHold) return;

    // Waiting for a per-target signal.
    if (this.WaitForSignal) {
      const ok = !this._waitSignalAddr || (this._store?.getBoolByPath(this._waitSignalAddr) ?? false);
      if (ok) this.readyForCheckNextTarget();
      return;
    }

    // Dwell timer (WaitForSeconds).
    if (this._checkNextTargetTimer > 0) {
      this._checkNextTargetTimer -= dt;
      if (this._checkNextTargetTimer <= 0) this.checkNextTarget();
      return;
    }

    if (this._blend?.active) { this._blend.step(dt); return; }

    // LIN motion in progress — advance the cartesian profile and re-solve.
    // When the segment ends, stepLinear snaps the drives to the final solution
    // (targetPosition = currentPosition), so the arrival poll below fires on
    // the NEXT tick — same ≥1-tick-per-target guarantee as PTP.
    if (this._linActive) {
      this.stepLinear(dt);
      return;
    }

    // plan-2397: a segment on a robot with an external axis runs one profile over all seven channels.
    if (this._extDriver?.active) {
      this._extDriver.step(dt);
      return;
    }

    // plan-673 Phase 4 — advance the setpoint ramp of the dynamic axes of a
    // PTP segment. Runs BEFORE the arrival poll so the last ramp step and the
    // arrival are not one tick apart.
    if (this._ptpRampActive) this.stepDynamicPtp(dt);

    // PTP motion in progress — poll axis drives.
    if (this._activeMoving && this.allAxesAtTarget()) {
      this._activeMoving = false;
      this.atTarget();
    }
  }

  /** Current level, never written by IKPath. Read through the store so a force
   * or silent value restore wins over a previously delivered subscription value.
   */
  get signalHoldActive(): boolean { return this.holdInputActive(); }

  /** Tiny eager gate: unresolved authored slots must never enter ordinary replay. */
  get workObjectBound(): boolean {
    return robotTools.current?.coupled?.bound(this) ?? ['WorkObject', 'WorkObjectX', 'WorkObjectY', 'WorkObjectZ',
      'WorkObjectA', 'WorkObjectB', 'WorkObjectC', 'WorkObjectValid'].some(field =>
      (this as unknown as Record<string, unknown>)[field] != null || Object.hasOwn(this.node.userData.realvirtual?.IKPath ?? {}, field)
      || slotBound(this, field, null));
  }

  private holdInputActive(): boolean {
    return this._signalHoldAddr && this._store
      ? this._store.getBoolByPath(this._signalHoldAddr) : this._holdSignalValue;
  }

  private setSignalHeld(held: boolean, resetting = false): void {
    const wasHeld = this._signalHeld;
    if (!held && !wasHeld) return;
    this._signalHeld = held;
    const interpolating = !resetting && (this._linActive || !!this._blend?.active);
    // Reconcile EVERY tick, including newly bound rails and changes to live /
    // forced authority. A local hold can never freeze an external controller.
    for (const drive of this._heldDrives) {
      if (interpolating && !drive.positionOverwrite && !isDynamicAxis(drive)) this._holdAxisWentExternal = true;
      if (!held || !this._ownedDrives.includes(drive) || !this.mayHoldDrive(drive)) {
        drive.setMotionHeld(this, false);
        this._heldDrives.delete(drive);
      }
    }
    if (held) {
      for (const drive of this._ownedDrives) {
        if (!this.mayHoldDrive(drive)) {
          if (interpolating) this._holdAxisWentExternal = true;
          // Release this path's kinematic LIN/blend overwrite as well as its
          // hold: otherwise the drive returns before a position follower runs.
          if (axisOwner(drive) === null && this.ownsPositionOverwrite(drive)
            && !isDynamicAxis(drive)) drive.positionOverwrite = false;
          continue;
        }
        if (wasHeld && this._holdAxisWentExternal && (!this._heldDrives.has(drive)
          || !drive.positionOverwrite && !isDynamicAxis(drive))) return this.cancelHoldAuthorityReturn();
        drive.setMotionHeld(this, true, this.ownsPositionOverwrite(drive));
        this._heldDrives.add(drive);
      }
    } else {
      if (this._holdAxisWentExternal) return this.cancelHoldAuthorityReturn();
      // R2 hook: coupled paths re-enter from the held TCP at bounded LIN speed
      // before advancing the preserved phase, after Valid/fault acknowledgement.
    }
  }

  private cancelHoldAuthorityReturn(): void {
    this.cancelWithReason('hold-axis-authority-returned: LIN/blend axis returned from external control; restart from the actual pose', true);
  }

  private ownsPositionOverwrite(drive: RVDrive): boolean {
    return this._linActive || !!this._blend?.active || !!this._extDriver?.active || isDynamicAxis(drive);
  }

  private mayHoldDrive(drive: RVDrive): boolean {
    if (this.workObjectBound && this.CarriageFollowMode === 'External' && drive === this._ext?.drive) return false;
    return axisOwner(drive) === null && !isDriveExternallyCommanded(drive, this.ownsPositionOverwrite(drive));
  }

  /** Reset to idle (used by RVIKPathStep.reset and engine reset). */
  reset(): void {
    this._claimStart = false;
    this.reportPause();
    robotTools.current?.coupled?.reset(this);
    clearProblem(`ikpath-workobject:${this._nodePath}`);
    this._holdAxisWentExternal = false;
    this.setSignalHeld(false, true);
    // _holdSignalValue is the commanded Hold LEVEL, not run state: cancel() must not drop a held
    // direct SlotIO level the PLC still commands. The registered input replays once after engine reset.
    robotTools.current?.pathReset(this);
    this._blend?.abort('reset');
    this._toolHold = null;
    this._toolBaselines = new Map();
    this._plannedTools.clear(); this._deferredToolChanges.clear();
    this.reportDeferredToolChanges();
    clearProblem(`tool-change:${this._nodePath}`);
    const wasActive = this.PathIsActive;
    this.PathIsActive = false;
    robotTools.current?.pathMotion?.(this, null);
    this.PathIsFinished = false;
    this.NumTarget = 0;
    this.CurrentTarget = null;
    this._activeSegment = null;
    this._segmentStart = null;
    this._targetCursor = null;
    this._targetCursors.clear();
    this.LastTarget = null;
    this.WaitForSignal = false;
    this._activeMoving = false;
    this._checkNextTargetTimer = 0;
    this._waitForStartTimer = 0;
    this._startBefore = false;
    this._autoStartPending = this.StartPath;
    this._autoStarted = false;
    this._resumeAfterHold = false;
    this._waitSignalAddr = null;
    this._pendingReset = null;
    this._linActive = false;
    this._linTarget = null;
    this._linPos = 0;
    this._linSpeed = 0;
    this._linDecel = false;
    this._ptpRampActive = false;
    this._extDriver?.stop();
    if (this._railWait) { this._railWait = false; this.reportRailWait(false); }
    if (wasActive) this.emitRun('cancelled', undefined, this._cancelReason);
  }

  /**
   * plan-538 F1g — stop the path NOW: back to idle like {@link reset}, every
   * axis it was moving stopped and held (a LIN segment's position overwrite
   * included), and the start edge disarmed against the CURRENT trigger level —
   * a held `StartPath` / `SignalStart` must not restart the path on the next
   * tick. A later genuine rising edge starts it again.
   */
  cancel(preserveExternalCommands = false): void {
    const wasActive = this.PathIsActive || this._linActive || this._activeMoving;
    this.reset();
    if (wasActive) {
      for (const drive of this._ownedDrives) {
        if (axisOwner(drive) !== null) continue;
        if (preserveExternalCommands && isDriveExternallyCommanded(drive, true)) continue;
        // plan-673 Phase 4: a dynamic axis keeps its physics authority and its
        // last SETPOINT — the actuator then holds the axis where it was
        // commanded, working against gravity. Clearing `positionOverwrite`
        // would hand it back to an integration that was never running, and
        // snapping the setpoint to the measured position would be a step input
        // the size of the following error.
        if (isDynamicAxis(drive)) {
          drive.targetPosition = Number.isFinite(drive.commandedPosition)
            ? drive.commandedPosition
            : drive.currentPosition;
          continue;
        }
        drive.positionOverwrite = false;
        drive.stop();
        drive.targetPosition = drive.currentPosition;
      }
    }
    this._autoStartPending = false;
    this._startBefore = this.StartPath || this._startSignalValue;
  }

  /** Resolved, ordered target list (read-only) — used by the path visualizer. */
  get axesAvailable(): number { return this._axisDrives.length; }

  /** Signal being awaited, captured before cancel clears the state machine. */
  get waitingFor(): string | null { return this.WaitForSignal ? this._waitSignalAddr : null; }

  /** Resolved, ordered target list (read-only) — used by the path visualizer. */
  get targets(): readonly RVIKTarget[] { return this._path; }

  /** Effective binding: an explicit reference wins; only an empty field inherits. */
  get robot(): RVRobotIK | null { return this._robot; }

  /** The chained `StartNextPath`, or null. Read-only: the chain is authored in
   *  the file, and the program export (plan-773 F16) walks it with its own
   *  cycle guard exactly like `IKPathToProgram.cs:67`. */
  get nextPath(): RVIKPath | null { return this._startNextPath; }

  /** Re-resolve the ordered target list from the (possibly overridden) raw
   *  `IKPath.Path` extras. Called from init() and again after op-created target
   *  nodes are added on scene load (they don't exist yet when init() first runs). */
  rebuildTargets(registry: NodeRegistry, reason: import('../rv-events').IKPathsRebuiltEvent['reason'] | null = 'field'): boolean {
    clearRobotReferenceProblems(registry, this.node, 'IKPath', 'Path');
    const raw = (this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['IKPath'] ?? {};
    const pathArr = Array.isArray(raw['Path']) ? (raw['Path'] as unknown[]) : [];
    const previous = this._path;
    this._path = pathArr
      .map((ref) => resolveIKPathTarget(registry, this.node, ref))
      .filter((t): t is RVIKTarget => t != null);
    // Match occurrences in order, not the first occurrence of a component.
    const available = new Map<RVIKTarget, number[]>();
    this._path.forEach((target, index) => {
      const indices = available.get(target) ?? []; indices.push(index); available.set(target, indices);
    });
    const positions = previous.map(target => available.get(target)?.shift());
    this.updateTargetCursors(cursor => {
      const mapped = cursor.removed ? undefined : positions[cursor.index];
      if (mapped !== undefined) cursor.index = mapped;
      else {
        cursor.index = positions.slice(cursor.index).find(index => index !== undefined) ?? this._path.length;
        cursor.removed = true;
      }
    });
    // Replacing the list alone does not retire CurrentTarget or an active
    // segment's target. Keep those earlier bindings until the holder is rebuilt.
    recordResolvedReference(this, registry, this.node, 'IKPath', { Path: this._path });
    // Compare against the last notification, including optimistic in-place edits.
    if (this._path.length !== this._notifiedTargets.length
      || this._path.some((target, index) => target !== this._notifiedTargets[index])) {
      this._notifiedTargets = [...this._path];
      if (reason) this._pathEvents?.emit('ik-paths-rebuilt', { paths: [this], reason });
      return true;
    }
    return false;
  }

  /** Reorder the runtime target list (authoring). Indices into the target list. */
  reorderTargets(from: number, to: number): void {
    const n = this._path.length;
    if (from < 0 || from >= n || to < 0 || to >= n || from === to) return;
    const [item] = this._path.splice(from, 1);
    this._path.splice(to, 0, item);
    this.updateTargetCursors(cursor => {
      if (cursor.index === from) { cursor.index = to; return; }
      if (cursor.index > from) cursor.index--;
      if (cursor.index >= to) cursor.index++;
    });
  }

  /** Insert a target into the runtime list at `index` (authoring, optimistic). */
  insertTarget(index: number, target: RVIKTarget): void {
    const i = Math.max(0, Math.min(index, this._path.length));
    this._path.splice(i, 0, target);
    this.updateTargetCursors(cursor => {
      if (cursor.index > i || cursor.index === i && !cursor.removed) cursor.index++;
    });
  }

  /** Remove a target from the runtime list (authoring). Index into the target list. */
  removeTarget(index: number): RVIKTarget | null {
    if (index < 0 || index >= this._path.length) return null;
    const [removed] = this._path.splice(index, 1);
    this.updateTargetCursors(cursor => {
      if (cursor.index > index) cursor.index--;
      else if (cursor.index === index) cursor.removed = true;
    });
    return removed ?? null;
  }

  private createTargetCursor(index: number): IKPathTargetCursor {
    const cursor = { index, runIndex: index, removed: false };
    this._targetCursors.add(cursor);
    return cursor;
  }

  private updateTargetCursors(update: (cursor: IKPathTargetCursor) => void): void {
    for (const cursor of this._targetCursors) update(cursor);
    if (this._targetCursor) this.NumTarget = this._targetCursor.index;
    else if (this.PathIsActive) {
      const next = { index: this.NumTarget, runIndex: this.NumTarget, removed: true };
      update(next); this.NumTarget = next.index;
    }
  }

  getLiveState(): Record<string, unknown> {
    return {
      PathIsActive: this.PathIsActive,
      PathIsFinished: this.PathIsFinished,
      NumTarget: this.NumTarget,
      WaitForSignal: this.WaitForSignal,
      OwnershipPaused: this._ownershipPaused,
      pausedBy: this.pausedBy,
      // plan-2585: derived, read-only; only for a sample path.
      ...this.Role === 'Sample' ? { SampleState: robotTools.current?.sample?.state(this) ?? 'inactive' } : {},
    };
  }

  dispose(): void {
    this._pathEvents = undefined;
    this._notifiedTargets = [];
    this.cancel();
    robotTools.current?.coupled?.reset(this, true);
    // plan-2585: a removed path can end (or have been) an own program.
    robotTools.current?.sample?.invalidate();
    slotUndeclare(this);
    this._blend?.dispose(); this._blend = null;
    for (const off of this._unbindEvents) off();
    this._unbindEvents = [];
    clearIkPathRobotProblem(this._nodePath);
    clearRobotMountProblem(this._nodePath, 'IKPath');
    clearProblem(`ik-path-blend-unsupported:${this._nodePath}`);
    clearProblem(`ik-path-blend-tool-change:${this._nodePath}`);
    clearProblem(`ik-path-tool-change-deferred:${this._nodePath}`);
    clearProblem(`tool-change:${this._nodePath}`);
    this._registry = null; this._context = null;
    this._robot = null;
    this._robotNode = null;
    this.RobotIK = null;
    this._axisDrives = [];
    this._ownedDrives = [];
    this._ext = null;
    this._extDriver?.dispose();
    this._extDriver = null;
    this._extUnsubscribe?.();
    this._extUnsubscribe = null;
    this._runListeners.clear();
    this._ownershipUnregister?.();
    this._ownershipUnregister = null;
    this._unsubStart?.();
    this._unsubStart = null;
    this._unsubHold?.();
    this._unsubHold = null;
  }

  /** Reconcile derived notice state, including after DES restores run fields. */
  reportPause(paused = false): void {
    if (this.claimPaused === paused) return;
    this.claimPaused = paused;
    void import('./rv-ik-path-pause-report').then(m => m.updatePauseReport(this, this._nodePath, this._ownedDrives));
  }

  private pauseForAxisOwnership(): void {
    this.setSignalHeld(false);
    if (!this._ownershipPaused) this._blend?.abort('ownership'); // Phase 2: controlled halt.
    this._ownershipPaused = true;
    if (this.PathIsActive || this._claimStart || this._railWait) this.reportPause(true);
  }

  private resumeAfterAxisOwnership(): void {
    if (!this._ownershipPaused) return;
    this._ownershipPaused = false;
    this.reportPause();
    if (this.workObjectBound) return;
    if (this.PathIsActive && this.CurrentTarget) {
      const b = this._linActive ? this._robot : null;
      const chain = b && ((b.WristType !== 'NonSpherical' && b.getPieperJointChain()) || b.getJointChain());
      if (chain) {
        const tcp = chainFk(chain, this._axisDrives.map(d => d.currentPosition)).tcp;
        this._linResume = Float64Array.of(...tcp.pos, ...tcp.quat);
      }
      this._linActive = false;
      if (this.holdInputActive()) this._resumeAfterHold = true;
      else this.resumeFrozenTarget();
    }
  }

  private resumeFrozenTarget(): void {
    if (!this.CurrentTarget) return;
    if (this._activeSegment) this.driveToTarget(this.CurrentTarget, this._activeSegment);
    else this.cancelWithReason('active-segment-missing: resume has no frozen motion');
  }
}

export function isRef(v: unknown): v is ComponentRef {
  // plan-769 Phase 3: THE guard — every stored form (path, address, kept path).
  return isComponentReference(v);
}

/** Selection uses target membership before hierarchy: targets can live anywhere. */
export function robotsForIKSelection(registry: NodeRegistry, node: Object3D): RVRobotIK[] {
  const target = registry.componentOn<RVIKTarget>(node, 'IKTarget');
  if (target) {
    const paths = registry.getAll<RVIKPath>('IKPath').filter(({ instance }) => instance.targets.includes(target));
    // Even an unresolved path is an authored assignment: never replace it by a guess.
    return paths.length ? [...new Set(paths.map(({ instance }) => instance.robot)
      .filter((r): r is RVRobotIK => r !== null))] : boundIKPointRobots(registry, node);
  }
  const path = registry.findInParent<RVIKPath>(node, 'IKPath');
  if (path) return path.robot ? [path.robot] : [];
  const robot = registry.findInParent<RVRobotIK>(node, 'RobotIK');
  return robot ? [robot] : [];
}

/** Resolve a RobotIK node's ordered Axis[] drives from its serialized extras.
 *  Reads raw extras (not the RobotIK instance) so it is independent of init order.
 *  Shared by RVRobotIK and RVIKPath. */
export function resolveAxisDrivesFromNode(registry: NodeRegistry, node: Object3D): RVDrive[] {
  clearRobotReferenceProblems(registry, node, 'RobotIK', 'Axis');
  const robot = (node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.['RobotIK'];
  const axis = robot?.['Axis'];
  if (!Array.isArray(axis)) return [];
  return axis
    .filter(isRef)
    .map(ref => resolveComp<RVDrive>(registry, 'Drive', ref, node, 'RobotIK', 'Axis'))
    .filter((d): d is RVDrive => d != null);
}

registerComponent({
  type: 'IKPath',
  schema: RVIKPath.schema,
  capabilities: { pick: 'select', ui: { badge: '#ba68c8', filter: 'IK Paths', category: 'robotics' } },
  create: (node: Object3D) => new RVIKPath(node),
});
