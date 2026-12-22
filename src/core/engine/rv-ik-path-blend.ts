// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// tier-boundary 5/7: loaded by the feature body; no private imports.
// signals 6: actions use the target's writer and the path's existing reset timer.
// component-model 7: geometry is mm; authored joints stay in drive units.
import { Quaternion, type Object3D } from 'three';
import type { RVDrive } from './rv-drive';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVIKTarget } from './rv-ik-target';
import type { NodeRegistry } from './rv-node-registry';
import type { ExternalAxisLink } from './rv-external-axis-link';
import { IKPathMotionSnapshot, LIN_MAX_STEP_JUMP_DEG, linAvailable, linSolveStep, type IKPathRunEvent, type IKPathTargetCursor, type RVIKPath } from './rv-ik-path';
import { ikSolverRegistry, solveFrameFor, targetPoseInBase } from './rv-ik-solver';
import { motionJointChainFor } from './rv-motion-joint-chain';
import { chainFk, createChainFkResult, type Vec3 } from './rv-robot-fk';
import { resolveAxisPositions, type AxisAngleDrive } from './rv-axis-angle-utils';
import { commandAxisPosition, isDynamicAxis } from './rv-axis-contract';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import type { CreatePathBlendDriver, PathBlendDriver, PathBlendRun, PathBlendTargetSpec } from './rv-path-blend-port';
import { RAIL_CHANNEL, RailBlendConfig, RailBlendGeometry, ptpBlendPercentRail } from './rv-ik-path-blend-rail';
import { robotToolState } from './rv-robot-tool-tcp-port';

type CornerReason = 'collinear' | 'reversal' | 'action-zone-not-entered';
interface BlendCorner { d: number; capped: boolean; reason: CornerReason | null; minZoneDistance: number; }
export const IK_PATH_BLEND_CORNER_CODES = Object.freeze({
  configMismatch: 'ik-path-blend-config-mismatch',
  ptpLimitClamped: 'ik-path-blend-ptp-limit-clamped',
  curveRejected: 'ik-path-blend-curve-rejected',
  samplingTolerance: 'ik-path-blend-sampling-tolerance',
  radiusClamped: 'ik-path-blend-radius-clamped',
} as const);

export interface BlendLegSample { u: number; tcp: Vec3; arcMm: number; }
const LEG_MAX_SAMPLES = 1024;
const LEG_CHORD_MM = 0.1;
const distance = (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Adaptive FK polyline. A coarse grid plus interior probes detects returning/multi-turn legs. */
export function sampleBlendLeg(at: (u: number) => Vec3, minimumSegments = 64): BlendLegSample[] | null {
  if (!Number.isFinite(minimumSegments) || minimumSegments >= LEG_MAX_SAMPLES) return null;
  const result: BlendLegSample[] = [{ u: 0, tcp: at(0), arcMm: 0 }];
  let failed = false;
  const split = (a: BlendLegSample, u: number, tcp: Vec3, depth: number): void => {
    if (failed) return;
    const midU = (a.u + u) / 2, mid = at(midU);
    let error = 0;
    for (const fraction of [1 / 3, 0.5, 2 / 3]) {
      const point = fraction === 0.5 ? mid : at(a.u + (u - a.u) * fraction);
      const chord: Vec3 = [0, 0, 0];
      for (let k = 0; k < 3; k++) chord[k] = a.tcp[k] + (tcp[k] - a.tcp[k]) * fraction;
      error = Math.max(error, distance(point, chord));
    }
    if (!Number.isFinite(error) || result.length >= LEG_MAX_SAMPLES || depth > 30) { failed = true; return; }
    if (error >= LEG_CHORD_MM) {
      split(a, midU, mid, depth + 1);
      if (!failed) split(result[result.length - 1], u, tcp, depth + 1);
    } else result.push({ u, tcp, arcMm: a.arcMm + distance(a.tcp, tcp) });
  };
  const segments = Math.max(64, Math.ceil(minimumSegments));
  for (let i = 1; i <= segments && !failed; i++) split(result[result.length - 1], i / segments, at(i / segments), 0);
  return failed ? null : result;
}

/** Distance in parameter space from the corner to its last sphere entry (incoming) or first exit (outgoing). */
export function blendSphereFraction(leg: readonly BlendLegSample[], center: Vec3, radiusMm: number, incoming: boolean): number {
  const end = incoming ? leg.length - 1 : 0;
  for (let i = end, j = i + (incoming ? -1 : 1); j >= 0 && j < leg.length; i = j, j += incoming ? -1 : 1) {
    const a = leg[i], b = leg[j];
    if (distance(b.tcp, center) <= radiusMm) continue;
    let aa = 0, bb = 0, cc = -radiusMm * radiusMm;
    for (let k = 0; k < 3; k++) {
      const d = b.tcp[k] - a.tcp[k], p = a.tcp[k] - center[k];
      aa += d * d; bb += 2 * p * d; cc += p * p;
    }
    const t = aa > 0 ? Math.max(0, Math.min(1, (-bb + Math.sqrt(Math.max(0, bb * bb - 4 * aa * cc))) / (2 * aa))) : 0;
    const u = a.u + (b.u - a.u) * t;
    return incoming ? 1 - u : u;
  }
  return 1;
}

function legArcAt(leg: readonly BlendLegSample[], u: number): number {
  let low = 1, high = leg.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (leg[mid].u < u) low = mid + 1;
    else high = mid;
  }
  if (low < leg.length) {
    const a = leg[low - 1], b = leg[low];
    return a.arcMm + (b.arcMm - a.arcMm) * (u - a.u) / (b.u - a.u);
  }
  return leg[leg.length - 1].arcMm;
}
function legFractionAtArc(leg: readonly BlendLegSample[], arc: number): number {
  for (let i = 1; i < leg.length; i++) if (leg[i].arcMm >= arc) {
    const a = leg[i - 1], b = leg[i], span = b.arcMm - a.arcMm;
    return span > 0 ? a.u + (b.u - a.u) * (arc - a.arcMm) / span : b.u;
  }
  return 1;
}

/** Equal requested TCP travel on both legs; kernel-unit conversion belongs to the provider. */
export function blendSphereCorner(kind: NonNullable<PathBlendTargetSpec['corner']>['kind'], pred: readonly BlendLegSample[],
  succ: readonly BlendLegSample[], center: Vec3, radiusMm: number): NonNullable<PathBlendTargetSpec['corner']> {
  const f1 = blendSphereFraction(pred, center, radiusMm, true), f2 = blendSphereFraction(succ, center, radiusMm, false);
  const total = pred[pred.length - 1].arcMm;
  const mm = Math.min(total - legArcAt(pred, 1 - f1), legArcAt(succ, f2));
  return { kind, mm, fractionPred: 1 - legFractionAtArc(pred, total - mm), fractionSucc: legFractionAtArc(succ, mm) };
}

export function blendJointSequence(targets: readonly (readonly number[])[], drives: readonly AxisAngleDrive[], actual: readonly number[]): number[][] | null {
  const result: number[][] = [];
  let previous = actual;
  for (const target of targets) {
    const next = resolveAxisPositions(target, drives, [], previous);
    if (!next) return null;
    result.push(next); previous = next;
  }
  return result;
}

/** Compare developed, feasible setpoints; wrapping here would hide a forbidden winding. */
export function blendConfigurationMatches(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => Number.isFinite(v) && Number.isFinite(b[i]) && Math.abs(v - b[i]) <= LIN_MAX_STEP_JUMP_DEG);
}

export function ptpBlendPercent(start: readonly number[], end: readonly number[],
  drives: readonly Pick<RVDrive, 'TargetSpeed' | 'Acceleration' | 'Jerk'>[], speed: number):
  { percent: NonNullable<PathBlendTargetSpec['ptpPercent']>; clamped: boolean; stationary: boolean } | null {
  if (!Number.isFinite(speed) || speed <= 0 || start.length !== drives.length || end.length !== drives.length
    || !start.every(Number.isFinite) || !end.every(Number.isFinite)) return null;
  const delta = end.map((v, i) => Math.abs(v - start[i])), L = Math.max(0, ...delta);
  const percent = { velocity: 100, acceleration: 100, deceleration: 100, jerk: 100 };
  let clamped = speed > 1;
  for (const [channel, field] of [['velocity', 'TargetSpeed'], ['acceleration', 'Acceleration'],
    ['deceleration', 'Acceleration'], ['jerk', 'Jerk']] as const) {
    const values = drives.map(d => d[field]);
    if (values.some(v => !Number.isFinite(v) || v <= 0)) return null;
    if (L === 0) continue;
    const nominal = Math.max(...values);
    let bound = Infinity;
    for (let i = 0; i < delta.length; i++) if (delta[i] > 0) bound = Math.min(bound, values[i] * L / delta[i]);
    const value = 100 * bound / nominal * Math.min(speed, 1);
    if (!Number.isFinite(value) || value <= 0) return null;
    clamped ||= value > 100;
    percent[channel] = Math.min(100, value);
  }
  return { percent, clamped, stationary: L === 0 };
}

/** The tangent arc stands in for the kernel curve in this action-zone pre-check. */
export function blendCorner(prev: Vec3, corner: Vec3, next: Vec3, radiusMm: number): BlendCorner {
  const a = prev.map((v, i) => v - corner[i]), b = next.map((v, i) => v - corner[i]);
  const la = Math.hypot(...a), lb = Math.hypot(...b);
  const alpha = la > 0 && lb > 0
    ? Math.acos(Math.max(-1, Math.min(1, a.reduce((sum, v, i) => sum + v * b[i], 0) / (la * lb)))) : 0;
  if (alpha < 0.01) return { d: 0, capped: false, reason: 'reversal', minZoneDistance: 0 };
  if (alpha > Math.PI - 0.01) return { d: 0, capped: false, reason: 'collinear', minZoneDistance: 0 };
  let d = radiusMm / Math.tan(alpha / 2);
  const shorter = Math.min(la, lb), capped = d > 0.5 * shorter;
  if (capped) d = 0.45 * shorter;
  const r = d * Math.tan(alpha / 2), minZoneDistance = r * (1 / Math.sin(alpha / 2) - 1);
  // Require 1e-6 mm of zone clearance: a tangent-only touch is not reliable after IK rounding.
  return { d, capped, minZoneDistance,
    reason: minZoneDistance > radiusMm - 1e-6 ? 'action-zone-not-entered' : null };
}

/** Only the path fields and methods this controller uses; private on RVIKPath. */
interface IKPathInternals {
  readonly node: Object3D;
  readonly runSeq: number;
  NumTarget: number;
  SpeedOverride: number;
  CurrentTarget: RVIKTarget | null;
  LastTarget: RVIKTarget | null;
  _robot: RVRobotIK | null;
  _registry: NodeRegistry | null;
  _nodePath: string;
  _axisDrives: RVDrive[];
  _ownedDrives: RVDrive[];
  _ext: ExternalAxisLink | null;
  _path: RVIKTarget[];
  _observedTarget: 'moved' | 'skipped-no-angles' | null;
  _activeMoving: boolean;
  _activeSegment: IKPathMotionSnapshot | null;
  _segmentStart: IKPathMotionSnapshot | null;
  _targetCursor: IKPathTargetCursor | null;
  _targetCursors: Set<IKPathTargetCursor>;
  _linResume: Float64Array | null;
  _pendingReset: { addr: string; at: number } | null;
  _simTime: number;
  emitRun(type: IKPathRunEvent['type'], index?: number, reason?: string): void;
  drivePtpToTarget(target: RVIKTarget, motion?: IKPathMotionSnapshot): void;
  driveToTarget(target: RVIKTarget, motion?: IKPathMotionSnapshot): void;
  setSignal(addr: string | null, value: boolean): void;
  cancelWithReason(reason: string): void;
  resumeFrozenTarget(): void;
  createTargetCursor(index: number): IKPathTargetCursor;
  precheckTool(target: RVIKTarget, motion?: IKPathMotionSnapshot | null): boolean;
  toolChangedSinceStart(): boolean;
  planToolChanges(targets: readonly RVIKTarget[], motions: readonly IKPathMotionSnapshot[]): void;
  recordToolDispatch(motion: IKPathMotionSnapshot): void;
}

export const IK_PATH_INTERNAL_KEYS = [
  'node', 'runSeq', 'NumTarget', 'SpeedOverride', 'CurrentTarget', 'LastTarget', '_robot', '_registry',
  '_nodePath', '_axisDrives', '_ownedDrives', '_ext', '_path', '_observedTarget', '_activeMoving',
  '_activeSegment', '_segmentStart', '_targetCursor', '_targetCursors', '_linResume', '_pendingReset', '_simTime', 'emitRun', 'drivePtpToTarget', 'driveToTarget', 'setSignal', 'cancelWithReason', 'resumeFrozenTarget', 'createTargetCursor',
  'precheckTool', 'toolChangedSinceStart', 'planToolChanges', 'recordToolDispatch',
] as const satisfies readonly (keyof IKPathInternals)[];
type IKPathView = Pick<IKPathInternals, typeof IK_PATH_INTERNAL_KEYS[number]>;

/** Slot addresses are non-empty strings; include feedback slots conservatively. */
// Phase 2 open points: (a) a slot bound or forced in the MIDDLE of a chain is not
// detected (only liveControlled is checked per step); (b) LogicStep/ST commands
// are covered by axis ownership and the robot lock, not by this check.
function externallyCommanded(drive: RVDrive): boolean {
  return drive.liveControlled || drive.driveBehaviors.some(behavior =>
    Object.values(behavior).some(value => typeof value === 'string' && value.length > 0));
}

/** Squared distance to a swept TCP segment, including a stationary sample. */
function sweptDistanceSquared(goal: Vec3, prev: Vec3, x: number, y: number, z: number): number {
  const dx = x - prev[0], dy = y - prev[1], dz = z - prev[2];
  const length2 = dx * dx + dy * dy + dz * dz;
  const u = length2 > 0 ? Math.max(0, Math.min(1,
    ((goal[0] - prev[0]) * dx + (goal[1] - prev[1]) * dy + (goal[2] - prev[2]) * dz) / length2)) : 0;
  return (prev[0] + u * dx - goal[0]) ** 2 + (prev[1] + u * dy - goal[1]) ** 2
    + (prev[2] + u * dz - goal[2]) ** 2;
}

interface ChainRun {
  driver: PathBlendDriver;
  robot: RVRobotIK;
  drives: RVDrive[];
  ownedDrives: RVDrive[];
  targets: RVIKTarget[];
  motions: IKPathMotionSnapshot[];
  cursors: IKPathTargetCursor[];
  specs: (PathBlendTargetSpec & { radiusMm: number })[];
  legs: (readonly BlendLegSample[] | null)[];
  starts: readonly (readonly number[])[];
  goals: Vec3[];
  first: number;
  reached: number;
  consumedCorners: number;
  haltingForOverride: boolean;
  held: boolean;
  key: string;
  out: Float64Array;
  angles: number[];
  previousTcp: Vec3;
  /** plan-2397 P6b: the rail geometry; null for a robot without an external axis (every rail field below unused). */
  rail: RailBlendGeometry | null;
  /** Seven-value axis vectors `[J1..J6, E1]` of each command's destination (rail only; the six-axis run reads specs). */
  dests: readonly (readonly number[])[] | null;
  /** The configuration the rail chain was planned with (rail only; checked before every step). */
  config: RailBlendConfig | null;
}

class PathBlendRunImpl implements PathBlendRun {
  private p: IKPathView | null;
  private owner: RVIKPath | null;
  private run: ChainRun | null = null;
  private waitingDrives: readonly RVDrive[] | null = null;
  private seq = -1;
  private suppressIndex = -1;
  private suppressSeq = -1;
  private overrideSuppressSeq = -1;
  private readonly reported = new Set<string>();
  private readonly cornerProblems = new Set<string>();
  private readonly fk = createChainFkResult();
  private readonly railTcp: Vec3 = [0, 0, 0];

  constructor(path: RVIKPath, private createDriver: CreatePathBlendDriver | null) {
    this.owner = path; this.p = path as unknown as IKPathView;
  }
  get active(): boolean { return this.run !== null || this.waitingDrives !== null; }

  private report(reason: string, detail: string, warning = false): void {
    const p = this.p;
    if (!p) return;
    if (this.seq !== p.runSeq) { this.seq = p.runSeq; this.reported.clear(); }
    const token = reason === 'rejected' ? `${reason}:${detail}` : reason;
    if (this.reported.has(token)) return;
    this.reported.add(token);
    if (reason === 'chain-aborted-live' || reason === 'action-zone-missed') {
      // Operator takeover and completion safety-net history are path notices.
      // Neither is a refused corner or kernel fault; retain their exact detail.
      const code = `ik-blend-${reason}`;
      reportProblem({ id: `${code}:${p._nodePath}`, code, severity: warning ? 'warning' : 'info',
        title: `IKPath "${p.node.name}" blending ${reason === 'chain-aborted-live' ? 'chain aborted' : 'action zone missed'}`, detail, nodePath: p._nodePath });
      return;
    }
    const code = reason === 'chain-halted-override'
      ? `ik-blend-${reason}` : `ik-path-blend-${reason}`;
    const target = p._path[p.NumTarget]?.node;
    const address = target ? p._registry?.getAddressForNode(target) : null;
    const nodePath = target ? p._registry?.getPathForNode(target) ?? p._nodePath : p._nodePath;
    const id = `${code}:${p._nodePath}`;
    this.cornerProblems.add(id);
    reportProblem({ id, code, severity: warning ? 'warning' : 'info',
      title: `IKPath "${p.node.name}" blending ${reason === 'chain-halted-override' ? 'halted by speed override' : warning ? 'rejected' : 'unavailable'}`,
      detail: `${address ?? nodePath}: ${detail} ErrorID 0 (no kernel fault).`, nodePath });
  }

  private unsupported(target: RVIKTarget): false {
    if (target.EnableBlending) this.report('unsupported', 'This target cannot start a supported LIN blending chain.');
    return false;
  }

  private reportCorner(reason: 'config-mismatch' | 'ptp-limit-clamped' | 'curve-rejected' | 'sampling-tolerance' | 'radius-clamped' | 'rejected' | CornerReason | 'invalid-limits',
    index: number | undefined, detail: string, clamp: 'speed' | 'trim' = 'trim', errorId = '0 (no kernel fault)'): void {
    const p = this.p;
    if (!p) return;
    const code = reason === 'config-mismatch' ? IK_PATH_BLEND_CORNER_CODES.configMismatch
      : reason === 'ptp-limit-clamped' ? IK_PATH_BLEND_CORNER_CODES.ptpLimitClamped
        : reason === 'curve-rejected' ? IK_PATH_BLEND_CORNER_CODES.curveRejected
          : reason === 'sampling-tolerance' ? IK_PATH_BLEND_CORNER_CODES.samplingTolerance
            : reason === 'radius-clamped' ? IK_PATH_BLEND_CORNER_CODES.radiusClamped : `ik-path-blend-${reason}`;
    const name = index === undefined ? '' : p._path[index]?.node.name ?? '';
    const address = index === undefined ? p._nodePath : `${p._nodePath}:${index}`;
    const id = `${code}:${address}${reason === 'ptp-limit-clamped' ? `:${clamp}` : ''}`;
    if (this.seq !== p.runSeq) { this.seq = p.runSeq; this.reported.clear(); }
    if (this.reported.has(id)) return;
    this.reported.add(id); this.cornerProblems.add(id);
    const node = index === undefined ? null : p._path[index]?.node;
    const nodePath = node ? p._registry?.getPathForNode(node) ?? p._nodePath : p._nodePath;
    const targetAddress = node ? p._registry?.getAddressForNode(node) ?? nodePath : p._nodePath;
    reportProblem({ id, code, severity: reason === 'rejected' ? 'warning' : 'info', title: `IKPath corner ${reason}`,
      detail: `${targetAddress}, target ${index ?? '?'} "${name}": ${detail} ErrorID ${errorId}.`, nodePath });
  }

  /** A failed submission/chain degrades every outstanding planned corner. Keep
   * each target selectable, including when a later enqueue refused the chain. */
  private reportFailedCorners(run: ChainRun, failed: string): void {
    const match = /^kernel:(\d+)$/.exec(failed), value = match ? Number(match[1]) : null;
    const errorId = value === null ? `unavailable (${failed})` : `${value} (16#${value.toString(16).toUpperCase().padStart(4, '0')})`;
    for (let i = run.reached; i < run.specs.length; i++) if (run.specs[i].corner) {
      this.reportCorner('rejected', run.specs[i].address?.index, `Blend chain refused: ${failed}; this corner uses ordinary replay.`, 'trim', errorId);
    }
  }

  tryStart(target: RVIKTarget): boolean {
    const p = this.p;
    if (!p || !this.owner || this.overrideSuppressSeq === p.runSeq) return false;
    if ((p._activeSegment?.ToolChange ?? target.ToolChange) !== 'None' || p.toolChangedSinceStart()) return false;
    if (this.active) return true;
    const robot = p._robot, drives = p._axisDrives, first = p.NumTarget;
    if (this.suppressSeq === p.runSeq && this.suppressIndex === first) {
      this.suppressIndex = -1;
      return false;
    }
    // LOP #893: The start point has no incoming corner, so there's nothing to blend or report.
    if (first < 1) return false;
    // plan-2397 P6b: a robot whose only extra axis is its linked rail blends with the rail as channel 6 (F0 geometry).
    const rail = p._ext ? RailBlendGeometry.of(p._ext) : null;
    if ((p._ext && !rail) || !p._registry || !robot || !drives.length || !linAvailable(robot, drives.length)) return this.unsupported(target);
    const chain = motionJointChainFor(robot);
    if (!chain || p._path[first] !== target) return this.unsupported(target);
    if (target.EnableBlending && p._ownedDrives.some(isDynamicAxis)) {
      this.report('dynamic-axes', 'Blending needs kinematic axes; this robot has dynamic axes, so every corner stops.'); return false;
    }
    if (target.EnableBlending && p._ownedDrives.some(externallyCommanded)) {
      this.report('drive-live-or-forced', 'A drive is live controlled or has a bound signal slot.'); return false;
    }
    // plan-2676 D5: the global simulation speed is more fixed steps, so blending runs at every factor.
    if (target.EnableBlending && p.SpeedOverride !== 1) {
      this.report('override', 'Blending requires a path speed override of 1.'); return false;
    }

    const frame = solveFrameFor(robot.WristType, chain);
    const q: [number, number, number, number] = [0, 0, 0, 1];
    const poseAt = (index: number): Object3D['matrixWorld'] =>
      index === first - 1 && p._segmentStart ? p._segmentStart.matrixWorld : p._path[index].node.matrixWorld;
    const position = (index: number): Vec3 => {
      if (rail) return rail.nodeMm(poseAt(index));
      const out: Vec3 = [0, 0, 0];
      targetPoseInBase(robot.node.matrixWorld, poseAt(index), out, q, frame);
      return [out[0] * 1000, out[1] * 1000, out[2] * 1000];
    };
    // With a rail every axis vector has seven values, the rail last (channel 6, mm): the current rail drive position
    // at the chain start, each target's ExternalAxisPos after it (outside the rail limits: the chain does not blend).
    const joints = new Map<number, number[]>([[first - 1, rail
      ? [...drives.map(d => d.currentPosition), rail.link.drive.currentPosition] : drives.map(d => d.currentPosition)]]);
    const jointAt = (index: number): number[] | null => {
      if (joints.has(index)) return joints.get(index)!;
      const previous = jointAt(index - 1), t = p._path[index];
      // LIN keeps MAIN's actual-drive reference; only PTP develops from the previous endpoint.
      let dest = previous && t ? t.InterpolationToTarget === 'Linear'
        ? resolveAxisPositions(t.AxisPos, drives, []) : resolveAxisPositions(t.AxisPos, drives, [], previous) : null;
      if (dest && rail) dest = rail.within(t.ExternalAxisPos) ? [...dest, t.ExternalAxisPos] : null;
      if (dest) joints.set(index, dest);
      return dest;
    };
    const railFk = rail ? createChainFkResult() : null;
    const legs = new Map<number, BlendLegSample[] | null>();
    const legAt = (index: number): BlendLegSample[] | null => {
      if (legs.has(index)) return legs.get(index)!;
      const start = jointAt(index - 1), end = jointAt(index);
      if (!start || !end) return null;
      if (rail) {
        // F0 tool line or PTP arc in the physical mm frame; the grid counts joint degrees only (a rail mm aliases nothing).
        const a = rail.axesMm(chain, start, railFk!), b = rail.axesMm(chain, end, railFk!);
        const linear = p._path[index].InterpolationToTarget === 'Linear';
        const delta = end.map((v, i) => v - start[i]);
        const leg = sampleBlendLeg(u => linear ? a.map((v, i) => v + (b[i] - v) * u) as Vec3
          : rail.axesMm(chain, start.map((v, i) => v + delta[i] * u), railFk!),
        linear ? 64 : Math.max(64, Math.ceil(Math.max(...delta.slice(0, RAIL_CHANNEL).map(Math.abs)) / 5)));
        legs.set(index, leg); return leg;
      }
      const a = chainFk(chain, start).tcp.pos.map(v => v * 1000) as Vec3;
      const b = chainFk(chain, end).tcp.pos.map(v => v * 1000) as Vec3;
      const linear = p._path[index].InterpolationToTarget === 'Linear';
      const delta = end.map((v, i) => v - start[i]);
      // The joint grid prevents full revolutions from aliasing as a straight chord.
      const leg = sampleBlendLeg(u => {
        if (linear) return a.map((v, i) => v + (b[i] - v) * u) as Vec3;
        const tcp = chainFk(chain, start.map((v, i) => v + delta[i] * u), this.fk).tcp.pos;
        return [tcp[0] * 1000, tcp[1] * 1000, tcp[2] * 1000];
      }, linear ? 64 : Math.max(64, Math.ceil(Math.max(...delta.map(Math.abs)) / 5)));
      legs.set(index, leg); return leg;
    };
    const continueLin = (index: number, seed: number[]): number[] | null => {
      if (rail) {
        const to = p._path[index];
        const result = rail.continueLin(robot, poseAt(index - 1), poseAt(index), seed[RAIL_CHANNEL], to.ExternalAxisPos,
          seed.slice(0, RAIL_CHANNEL), drives, blendConfigurationMatches);
        return result ? [...result, to.ExternalAxisPos] : null;
      }
      const a: Vec3 = [0, 0, 0], b: Vec3 = [0, 0, 0];
      const qa: [number, number, number, number] = [0, 0, 0, 1], qb: typeof qa = [0, 0, 0, 1];
      targetPoseInBase(robot.node.matrixWorld, poseAt(index - 1), a, qa, frame);
      targetPoseInBase(robot.node.matrixWorld, poseAt(index), b, qb, frame);
      const ra = new Quaternion(...qa), rb = new Quaternion(...qb), rot = new Quaternion();
      const steps = Math.max(1, Math.ceil(distance(a, b) * 1000 / 10), Math.ceil(ra.angleTo(rb) * 180 / Math.PI / 2));
      if (steps > 2000) return null;
      let current = seed;
      const warm = new Float64Array(drives.length), opts = {};
      for (let step = 0; step <= steps; step++) {
        const u = step / steps, pos = a.map((v, i) => v + (b[i] - v) * u) as Vec3;
        rot.slerpQuaternions(ra, rb, u);
        const raw = linSolveStep(robot, pos, [rot.x, rot.y, rot.z, rot.w], current, warm, opts);
        const next = raw ? resolveAxisPositions(raw, drives, [], current) : null;
        if (!next || !blendConfigurationMatches(next, current)) return null;
        current = next;
      }
      return current;
    };
    let firstCornerRefused = false;
    const cornerAt = (index: number): NonNullable<PathBlendTargetSpec['corner']> | undefined => {
      const t = p._path[index], next = p._path[index + 1];
      if (!t || !next || !t.EnableBlending || t.waitForSignalAddr || !(t.WaitForSeconds <= 0)) return undefined;
      // Stop before a change point; it must pass through ordinary arrival.
      if (t.ToolChange !== 'None' || next.ToolChange !== 'None') return undefined;
      // Do not prepare motion past a tool assertion that will fail at dispatch.
      if (next.ExpectedTool != null || next.node.userData?.realvirtual?.IKTarget?.ExpectedTool != null) {
        const expected = next.expectedToolNode();
        if (!expected || robotToolState(robot.node, p._registry!).tool !== expected) return undefined;
      }
      if (!Number.isFinite(t.BlendRadius) || t.BlendRadius <= 0) return undefined;
      const incomingLin = t.InterpolationToTarget === 'Linear', outgoingLin = next.InterpolationToTarget === 'Linear';
      if (!incomingLin || !outgoingLin) {
        const before = jointAt(index - 1), at = jointAt(index), after = jointAt(index + 1);
        if (!before || !at || !after) return undefined;
        if (incomingLin !== outgoingLin) {
          const continuous = incomingLin ? continueLin(index, before) : continueLin(index + 1, at);
          if (!continuous || !blendConfigurationMatches(continuous, incomingLin ? at : after)) {
            if (index === first) firstCornerRefused = true;
            this.reportCorner('config-mismatch', index, 'The continuous LIN solution differs from the feasible PTP setpoints; this corner stops.');
            return undefined;
          }
        }
        const pred = legAt(index), succ = legAt(index + 1);
        if (!pred || !succ) {
          if (index === first) firstCornerRefused = true;
          this.reportCorner('sampling-tolerance', index, 'FK chord error could not be bounded below 0.1 mm within 1024 samples; this corner stops.');
          return undefined;
        }
        const center = pred[pred.length - 1].tcp;
        const result = blendSphereCorner(incomingLin ? 'lin-ptp' : outgoingLin ? 'ptp-lin' : 'ptp-ptp', pred, succ, center, t.BlendRadius);
        return result.mm > 0 ? result : undefined;
      }
      if (rail && !rail.uniform) {
        // The kernel fits a LIN-LIN arc in the chain metric and does not validate it; under a non-uniform rail frame
        // scale that arc can leave the physical action sphere, so the corner stops (P6b review #1).
        if (index === first) firstCornerRefused = true;
        this.reportCorner('curve-rejected', index, 'curve-rejected: the rail frame is not uniformly scaled, so a LIN-LIN curve cannot be kept inside the physical action sphere; this corner stops.');
        return undefined;
      }
      const a = position(index - 1), b = position(index), c = position(index + 1);
      const corner = blendCorner(a, b, c, t.BlendRadius);
      if (corner.reason) {
        this.reportCorner(corner.reason, index, `Corner at target ${index}: ${corner.reason}.`);
        return undefined;
      }
      if (corner.capped) this.reportCorner('radius-clamped', index,
        `BlendRadius ${t.BlendRadius} mm requests more than half the shorter leg; tangent trim capped to ${corner.d} mm (0.45 of the shorter leg).`);
      return { kind: 'lin-lin', mm: corner.d, fractionPred: corner.d / distance(a, b), fractionSucc: corner.d / distance(b, c) };
    };
    let corner = cornerAt(first);
    if (corner === undefined) return firstCornerRefused ? false : this.unsupported(target);

    const specs: ChainRun['specs'] = [], targets: RVIKTarget[] = [], goals: Vec3[] = [];
    for (let index = first; ; index++) {
      const t = p._path[index];
      const motion = t.InterpolationToTarget === 'Linear' ? 'lin' : 'ptp';
      if (motion === 'lin' && (!Number.isFinite(t.LinearSpeedToTarget) || t.LinearSpeedToTarget <= 0
        || !Number.isFinite(t.LinearAcceleration) || t.LinearAcceleration <= 0)) {
        this.reportCorner('invalid-limits', index, 'Every chain target needs finite, positive LIN speed and acceleration.'); return false;
      }
      const dest = jointAt(index), previous = jointAt(index - 1);
      if (!dest || !previous) return this.unsupported(target);
      const ptp = motion !== 'ptp' ? null : rail ? ptpBlendPercentRail(previous, dest, drives, rail.link.drive, t.SpeedToTarget)
        : ptpBlendPercent(previous, dest, drives, t.SpeedToTarget);
      if (motion === 'ptp' && !ptp) {
        this.reportCorner('invalid-limits', index, 'Every PTP chain target needs finite, positive speed, acceleration and jerk; SpeedToTarget must be positive.'); return false;
      }
      if (ptp?.clamped) this.reportCorner('ptp-limit-clamped', index, 'PTP dynamics or SpeedToTarget were clamped to the drive limits.', 'speed');
      specs.push({ axisPos: rail ? dest.slice(0, RAIL_CHANNEL) : dest, motion, ...(ptp ? { ptpPercent: ptp.percent } : {}),
        ...(rail ? { externalAxisMm: dest[RAIL_CHANNEL] } : {}),
        address: { index, name: t.node.name }, radiusMm: t.BlendRadius,
        linearSpeed: t.LinearSpeedToTarget, linearAcceleration: t.LinearAcceleration,
        ...(corner === undefined ? {} : { corner, ...(corner.kind === 'lin-lin' ? { cornerMm: corner.mm } : {}) }) });
      targets.push(t);
      if (rail) goals.push(rail.axesMm(chain, dest, this.fk));
      else {
        const tcp = chainFk(chain, dest, this.fk).tcp.pos;
        goals.push([tcp[0] * 1000, tcp[1] * 1000, tcp[2] * 1000]);
      }
      if (corner === undefined) break;
      corner = cornerAt(index + 1);
    }

    const key = robot.node.uuid, held = ikSolverRegistry.hasLiveSolveClaim(key);
    const motions = targets.map(t => t === target && p._activeSegment ? p._activeSegment : new IKPathMotionSnapshot(t));
    for (let i = 0; i < targets.length; i++) if (!p.precheckTool(targets[i], motions[i])) return true;
    // Claims are keyed per ROBOT: a second claimer for this robot is released and
    // re-claimed with the IKPath's (a known limitation); other robot keys stay untouched.
    if (held) ikSolverRegistry.releaseLiveSolve(key);
    let driver: PathBlendDriver | null = null;
    try {
      driver = this.createDriver?.({ owner: this.owner, label: p._nodePath, robot, registry: p._registry,
        drives, linearSpeed: specs[0].linearSpeed, linearAcceleration: specs[0].linearAcceleration,
        ...(rail ? { externalAxis: rail.link } : {}) }) ?? null;
    } catch { /* provider failure = ordinary replay */ }
    if (!driver) {
      if (held) ikSolverRegistry.claimLiveSolve(key);
      return this.unsupported(target);
    }
    const angles = drives.map(d => d.currentPosition), tcp = chainFk(chain, angles, this.fk).tcp.pos;
    // With a rail the run writes seven drives (the rail drive last, the kernel's channel 6) and traces the F0 tool point.
    this.run = { driver, robot, drives: rail ? [...drives, rail.link.drive] : drives.slice(), ownedDrives: p._ownedDrives.slice(), targets, specs,
      motions,
      cursors: targets.map((_, i) => p.createTargetCursor(first + i)),
      legs: specs.map((s, i) => s.motion === 'ptp' ? legAt(first + i) : null),
      starts: specs.map((_, i) => jointAt(first + i - 1)!),
      goals, first, reached: 0, consumedCorners: 0, haltingForOverride: false, held, key,
      out: new Float64Array(rail ? drives.length + 1 : drives.length), angles,
      previousTcp: rail ? rail.tcpMm(chain, angles, rail.link.drive.currentPosition, this.fk, [0, 0, 0]) : [tcp[0] * 1000, tcp[1] * 1000, tcp[2] * 1000],
      rail, dests: rail ? specs.map((_, i) => jointAt(first + i)!) : null, config: null };
    if (rail) {
      this.run.config = new RailBlendConfig(this.run.drives);
      clearProblem(`ik-path-external-axis-config-changed:${p._nodePath}`);
    }
    p.planToolChanges(targets, motions);
    for (const motion of motions) p.recordToolDispatch(motion);
    for (const spec of specs) {
      if (!driver.enqueue(spec)) {
        this.reportFailedCorners(this.run, driver.poll().failed ?? `enqueue refused at target ${spec.address?.index}`);
        this.abort('enqueue'); return false;
      }
    }
    p.CurrentTarget = target;
    if (p._targetCursor) p._targetCursors.delete(p._targetCursor);
    p._targetCursor = this.run.cursors[0];
    p._activeSegment = this.run.motions[0];
    p._observedTarget = 'moved';
    p._activeMoving = false;
    return true;
  }

  private resumeFromCurrent(p: IKPathView, robot: RVRobotIK | null, drives: readonly RVDrive[]): void {
    const chain = robot ? motionJointChainFor(robot) : null;
    if (!chain) return;
    // FK TCP and solveFrameFor both use the chain target convention.
    const { pos, quat } = chainFk(chain, drives.map(d => d.currentPosition), this.fk).tcp;
    p._linResume = Float64Array.of(...pos, ...quat);
  }

  step(dt: number): void {
    const run = this.run, p = this.p;
    if (!p) return;
    if (this.waitingDrives) {
      let waitingForLive = false;
      // Release overwrite for every drive that goes live while waiting.
      for (let i = 0; i < this.waitingDrives.length; i++) {
        const drive = this.waitingDrives[i];
        if (drive.liveControlled) {
          drive.positionOverwrite = false;
          waitingForLive = true;
        }
      }
      if (waitingForLive) return;
      this.waitingDrives = null;
      if (p.CurrentTarget) {
        this.resumeFromCurrent(p, p._robot, p._axisDrives);
        p.resumeFrozenTarget();
      }
      return;
    }
    if (!run) return;
    if (p.toolChangedSinceStart()) {
      this.abort('tool-change');
      this.resumeFromCurrent(p, p._robot, p._axisDrives);
      if (p.CurrentTarget) p.resumeFrozenTarget();
      return;
    }
    for (let i = 0; i < run.ownedDrives.length; i++) {
      const drive = run.ownedDrives[i];
      if (drive.liveControlled) {
        this.abort('live');
        this.waitingDrives = run.ownedDrives;
        this.report('chain-aborted-live', `chain aborted: drive ${drive.node.name || drive.name} went live`, true);
        return;
      }
    }
    if (!run.haltingForOverride && p.SpeedOverride !== 1) {
      run.driver.halt();
      run.haltingForOverride = true;
      this.overrideSuppressSeq = p.runSeq;
      this.report('chain-halted-override', 'Speed override changed during a blend chain; the path braked to a stop and continues the current target unblended.');
    }
    // Rail chain: the kernel copied limits and dynamics at the start; an own edit cancels the run by name, exactly
    // like the rail segment driver (2.7a), also while the drives sit in positionOverwrite (P6b review #2).
    if (run.config?.changed()) {
      const reason = 'external-axis-config-changed: a limit, speed, acceleration, jerk, direction or offset of the rail or a joint drive changed during the blend chain; restart the path.';
      reportProblem({ id: `ik-path-external-axis-config-changed:${p._nodePath}`, severity: 'warning',
        code: 'ik-path-external-axis-config-changed', title: `IKPath "${p.node.name}" stopped: rail configuration changed`,
        detail: reason, nodePath: p._nodePath });
      p.cancelWithReason(reason);
      return;
    }
    const ok = run.driver.step(dt, run.out), poll = run.driver.poll();
    while (run.consumedCorners < poll.corners.length) {
      const corner = poll.corners[run.consumedCorners++];
      this.reportCorner(corner.reason, corner.index, corner.detail);
    }
    if (!ok || poll.failed) {
      this.reportFailedCorners(run, poll.failed ?? 'kernel-fault');
      this.abort('failed');
      if (p.CurrentTarget) this.fallBack(p, run, p.CurrentTarget);
      return;
    }
    for (let i = 0; i < run.drives.length; i++) {
      run.drives[i].positionOverwrite = true;
      run.drives[i].currentPosition = run.out[i];
      if (i < run.angles.length) run.angles[i] = run.out[i];
    }
    const chain = motionJointChainFor(run.robot);
    if (!chain) {
      this.report('rejected', 'joint-chain-unavailable', true);
      this.abort('failed');
      if (p.CurrentTarget) this.fallBack(p, run, p.CurrentTarget);
      return;
    }
    let x: number, y: number, z: number;
    if (run.rail) {
      const tcp = run.rail.tcpMm(chain, run.angles, run.out[RAIL_CHANNEL], this.fk, this.railTcp);
      x = tcp[0]; y = tcp[1]; z = tcp[2];
    } else {
      const tcp = chainFk(chain, run.angles, this.fk).tcp.pos;
      x = tcp[0] * 1000; y = tcp[1] * 1000; z = tcp[2] * 1000;
    }
    while (run.reached < run.targets.length - 1) {
      const goal = run.goals[run.reached], radius = run.specs[run.reached].radiusMm;
      const leg = run.legs[run.reached];
      if (leg && poll.done <= run.reached) {
        const start = run.starts[run.reached], end = run.dests ? run.dests[run.reached] : run.specs[run.reached].axisPos;
        let leading = 0;
        for (let i = 1; i < end.length; i++) if (Math.abs(end[i] - start[i]) > Math.abs(end[leading] - start[leading])) leading = i;
        const delta = end[leading] - start[leading];
        // The rail run reads channel 6 from the kernel output (its angles hold the six joints only).
        const u = delta === 0 ? 1 : Math.max(0, Math.min(1, ((run.rail ? run.out[leading] : run.angles[leading]) - start[leading]) / delta));
        // E4: a returning PTP leg must traverse the TCP arc before its terminal action zone.
        // Once done(i) hands over to the curve, the actual swept TCP owns zone entry, as for LIN.
        if (leg[leg.length - 1].arcMm - legArcAt(leg, u) > radius) break;
      }
      if (sweptDistanceSquared(goal, run.previousTcp, x, y, z) > radius * radius) {
        // done(i) marks the tangent point, not a miss; command i+1 carries the curve out.
        const curveOutDone = poll.done > run.reached + 1;
        // A stop that aborts command i+1 leaves target i uncounted for ordinary replay.
        if (!curveOutDone) break;
        this.report('action-zone-missed', `Command for target ${run.first + run.reached} completed without entering its action zone.`, true);
      }
      this.blendReached(run);
      // A target action or run observer can cancel/dispose synchronously.
      if (this.run !== run) return;
    }
    run.previousTcp[0] = x; run.previousTcp[1] = y; run.previousTcp[2] = z;
    // Stopping aborts the outstanding commands; leave their actions for ordinary replay.
    if (poll.stopped) {
      this.snap(run);
      this.release();
      if (p.CurrentTarget) {
        if (run.haltingForOverride) this.resumeFromCurrent(p, run.robot, run.drives);
        const motion = this.motionFor(p, run, p.CurrentTarget);
        if (motion) {
          this.suppressIndex = p.NumTarget; this.suppressSeq = p.runSeq;
          p.driveToTarget(p.CurrentTarget, motion);
        }
      }
      return;
    }
    if (poll.done === run.specs.length) {
      this.snap(run);
      this.release();
      this.rebaseTarget(p);
      p._activeMoving = true;
    }
  }

  /**
   * Replay the current target after a kernel failure. Six axes: the joint-space PTP, as before. With a rail the
   * six-axis PTP would leave the rail standing, so the path's own dispatch runs the target with blending suppressed
   * for it: the rail segment driver moves joints and rail on one profile (plan-2397 2.7a B/C).
   */
  private fallBack(p: IKPathView, run: ChainRun, target: RVIKTarget): void {
    const motion = this.motionFor(p, run, target);
    if (!motion) return;
    if (!run.rail) { p.drivePtpToTarget(target, motion); return; }
    this.suppressIndex = p.NumTarget; this.suppressSeq = p.runSeq;
    p.driveToTarget(target, motion);
  }

  /** The copied window owns its target order even if authoring inserts/removes/reorders points. */
  private motionFor(p: IKPathView, run: ChainRun, target: RVIKTarget): IKPathMotionSnapshot | null {
    const index = run.reached;
    if (run.targets[index] !== target) {
      p.cancelWithReason('blend-target-missing: the current target is not in the planned window');
      return null;
    }
    this.rebaseTarget(p);
    return run.motions[index];
  }

  private rebaseTarget(p: IKPathView): void {
    if (p._targetCursor) p.NumTarget = p._targetCursor.index;
  }

  private snap(run: ChainRun): void {
    for (let i = 0; i < run.drives.length; i++) {
      run.drives[i].positionOverwrite = false;
      commandAxisPosition(run.drives[i], run.out[i], true);
    }
  }

  private blendReached(run: ChainRun): void {
    const p = this.p!, idx = run.first + run.reached, target = run.targets[run.reached++];
    p.emitRun('target-reached', idx);
    if (this.run !== run) return;
    // Flush the single timer before the next action can replace its address (or re-set the same signal).
    if (target.setSignalAddr && target.SetSignalDuration > 0 && p._pendingReset) {
      const pending = p._pendingReset;
      p._pendingReset = null;
      p.setSignal(pending.addr, false);
      if (this.run !== run) return;
    }
    // Only motion is frozen; arrival actions, signals, waits and Pick&Place read live target data.
    target.onAtTarget();
    if (this.run !== run) return;
    if (target.setSignalAddr && target.SetSignalDuration > 0) {
      p._pendingReset = { addr: target.setSignalAddr, at: p._simTime + target.SetSignalDuration };
    }
    p.LastTarget = target;
    if (p._targetCursor) p._targetCursors.delete(p._targetCursor);
    p._targetCursor = run.cursors[run.reached];
    p.CurrentTarget = run.targets[run.reached];
    p._segmentStart = run.motions[run.reached - 1];
    p._activeSegment = run.motions[run.reached];
    this.rebaseTarget(p);
  }

  private release(): void {
    const run = this.run;
    if (!run) return;
    this.run = null;
    if (this.p) for (const cursor of run.cursors) {
      if (cursor !== this.p._targetCursor) this.p._targetCursors.delete(cursor);
    }
    try { run.driver.release(); }
    finally { if (run.held) ikSolverRegistry.claimLiveSolve(run.key); }
  }

  abort(reason: string): void {
    if ((reason === 'ownership' || reason === 'live') && this.active && this.p) {
      this.suppressIndex = this.p.NumTarget; this.suppressSeq = this.p.runSeq;
    } else if (reason !== 'ownership') this.suppressIndex = -1;
    this.waitingDrives = null;
    if (reason === 'live' && this.run) {
      // Let live drives update immediately; keep the other drives on overwrite hold.
      for (const drive of this.run.ownedDrives) {
        if (drive.liveControlled) drive.positionOverwrite = false;
      }
    }
    this.release();
  }
  dispose(): void {
    for (const id of this.cornerProblems) clearProblem(id);
    this.cornerProblems.clear();
    this.abort('dispose'); this.p = null; this.owner = null; this.createDriver = null; this.reported.clear();
  }
}

export function createPathBlendRun(path: RVIKPath, createChainDriver: CreatePathBlendDriver): PathBlendRun {
  return new PathBlendRunImpl(path, createChainDriver);
}
