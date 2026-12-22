// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Lazy Jog body. Its unattached target is runtime UI, never a model node or IKTarget. */
import { isEditableEvent } from '../rv-editable-target';
import { Object3D } from 'three';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVDrive } from './rv-drive';
import type { RobotManualMotion } from './rv-robot-manual-motion';
import { beginRobotManualMotion, stopRobotManualMotion } from './rv-robot-manual-motion';
import { TransformGizmo, type TransformGizmoHost } from './rv-transform-gizmo';
import { currentDriveAngles, solveRobotToWorldPose } from './rv-ik-authoring';
import { resolveAxisPositions } from './rv-axis-angle-utils';
import { commandAxisPosition, isDynamicAxis } from './rv-axis-contract';
import { externalAxisOf } from './rv-external-axis-link';
import { robotMotionDrives } from './rv-robot-motion-authority';
import { currentRobotToolWorld, RobotToolPoseScratch } from './rv-robot-tool-pose';
import { ikSolverRegistry, isSerialChain } from './rv-ik-solver';
import { reportProblem, clearProblem } from '../hmi/problems-store';
import { mergeRobotJogSettings, robotJogDefaults, robotJogOptionsRefusal, type RobotJogOptions, type RobotJogSettings } from './rv-robot-jog-settings';
import type { RVRobotGhost } from './rv-robot-ghost';
import { pointMarkerGizmos, robotTools } from './rv-robot-tools-port';
import { robotJogConfigurations } from './rv-robot-jog-configurations';
import { registerCanvasPointerTool } from './rv-canvas-pointer-tools';
import { isEscapeClaimed } from './rv-escape-claim';

export const robotJogStaleConfigurationsRefusal = 'Configurations changed since the preview: query ik.robot.configurations again and pass its expected token to ik.robot.switchConfiguration';

export type RobotJogFrame = 'world' | 'tool';
export interface RobotJogHost extends TransformGizmoHost {
  present(): boolean;
  changed(): void;
}
/** Detached editor previews use the same gizmo/IK session with their own pose
 * writer and lifecycle. Runtime Jog keeps the manual-motion PRE driver. */
export interface RobotJogDriver {
  writeAxis(drive: RVDrive, value: number): void;
  stop(): void;
}
const sessions = new Map<RVRobotIK, RobotJog>();
const frames = new WeakMap<RVRobotIK, RobotJogFrame>();
export function robotJogOf(robot: RVRobotIK): RobotJog | null { return sessions.get(robot) ?? null; }
export function robotJogFrame(robot: RVRobotIK): RobotJogFrame { return frames.get(robot) ?? 'world'; }
function updateRobotJog(session: RobotJog): void { session.update(); }
export function updateRobotJogs(): void { sessions.forEach(updateRobotJog); }

/** Menu enablement only reads capabilities; it never solves on the hover path. */
export function robotJogReadiness(robot: RVRobotIK): string | undefined {
  if (ikSolverRegistry.tier === 'none') return 'No IK solver is loaded';
  if (!ikSolverRegistry.wouldGrantLiveSolve(robot.node.uuid)) return 'The live IK solver budget is owned by another robot';
  const chain = robot.getJointChain();
  if (isSerialChain(chain) && !ikSolverRegistry.canSolveChain) return 'Serial-chain IK solver unavailable';
  if (!chain && !robot.getOpwParams() && !robot.getOpwAdapter()) return 'The robot has no usable kinematic model';
}
/** Execution probes the current TCP without reserving a solver slot or writing a pose. */
export function robotJogProbe(robot: RVRobotIK): string | undefined {
  const tcp = currentRobotToolWorld(robot);
  if (!tcp) return 'The robot has no resolved TCP or axes';
  const result = solveRobotToWorldPose(robot, tcp, currentDriveAngles(robot), undefined,
    { claim: false, external: { mode: 'Fixed', valueMm: externalAxisOf(robot)?.drive.currentPosition } });
  return result.reachable ? undefined : result.refusal ?? 'The current TCP pose cannot be solved';
}

export class RobotJog implements RobotManualMotion {
  readonly kind = 'Jog';
  readonly target = new Object3D();
  readonly gizmo: TransformGizmo;
  reason: string | undefined;
  private pending = false;
  private goal: number[] | null = null;
  private readonly starts: number[] = [];
  private progress = 0;
  private profilePercent: number | null = null;
  private ghost: RVRobotGhost | null = null;
  private _previewedIndex: number | null = null;
  private readonly values: RobotJogSettings;
  private released = false;
  private readonly releaseListeners = new Set<() => void>();
  private offPointerTool: (() => void) | null = null;
  private ownsSolve = false;
  private tcpDirty = true;
  private readonly tcpScratch = new RobotToolPoseScratch();
  private readonly syncedPositions: number[] = [];
  private readonly seed: number[] = [];
  private readonly resolvedAngles: number[] = [];
  private readonly solveOptions: NonNullable<Parameters<typeof solveRobotToWorldPose>[4]>;
  private readonly drives;
  private readonly joints;
  private readonly rail;
  private railMm;
  private readonly problemId: string;
  private readonly speedProblemId: string;
  private _frame: RobotJogFrame;
  constructor(readonly robot: RVRobotIK, private readonly host: RobotJogHost, private readonly robotPath: string, frame: RobotJogFrame,
    private readonly driver?: RobotJogDriver, options: RobotJogOptions = {}) {
    this.values = mergeRobotJogSettings(robotJogDefaults(robot), options);
    const reason = robotJogOptionsRefusal(this.values); if (reason) throw new Error(reason);
    this.drives = robotMotionDrives(robot); this.joints = robot.getAxisDrives();
    this.rail = externalAxisOf(robot); this.railMm = this.rail?.drive.currentPosition;
    this.solveOptions = { claim: false, external: { mode: 'Fixed', valueMm: this.railMm } };
    this.problemId = `robot-jog-unreachable:${robotPath}`; this._frame = frame;
    this.speedProblemId = `robot-jog-speed:${robotPath}`;
    this.target.name = '__rvRobotJogTarget'; this.syncTcp();
    this.gizmo = new TransformGizmo(host, {
      runtimeOnly: true,
      onChange: () => this.requestPose(),
    });
    this.gizmo.space = frame === 'world' ? 'world' : 'local';
    this.configure(options);
  }
  get settings(): Readonly<RobotJogSettings> { return this.values; }
  /** Menu pins end with the session, including hosts without a menu refresh callback. */
  onRelease(listener: () => void): () => void {
    if (this.released) { listener(); return () => {}; }
    this.releaseListeners.add(listener);
    return () => { this.releaseListeners.delete(listener); };
  }
  get profileActive(): boolean { return this.profilePercent !== null; }
  get previewedIndex(): number | null { return this.ghost?.state === 'hidden' ? null : this._previewedIndex; }
  configurations(): ReturnType<typeof robotJogConfigurations> { return robotJogConfigurations(this.robot); }
  configurationPreviewPlan(index?: number, expected?: string): { reason: string } | { angles: readonly number[] | null; railMm?: number; expected: string } {
    if (this.profileActive) return { reason: 'A Jog-owned motion is already active' };
    const set = this.configurations();
    if (index === undefined) return { angles: null, expected: set.expected };
    if (expected !== undefined && expected !== set.expected) return { reason: robotJogStaleConfigurationsRefusal };
    if (!Number.isInteger(index) || index < 0 || index >= set.solutionCount) return { reason: `solutionIndex ${index} is out of range (0..${set.solutionCount - 1})` };
    if (!this.robot.getJointChain()) return { reason: 'The robot has no usable physical chain for a configuration preview' };
    return { angles: set.solutions[index], railMm: set.railMm, expected: set.expected };
  }
  previewConfiguration(index?: number, expected?: string): { reason: string } | { expected: string } {
    const plan = this.configurationPreviewPlan(index, expected); if ('reason' in plan) return plan;
    if (!plan.angles) { this.hidePreview(); return { expected: plan.expected }; }
    if (!this.solutionGhost()?.show(this.robot, plan.angles, plan.railMm, 'reachable')) {
      this.hidePreview();
      return { reason: 'The robot has no usable physical chain for a configuration preview' };
    }
    this._previewedIndex = index ?? null;
    this.host.changed(); this.host.markRenderDirty();
    return { expected: plan.expected };
  }
  private solutionGhost(): RVRobotGhost | null {
    if (this.ghost?.disposed) this.ghost = null;
    return this.ghost ??= robotTools.current?.solutionGhost(this.host.scene) ?? null;
  }
  private hidePreview(): void {
    this.ghost?.hide();
    if (this._previewedIndex !== null) { this._previewedIndex = null; this.host.changed(); }
    this.host.markRenderDirty();
  }
  profileRefusal(destinations: readonly number[]): string | undefined {
    if (this.profileActive) return 'A Jog-owned motion is already active';
    if (!this.present()) return 'Jog robot is no longer present';
    if (destinations.length !== this.drives.length) return 'Destination must contain every robot axis';
    for (let i = 0; i < this.drives.length; i++) {
      const d = this.drives[i], value = destinations[i];
      if (!Number.isFinite(value) || !Number.isFinite(d.currentPosition)
        || (d.UseLimits && (value < d.LowerLimit || value > d.UpperLimit))) return `Destination of axis '${d.node.name}' violates its limits`;
      if (Math.abs(value - d.currentPosition) > 1e-12 && !(d.TargetSpeed > 0 && Number.isFinite(d.TargetSpeed))) {
        return `Moving axis '${d.node.name}' needs a positive finite TargetSpeed for Jog-owned motion`;
      }
    }
  }
  /** Switch and Home use the same goal/start/progress state as ordinary Jog. */
  startProfile(destinations: readonly number[], preview = false): string | undefined {
    const reason = this.profileRefusal(destinations); if (reason) return reason;
    // Detach cancels any pointer capture before accepting the frozen joint goal.
    this.gizmo.detach(); this.pending = false;
    this.goal = destinations.slice();
    for (let i = 0; i < this.drives.length; i++) this.starts[i] = this.drives[i].currentPosition;
    this.progress = 0; this.profilePercent = this.values.speedPercent ?? 100;
    this.reason = undefined; clearProblem(this.problemId);
    this.hidePreview();
    // A stationary Switch/Home is already complete, even before the first RAF/PRE tick.
    // Use the same stationary-axis tolerance as validation and progress integration.
    if (destinations.every((value, i) => Math.abs(value - this.starts[i]) <= 1e-12)) {
      this.advance(0); return;
    }
    if (preview) {
      this.solutionGhost()?.show(this.robot,
        destinations.slice(0, this.joints.length), this.rail ? destinations[this.joints.length] : undefined, 'reachable');
    }
    this.host.changed(); this.host.markRenderDirty();
  }
  configure(options: RobotJogOptions): void {
    const next = mergeRobotJogSettings(this.values, options);
    const reason = robotJogOptionsRefusal(next); if (reason) throw new Error(reason);
    Object.assign(this.values, next);
    this.gizmo.snap = { translateMm: next.stepMm, rotateDeg: next.stepDeg };
    this.host.changed();
  }
  get frame(): RobotJogFrame { return this._frame; }
  set frame(frame: RobotJogFrame) {
    this.gizmo.space = frame === 'world' ? 'world' : 'local';
    this._frame = frame; frames.set(this.robot, frame); this.host.changed();
  }
  attach(): void {
    sessions.set(this.robot, this); frames.set(this.robot, this.frame);
    // Jog owns the interactive overlay; numeric point authoring stays available.
    pointMarkerGizmos.get(this.host.scene)?.()?.hide();
    this.offPointerTool?.();
    this.offPointerTool = registerCanvasPointerTool(this.host.renderer.domElement, e => this.gizmo.isDragging
      || (e.type === 'pointerdown' && e.button === 0 && !this.host.pointerPickBlocked && !!this.gizmo.handleAt(e)));
    this.gizmo.attach([this.target]); window.addEventListener('keydown', this.onKey, true); this.host.changed();
  }
  reserveSolve(): boolean {
    const hadClaim = ikSolverRegistry.hasLiveSolveClaim(this.robot.node.uuid);
    if (!ikSolverRegistry.claimLiveSolve(this.robot.node.uuid)) return false;
    this.ownsSolve = !hadClaim; return true;
  }
  present(): boolean {
    if (!this.host.present()) return false;
    for (const drive of this.drives) if (isDynamicAxis(drive)) return false;
    return true;
  }
  /** Pointer events queue only a target. The manual-motion PRE gate owns every pose write. */
  requestPose(): void {
    if (this.profileActive) return;
    this.hidePreview(); this.pending = true; this.tcpDirty = true; this.host.markRenderDirty();
  }
  step(dt = 0): boolean {
    if (this.pending) {
      this.pending = false;
      const valid = this.target.matrixWorld.elements.every(Number.isFinite);
      for (let i = 0; i < this.joints.length; i++) this.seed[i] = this.joints[i].currentPosition;
      const solved = valid ? solveRobotToWorldPose(this.robot, this.target.matrixWorld, this.seed, undefined, this.solveOptions) : null;
      const angles = solved?.reachable && solved.angles ? resolveAxisPositions(solved.angles, this.joints, this.resolvedAngles) : null;
      if (!angles) {
        this.goal = null;
        clearProblem(this.speedProblemId);
        const reason = solved?.refusal ?? 'The requested Jog pose is invalid or outside the joint limits';
        if (reason !== this.reason) {
          this.reason = reason;
          reportProblem({ id: this.problemId, code: 'robot-jog-unreachable', severity: 'warning',
            title: 'Jog pose unreachable', detail: reason, nodePath: this.robotPath });
        }
        this.syncTcp();
      } else {
        // New input replaces the whole goal. Capture one start vector for shared progress.
        this.goal = angles.slice();
        if (this.railMm !== undefined) this.goal.push(this.railMm);
        for (let i = 0; i < this.drives.length; i++) this.starts[i] = this.drives[i].currentPosition;
        this.progress = 0;
        if (this.reason !== undefined) { this.reason = undefined; clearProblem(this.problemId); }
      }
    }
    this.advance(dt);
    // Hold even between gestures: the drive integrators must not continue an older move.
    for (const drive of this.drives) { drive.positionOverwrite = true; drive.targetPosition = drive.currentPosition; }
    if (!this.profileActive && this.rail && this.railMm !== undefined) this.writeAxis(this.rail.drive, this.railMm);
    return false;
  }
  private advance(dt: number): void {
    if (!this.goal) return;
    let rate = Infinity;
    const speedPercent = this.profilePercent ?? this.values.speedPercent;
    if (speedPercent !== null) {
      for (let i = 0; i < this.drives.length; i++) {
        const delta = Math.abs(this.goal[i] - this.starts[i]);
        if (delta <= 1e-12) continue;
        const drive = this.drives[i];
        if (!(drive.TargetSpeed > 0 && Number.isFinite(drive.TargetSpeed))) {
          const reason = `Moving axis '${drive.node.name}' needs a positive finite TargetSpeed for ${this.profileActive ? 'configuration switch/Home' : 'limited Jog'}`;
          if (this.reason !== reason) {
            this.reason = reason;
            reportProblem({ id: this.speedProblemId, code: 'robot-jog-speed', severity: 'warning',
              title: 'Jog speed unavailable', detail: reason, nodePath: this.robotPath });
          }
          return;
        }
        rate = Math.min(rate, drive.TargetSpeed * speedPercent / 100 / delta);
      }
      // plan-2676 D5: nominal step - a faster simulation runs more of them per frame.
      const elapsed = Number.isFinite(dt) && dt > 0 ? dt : 0;
      this.progress = rate === Infinity ? 1 : Math.min(1, this.progress + rate * elapsed);
    } else this.progress = 1;
    clearProblem(this.speedProblemId); this.reason = undefined;
    for (let i = 0; i < this.drives.length; i++) this.writeAxis(this.drives[i], this.progress >= 1 ? this.goal[i]
      : this.starts[i] + (this.goal[i] - this.starts[i]) * this.progress);
    this.robot.node.updateWorldMatrix(true, true);
    this.host.markRenderDirty(); this.host.markShadowsDirty();
    if (this.progress >= 1) {
      this.goal = null;
      if (this.profileActive) {
        this.profilePercent = null;
        this.railMm = this.rail?.drive.currentPosition;
        this.solveOptions.external!.valueMm = this.railMm;
        this.hidePreview(); this.syncTcp(); this.gizmo.attach([this.target]); this.host.changed();
      }
    }
  }
  private writeAxis(drive: RVDrive, value: number): void {
    if (this.driver) this.driver.writeAxis(drive, value);
    else commandAxisPosition(drive, value, true);
  }
  update(): void {
    this.ghost?.update();
    if (this._previewedIndex !== null && this.ghost?.state === 'hidden') this.hidePreview();
    if (!this.pending && !this.goal && !this.gizmo.isDragging && this.tcpChanged()) {
      this.syncTcp(); this.host.changed(); // Refresh configuration views after a completed Jog gesture.
    }
    this.gizmo.update();
  }
  private tcpChanged(): boolean {
    if (this.tcpDirty) return true;
    for (let i = 0; i < this.drives.length; i++) {
      if (!Object.is(this.drives[i].currentPosition, this.syncedPositions[i])) return true;
    }
    return false;
  }
  private syncTcp(): void {
    const tcp = currentRobotToolWorld(this.robot, this.tcpScratch); if (!tcp) return;
    tcp.decompose(this.target.position, this.target.quaternion, this.target.scale);
    this.target.scale.set(1, 1, 1); this.target.updateMatrixWorld(true);
    for (let i = 0; i < this.drives.length; i++) this.syncedPositions[i] = this.drives[i].currentPosition;
    this.tcpDirty = false;
  }
  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || isEscapeClaimed(event)) return;
    if (isEditableEvent(event)) return;
    event.preventDefault();
    if (this.driver) this.driver.stop(); else stopRobotManualMotion(this.robot);
  };
  release(): void {
    if (this.released) return; this.released = true;
    this.offPointerTool?.(); this.offPointerTool = null;
    if (sessions.get(this.robot) === this) sessions.delete(this.robot);
    window.removeEventListener('keydown', this.onKey, true); this.gizmo.dispose();
    if (this.ownsSolve) ikSolverRegistry.releaseLiveSolve(this.robot.node.uuid);
    this.goal = null; this.pending = false;
    this.profilePercent = null; this._previewedIndex = null; this.ghost?.dispose(); this.ghost = null;
    clearProblem(this.problemId); clearProblem(this.speedProblemId); this.host.changed();
    for (const listener of this.releaseListeners) listener();
    this.releaseListeners.clear();
  }
}

export function beginRobotJog(robot: RVRobotIK, host: RobotJogHost, robotPath: string, frame: RobotJogFrame, options: RobotJogOptions = {}): string | undefined {
  const session = new RobotJog(robot, host, robotPath, frame, undefined, options);
  const reason = beginRobotManualMotion(robot, session);
  if (reason) { session.release(); return reason; }
  if (!session.reserveSolve()) { stopRobotManualMotion(robot); return 'The live IK solver budget is owned by another robot'; }
  try { session.attach(); }
  catch (error) { stopRobotManualMotion(robot); throw error; }
}
