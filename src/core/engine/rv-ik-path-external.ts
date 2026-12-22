// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ik-path-external.ts - the rail segments of an IKPath on a robot with an external axis (plan-2397 2.7a B-E).
 *
 * Loads on demand with the feature `external-axis` (NF8): `RVIKPath` holds only the thin dispatch and asks the
 * hooks of `rv-external-axis-link.ts` for this driver. The driver works on the path through the narrow view
 * {@link IKPathInternals} (the same approach the DES snapshot takes: it names the path's own fields).
 *
 * PTP (B/C): ONE profile u(t) over all seven channels, the drives are set every step (positionOverwrite and
 * currentPosition, the end snapped like `stepLinear`); no drive profile takes part, nothing to restore on cancel.
 * LIN (E): the tool tip runs the straight line in F0 while the rail runs from the previous to this target's value
 * on the same path parameter; the joints are solved for Basis(e(u)) every step.
 * A mid-LIN fallback preserves that rail profile and replays the remaining joints on their own bounded PTP
 * profile. Both must finish before the path advances; the rail is never replanned from rest at the handoff.
 */

import { MathUtils, Quaternion, Vector3 } from 'three';
import type { Object3D } from 'three';
import type { RVDrive } from './rv-drive';
import { DriveDirection } from './rv-coordinate-utils';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVIKTarget } from './rv-ik-target';
import { NodeRegistry } from './rv-node-registry';
import { IKPathMotionSnapshot, LIN_MAX_STEP_JUMP_DEG, linMaxJump, linStartCheck, type IKPathRunEvent, type RVIKPath } from './rv-ik-path';
import { ikSolverRegistry, type CobotSolveOpts } from './rv-ik-solver';
import { resolveAxisPositions } from './rv-axis-angle-utils';
import { commandAxisPosition, isDynamicAxis } from './rv-axis-contract';
import { externalAxisHooks } from './rv-external-axis-link';
import { externalAxisLimits, externalSolveAvailable } from './rv-external-axis-registry';
import type { ExternalAxisFrame, ExternalAxisLink, ExternalPathDriver } from './rv-external-axis-types';
import { chainLengthMm, computeExternalAxisFrame, poseInF0 } from './rv-external-axis-frame';
import { ExternalProfile, externalProfileLimits, externalProfileRefusal, type ProfileChannel } from './rv-ik-external-profile';
import { clearProblem, reportIkTargetNoAngles, reportProblem } from '../hmi/problems-store';
import { IK_PATH_EXTERNAL_HINT_CODE } from '../hmi/external-axis-problems';
import { chainFk } from './rv-robot-fk';

/** The fields and methods of `RVIKPath` this driver reads and writes (private there, named here). */
interface IKPathInternals {
  readonly node: Object3D;
  NumTarget: number;
  SpeedOverride: number;
  _robot: RVRobotIK | null;
  _registry: NodeRegistry | null;
  _nodePath: string;
  _axisDrives: RVDrive[];
  _ownedDrives: RVDrive[];
  _path: RVIKTarget[];
  _ptpDest: number[];
  _seed: number[];
  _cobotOpts: CobotSolveOpts;
  _p3: [number, number, number];
  _q4: [number, number, number, number];
  _stepPos: Vector3;
  _stepQuat: Quaternion;
  _observedTarget: 'moved' | 'skipped-no-angles' | null;
  _activeMoving: boolean;
  _activeSegment: IKPathMotionSnapshot | null;
  _segmentStart: IKPathMotionSnapshot | null;
  linFallback(reason: string): false;
  refuseLimitPose(target: RVIKTarget): void;
  emitRun(type: IKPathRunEvent['type'], index?: number, reason?: string): void;
  cancelWithReason(reason: string): void;
  ptpAngles(target: RVIKTarget, motion?: IKPathMotionSnapshot): readonly number[] | null;
  holdForToolChange(code: string): false;
  toolChangedSincePreviousDispatch(): boolean;
}

/** The drive fields a running rail segment depends on (limits, speed, acceleration, jerk, direction, offset). */
const SIGNATURE_FIELDS = 12;
const DRIVE_DIRECTIONS = Object.values(DriveDirection);
function writeSignature(out: number[], at: number, d: RVDrive): void {
  out[at] = d.UseLimits ? 1 : 0; out[at + 1] = d.UseLimits ? d.LowerLimit : 0; out[at + 2] = d.UseLimits ? d.UpperLimit : 0;
  out[at + 3] = d.TargetSpeed; out[at + 4] = d.UseAcceleration ? 1 : 0; out[at + 5] = d.UseAcceleration ? d.Acceleration : 0;
  out[at + 6] = d.UseAcceleration && d.SmoothAcceleration ? 1 : 0; out[at + 7] = d.UseAcceleration && d.SmoothAcceleration ? d.Jerk : 0; out[at + 8] = DRIVE_DIRECTIONS.indexOf(d.Direction);
  out[at + 9] = d.ReverseDirection ? 1 : 0; out[at + 10] = d.Offset; out[at + 11] = 0;
}

/** The driver of one path. */
export class ExternalPathDriverImpl implements ExternalPathDriver {
  private _active = false;
  private kind: 'ptp' | 'lin' = 'ptp';
  private target: RVIKTarget | null = null;
  private frame: ExternalAxisFrame | null = null;
  private ext: ExternalAxisLink | null = null;
  private readonly profile = new ExternalProfile();
  // A mid-LIN fallback keeps the rail's original profile (including native
  // smooth state). The bounded joint replay may finish earlier or later;
  // the segment ends only when both continuations have finished.
  private readonly fallbackJoints = new ExternalProfile();
  private continuingRail = false;
  private railProgress = 0;
  private jointProgress = 0;
  private readonly start_: number[] = [];
  private readonly dest: number[] = [];
  private readonly values: number[] = [];
  /** The configuration the running segment was planned with (rail drive first, then the six joints). */
  private readonly planned: number[] = [];
  private readonly current: number[] = [];
  private railStart = 0;
  private railEnd = 0;
  private readonly linStartPos = new Vector3();
  private readonly linStartQuat = new Quaternion();
  private readonly linEndPos = new Vector3();
  private readonly linEndQuat = new Quaternion();
  private readonly p: IKPathInternals;

  constructor(path: RVIKPath) { this.p = path as unknown as IKPathInternals; }

  get active(): boolean { return this._active; }

  /** Path dispose: stop and drop the hint of this path (it belongs to the live path only). */
  dispose(): void {
    this.stop();
    clearProblem(`ik-path-external-axis-smooth:${this.p._nodePath}`);
    clearProblem(`ik-path-external-axis-config-changed:${this.p._nodePath}`);
  }

  /** Remember the configuration of every drive of the segment (profile limits, the rail limits the targets were checked against). */
  private capture(ext: ExternalAxisLink): void {
    this.fill(this.planned, ext);
    this.fill(this.current, ext);
  }

  private fill(out: number[], ext: ExternalAxisLink): void {
    const drives = this.p._axisDrives;
    // Point edits belong to the next planning; only live drive configuration invalidates this profile.
    out.length = SIGNATURE_FIELDS * (drives.length + 1);
    writeSignature(out, 0, ext.drive);
    for (let i = 0; i < drives.length; i++) writeSignature(out, SIGNATURE_FIELDS * (i + 1), drives[i]);
  }

  /** True when an own, effective quantity of the running segment changed since it was planned (never a foreign edit). */
  private configChanged(ext: ExternalAxisLink): boolean {
    this.fill(this.current, ext);
    if (this.current.length !== this.planned.length) return true;
    for (let i = 0; i < this.current.length; i++) {
      const a = this.current[i], b = this.planned[i];
      if (a !== b && !(Number.isNaN(a) && Number.isNaN(b))) return true;
    }
    return false;
  }

  cancelForConfigChange(reason: string): void {
    const p = this.p;
    reportProblem({ id: `ik-path-external-axis-config-changed:${p._nodePath}`, severity: 'warning',
      code: 'ik-path-external-axis-config-changed', title: `IKPath "${p.node.name}" stopped: rail configuration changed`,
      detail: reason, nodePath: p._nodePath });
    p.cancelWithReason(reason);
  }

  stop(): void {
    this._active = false;
    this.target = null;
    this.profile.dispose();
    this.fallbackJoints.dispose(); this.continuingRail = false;
    this.railProgress = 0; this.jointProgress = 0;
  }

  drive(target: RVIKTarget, ext: ExternalAxisLink): void {
    // Ownership release can redispatch a frozen target without stop(). No
    // continuation state or native joint handle belongs to the new segment.
    this.fallbackJoints.dispose(); this.continuingRail = false;
    this.railProgress = 0; this.jointProgress = 0;
    const p = this.p;
    const motion = p._activeSegment ??= new IKPathMotionSnapshot(target);
    const rail = motion.ExternalAxisPos;
    const limits = externalAxisLimits(ext);
    if (!Number.isFinite(rail) || (limits && (rail < limits.lowerMm - 1e-9 || rail > limits.upperMm + 1e-9))) {
      this.refuse(target, `ExternalAxisPos ${rail} mm is ${Number.isFinite(rail) ? 'outside the rail limits ' + limits!.lowerMm + '..' + limits!.upperMm + ' mm' : 'not a number'}.`, 'external-axis-limits');
      return;
    }
    if (motion.InterpolationToTarget === 'Linear' && p.NumTarget > 0) {
      const started = this.startLinear(target, ext);
      if (started === 'refused') return;
      if (started === 'started') {
        p._observedTarget = 'moved';
        p._activeMoving = true;
        return;
      }
    }
    this.startPtp(target, ext);
  }

  /** A named refusal of one target: the Problems entry, the run event and a poll tick that advances the path (nothing moves). */
  private refuse(target: RVIKTarget, reason: string, code: string): void {
    const p = this.p;
    reportIkTargetNoAngles({
      nodePath: p._registry?.getPathForNode(target.node) ?? NodeRegistry.computeNodePath(target.node),
      label: target.node.name || '(unnamed target)',
      pathLabel: p.node.name || p._nodePath,
      axisCount: p._axisDrives.length,
      reason,
    });
    this._active = false;
    p._observedTarget = 'skipped-no-angles';
    p.emitRun('target-skipped', p.NumTarget, code);
    p._activeMoving = true;
  }

  /** The channel of one drive of a rail segment: its travel and its limits in its own unit. */
  private channelOf(drive: RVDrive, delta: number, speed: number): ProfileChannel {
    const accelerates = drive.UseAcceleration && drive.Acceleration > 0;
    return {
      delta, speed,
      acceleration: accelerates ? drive.Acceleration : 0,
      jerk: accelerates && drive.SmoothAcceleration && drive.Jerk > 0 ? drive.Jerk : 0,
    };
  }

  /** Start the profile; false (and a named refusal of the segment) when a moving channel cannot move. */
  private startProfile(channels: ProfileChannel[], target: RVIKTarget, profile = this.profile): boolean {
    const refusal = externalProfileRefusal(channels);
    if (refusal) { this.refuse(target, `The rail segment cannot run: ${refusal}.`, 'external-axis-speed'); return false; }
    profile.start(externalProfileLimits(channels));
    if (profile.degraded) {
      reportProblem({
        id: `ik-path-external-axis-smooth:${this.p._nodePath}`,
        severity: 'info',
        code: IK_PATH_EXTERNAL_HINT_CODE,
        title: `IKPath "${this.p.node.name}" runs the rail segment without jerk limiting`,
        detail: 'A drive of this segment asks for SmoothAcceleration, but no smooth-motion provider is loaded (community build). The trapezoid profile runs instead.',
        nodePath: this.p._nodePath,
      });
    }
    return true;
  }

  /** Ordinary PTP shares one profile; a mid-LIN continuation retains the rail's
   * profile and plans only the joints. `_ptpDest` holds unwrapped destinations. */
  private startPtp(target: RVIKTarget, ext: ExternalAxisLink, continueRail = false): void {
    const p = this.p;
    const motion = p._activeSegment!;
    const n = p._axisDrives.length;
    const angles = p.ptpAngles(target, motion);
    if (!angles) { p.holdForToolChange('tool-change-no-solution'); return; }
    // The replay angles of the target, exactly as drivePtpToTarget checks them: never a stale or missing destination.
    if (!motion.hasReplayAngles(n)) {
      this.refuse(target, 'the target has no replay angles (AxisPos); solve it first.', 'no-angles');
      return;
    }
    if (!resolveAxisPositions(angles, p._axisDrives, p._ptpDest)) { p.refuseLimitPose(target); return; }
    this.start_.length = n + 1; this.dest.length = n + 1; this.values.length = n + 1;
    const factor = MathUtils.clamp(motion.SpeedToTarget, 0.0001, 10);
    const channels: ProfileChannel[] = [];
    for (let i = 0; i <= n; i++) {
      const drive = i < n ? p._axisDrives[i] : ext.drive;
      this.start_[i] = drive.currentPosition;
      this.dest[i] = i < n ? p._ptpDest[i] : motion.ExternalAxisPos;
      if (!continueRail || i < n)
        channels.push(this.channelOf(drive, Math.abs(this.dest[i] - this.start_[i]), drive.TargetSpeed * factor));
    }
    if (!this.startProfile(channels, target, continueRail ? this.fallbackJoints : this.profile)) return;
    this.continuingRail = continueRail; this.jointProgress = 0;
    // Publish frozen goals immediately, including on LIN fallback. Profiles own the samples.
    for (let i = 0; i <= n; i++) (i < n ? p._axisDrives[i] : ext.drive).targetPosition = this.dest[i];
    this.kind = 'ptp';
    this.target = target;
    this.ext = ext;
    this.capture(ext);
    clearProblem(`ik-path-external-axis-config-changed:${p._nodePath}`);
    this._active = true;
    p._observedTarget = 'moved';
    p._activeMoving = true;
  }

  /** Solve the six joints for a pose in F0 at the rail value `eMm` (Fixed), closest to the current joints. Null when unreachable. */
  private solveStep(pos: Vector3, quat: Quaternion, eMm: number, frame: ExternalAxisFrame, ext: ExternalAxisLink): number[] | null {
    const p = this.p;
    const robot = p._robot;
    const solve = externalAxisHooks()?.solve;
    if (!robot || !solve) return null;
    const limits = externalAxisLimits(ext);
    p._seed.length = p._axisDrives.length;
    for (let i = 0; i < p._axisDrives.length; i++) p._seed[i] = p._axisDrives[i].currentPosition;
    const result = solve(robot, [pos.x, pos.y, pos.z], [quat.x, quat.y, quat.z, quat.w], {
      mode: 'Fixed', valueMm: eMm, lowerMm: limits ? limits.lowerMm : -1e6, upperMm: limits ? limits.upperMm : 1e6,
      direction: frame.direction, unitsPerMm: frame.unitsPerMm, reference: p._seed, cobotOpts: p._cobotOpts,
    });
    return result && result.status === 'Ok' ? result.angles : null;
  }

  /**
   * LIN (2.7a E). The profile obeys the tool-path limits AND the rail limits (a pure rail move, L = 0, is limited
   * by the rail alone). Returns false (PTP fallback) like the 6-axis LIN branch.
   */
  private startLinear(target: RVIKTarget, ext: ExternalAxisLink): 'started' | 'fallback' | 'refused' {
    const p = this.p;
    const motion = p._activeSegment!;
    const fallback = (reason: string): 'fallback' => { p.linFallback(reason); return 'fallback'; };
    const robot = p._robot;
    if (!robot || !externalSolveAvailable() || p._axisDrives.length !== 6) return fallback('unavailable');
    const prev = p._segmentStart;
    const start = prev?.matrixWorld ?? p._path[p.NumTarget - 1]?.node.matrixWorld;
    const railStart = prev?.ExternalAxisPos ?? ext.drive.currentPosition;
    if (!start || !Number.isFinite(railStart)) return fallback('unavailable');
    if (!ikSolverRegistry.claimLiveSolve(robot.node.uuid)) return fallback('unavailable');
    const frame = computeExternalAxisFrame(ext);
    if (!frame) return fallback('unavailable');
    poseInF0(frame, start, p._p3, p._q4);
    this.linStartPos.set(p._p3[0], p._p3[1], p._p3[2]);
    this.linStartQuat.set(p._q4[0], p._q4[1], p._q4[2], p._q4[3]);
    poseInF0(frame, motion.matrixWorld, p._p3, p._q4);
    this.linEndPos.set(p._p3[0], p._p3[1], p._p3[2]);
    this.linEndQuat.set(p._q4[0], p._q4[1], p._q4[2], p._q4[3]);
    this.railStart = railStart;
    this.railEnd = motion.ExternalAxisPos;
    if (p.toolChangedSincePreviousDispatch()) {
      const chain = robot.getJointChain();
      if (!chain) return fallback('unavailable');
      const pose = chainFk(chain, p._axisDrives.map(d => d.currentPosition)).tcp;
      this.railStart = ext.drive.currentPosition;
      this.linStartPos.fromArray(pose.pos);
      this.linStartQuat.fromArray(pose.quat);
      this.linStartPos.x += frame.direction[0] * this.railStart * frame.unitsPerMm;
      this.linStartPos.y += frame.direction[1] * this.railStart * frame.unitsPerMm;
      this.linStartPos.z += frame.direction[2] * this.railStart * frame.unitsPerMm;
    }
    // Guard rail, as in the 6-axis branch: the start solution must be where the previous segment parked the robot.
    const startAngles = this.solveStep(this.linStartPos, this.linStartQuat, this.railStart, frame, ext);
    p._seed.length = p._axisDrives.length;
    for (let i = 0; i < p._axisDrives.length; i++) p._seed[i] = p._axisDrives[i].currentPosition;
    const reason = linStartCheck(true, startAngles, p._seed, true, p._axisDrives);
    if (reason) return fallback(reason);
    if (Math.abs(ext.drive.currentPosition - this.railStart) > 1) return fallback('start-jump');
    if (!this.solveStep(this.linEndPos, this.linEndQuat, this.railEnd, frame, ext)) return fallback('end-unreachable');

    // Physical tool path length: the full linear part of F0 (a non-uniform scale converts every direction, not only the rail's).
    const toolMm = chainLengthMm(frame, this.linEndPos.x - this.linStartPos.x, this.linEndPos.y - this.linStartPos.y, this.linEndPos.z - this.linStartPos.z);
    if (!this.startProfile([
      { delta: toolMm, speed: motion.LinearSpeedToTarget, acceleration: motion.LinearAcceleration, jerk: 0 },
      this.channelOf(ext.drive, Math.abs(this.railEnd - this.railStart), ext.drive.TargetSpeed),
    ], target)) return 'refused';
    this.frame = frame;
    this.kind = 'lin';
    this.target = target;
    this.ext = ext;
    this.capture(ext);
    clearProblem(`ik-path-external-axis-config-changed:${p._nodePath}`);
    this._active = true;
    return 'started';
  }

  /** Write one sample to the owned drives: kinematic axes in overwrite mode, the end snapped (like `stepLinear`). */
  private apply(values: readonly number[], end: boolean): void {
    const owned = this.p._ownedDrives;
    for (let i = 0; i < owned.length; i++) {
      const d = owned[i];
      const a = values[i];
      if (isDynamicAxis(d)) {
        d.targetPosition = a;
        commandAxisPosition(d, a);
        continue;
      }
      if (end) {
        d.positionOverwrite = false;
        commandAxisPosition(d, a, true);
      } else {
        d.positionOverwrite = true;
        d.currentPosition = a;
      }
    }
  }

  step(dt: number): void {
    const p = this.p;
    const target = this.target!;
    const ext = this.ext;
    if (!ext) { this.stop(); return; }
    // The limits, speeds, acceleration, jerk or direction of the rail or a joint changed while the segment runs: the
    // profile and the destination checks were made for the old values, so the run is cancelled by name (a foreign
    // edit never gets here, it does not change these fields).
    if (this.configChanged(ext)) {
      const reason = 'external-axis-config-changed: a limit, speed, acceleration, jerk, direction or offset of the rail or a joint drive changed during the run; restart the path.';
      this.cancelForConfigChange(reason);
      return;
    }
    // 2.7a D: the path's override acts every step, like the LIN branch (plan-2676 D5: the global
    // simulation speed is more fixed steps, never a larger one).
    const override = MathUtils.clamp(p.SpeedOverride, 0.0001, 10);
    const u = this.continuingRail
      ? (this.jointProgress >= 1 ? 1 : this.fallbackJoints.step(dt, override)) : this.profile.step(dt, override);
    if (this.continuingRail) {
      this.jointProgress = u;
      if (this.railProgress < 1) this.railProgress = this.profile.step(dt, override);
    }
    const end = u >= 1 && (!this.continuingRail || this.railProgress >= 1);
    const n = p._axisDrives.length;
    const values = this.values;
    if (this.kind === 'ptp') {
      for (let i = 0; i <= n; i++) values[i] = end ? this.dest[i] : this.start_[i] + u * (this.dest[i] - this.start_[i]);
      if (this.continuingRail) values[n] = this.railProgress >= 1 ? this.railEnd
        : this.railStart + this.railProgress * (this.railEnd - this.railStart);
    } else {
      const frame = this.frame!;
      const e = end ? this.railEnd : this.railStart + u * (this.railEnd - this.railStart);
      p._stepPos.lerpVectors(this.linStartPos, this.linEndPos, u);
      p._stepQuat.slerpQuaternions(this.linStartQuat, this.linEndQuat, u);
      const raw = this.solveStep(p._stepPos, p._stepQuat, e, frame, ext);
      const angles = raw ? resolveAxisPositions(raw, p._axisDrives) : null;
      if (raw && !angles) {
        this.stop();
        p.refuseLimitPose(target);
        return;
      }
      if (angles) for (let i = 0; i < n; i++) p._seed[i] = p._axisDrives[i].currentPosition;
      if (!angles || linMaxJump(angles, p._seed, p._axisDrives) > LIN_MAX_STEP_JUMP_DEG) {
        // Same guard rail as the 6-axis LIN branch: hand the rest of the segment to the joint-space move.
        const motion = p._activeSegment;
        p.linFallback(angles ? 'step-jump' : 'step-unreachable');
        // A listener may cancel, reset or start another run synchronously.
        if (p._activeSegment !== motion || this.target !== target) return;
        this._active = false;
        this.startPtp(target, ext, true);
        if (!this._active) { this.stop(); return; }
        // The LIN profile has already advanced exactly once this tick. Commit
        // that rail sample and the first bounded PTP joint sample immediately.
        // A stationary rail has no remaining trajectory to wait for. The
        // tool's LIN duration must not delay the bounded joint replacement.
        this.railProgress = Math.abs(this.railEnd - this.railStart) <= 1e-12 ? 1 : u;
        this.jointProgress = this.fallbackJoints.step(dt, override);
        const done = this.jointProgress >= 1 && this.railProgress >= 1;
        for (let i = 0; i < n; i++) values[i] = this.jointProgress >= 1 ? this.dest[i]
          : this.start_[i] + this.jointProgress * (this.dest[i] - this.start_[i]);
        values[n] = e;
        this.apply(values, done);
        if (done) this.stop();
        return;
      }
      for (let i = 0; i < n; i++) values[i] = angles[i];
      values[n] = e;
    }
    this.apply(values, end);
    if (end) this.stop();
  }
}

/** Factory installed through the hooks. */
export function createExternalPathDriver(path: RVIKPath): ExternalPathDriver { return new ExternalPathDriverImpl(path); }
