// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ik-external-solve.ts - the public entry of the external-axis IK solve (plan-2397 Phase 1).
 *
 * A robot stands on a rail (7th axis). The fixed frame F0 is the RobotIK node at rail value 0; the base
 * at rail value e is `F0 * Trans(direction * e)`. The solve distributes a target pose in F0 on a rail
 * value and six joints: `Fixed` takes the rail value as given, `Auto` lets the protected core search it
 * (deterministic, see plan-2397 2.5/2.5a). The core itself is private; without a provider this entry
 * returns null (replay-only, tier 'none' as for every other solve).
 *
 * Frame and unit contract (the same split as solvePieperForRobot, nothing moves into Rust):
 * - target pose and `direction` are in the robot-local chain frame ('chain'), meters; the rail value is mm.
 * - the pose conversion for the Pieper core, the drive/solver angle mapping, limits and the previous
 *   configuration go through the SAME helpers as solvePieperForRobot (preparePieperRobot, pieperPoseIn,
 *   pieperAnglesOut) - there is no second path.
 * - every returned configuration is checked against `chainFk` in Basis(e) (0.1 mm / 0.1 deg) before it is
 *   offered, exactly like the Pieper guard.
 * The rail value is a physical rail position in mm; `unitsPerMm` converts it to chain units (default 0.001, a
 * metre chain; a scaled placement passes its factor, plan-2397 Phase 2).
 */

import { selectConfiguredSolution, type ArmConfiguration, type ConfigurationRefusal } from './rv-ik-configured-solution';
import {
  ikSolverRegistry, isSerialChain, pieperAnglesOut, pieperPoseIn, preparePieperRobot, pieperToolTcpRefusal,
  PIEPER_FK_ORIENTATION_TOLERANCE_DEG, PIEPER_FK_POSITION_TOLERANCE_MM,
  type CobotSolveOpts, type JointChainParams, type OpwParams, type PieperPrep,
} from './rv-ik-solver';
import type {
  ExternalAxisMode, ExternalAxisWeights, ExternalSearchParams, ExternalSolveRequest, ExternalSolveStatus, ExternalSolveRaw,
} from './rv-ik-external-types';
import { isReleased } from '../rv-release-gate';
import { DriveDirection } from './rv-coordinate-utils';
import type { AxisAngleDrive } from './rv-axis-angle-utils';
import { chainFk, createChainFkResult, orientationErrorDeg, positionErrorMm, type Quat, type Vec3 } from './rv-robot-fk';
import type { RVRobotIK } from './rv-robot-ik';

/** Generic Auto rail solving follows the plan-2527 development release gate. */
export function genericRailSolveReleased(): boolean {
  return isReleased('ik.externalAxis.genericAuto');
}

/** Auto-search cost weights (plan-2397 2.3); the values measured in Phase 0/0b. */
export const DEFAULT_EXTERNAL_AXIS_WEIGHTS: Readonly<ExternalAxisWeights> = Object.freeze({
  travelPerM: 1, jointReserve: 2, offsetPerM: 0.5, preferredOffsetMm: 0,
});

/** Fixed search resolution of the Auto search (plan-2397 2.5a point 6). */
export const DEFAULT_EXTERNAL_SEARCH: Readonly<ExternalSearchParams> = Object.freeze({
  gridPoints: 33, bisectionIterations: 16, goldenIterations: 20,
});

/** Options of one external-axis solve. */
export interface ExternalSolveOptions {
  configuration?: ArmConfiguration;
  mode: ExternalAxisMode;
  /** Fixed: the rail value [mm]. Ignored in Auto. */
  valueMm?: number;
  /** Rail travel limits [mm] (the limits of the rail drive). */
  lowerMm: number;
  upperMm: number;
  /** Positive rail direction as a vector in the robot-local chain frame (normalised here). */
  direction: Vec3;
  /** Chain units per rail millimetre in the robot-local chain frame (default 0.001: a metre chain; plan-2397 Phase 2). */
  unitsPerMm?: number;
  /** Previous rail value [mm] (Auto: cost and tie-break reference). */
  previousMm?: number;
  /** Previous / seed joint values in drive values [deg]: reference of the closest-configuration choice and of the cost. */
  reference?: readonly number[];
  weights?: Partial<ExternalAxisWeights>;
  search?: Partial<ExternalSearchParams>;
  /** Drive-value joint limits [deg]; default: the limits of the robot's drives, else +-360. */
  jointLimits?: { lower: ArrayLike<number>; upper: ArrayLike<number> };
  /** Cobot only: NR options of the Newton-Raphson kernel. */
  cobotOpts?: CobotSolveOpts;
  /** Test tool: skips the closed-form UR recognition; a Cobot then takes the numeric route
   * (the generic rail solve when released, else the Newton-Raphson search). */
  forceCore?: boolean;
}

export interface ExternalSolveResult {
  configurationRefusal?: ConfigurationRefusal;
  refusalCode?: 'tool-tcp-solver-unsupported';
  status: ExternalSolveStatus;
  /** Chosen (Auto) or given (Fixed) rail value [mm]. */
  externalAxisMm: number;
  /** The configuration (drive values) closest to the reference among the verified ones; null when none. */
  angles: number[] | null;
  /** All configurations that closed against chainFk in Basis(e), drive values, core order. */
  solutions: number[][];
  cost: number;
  probes: number;
  /** True when the closed-form UR solution served as the probe. */
  closedForm: boolean;
  generic: boolean;
}

const _fk = createChainFkResult();
const _pos: Vec3 = [0, 0, 0];
const _quat: Quat = [0, 0, 0, 1];
const _pos1: Vec3 = [0, 0, 0];
const _quat1: Quat = [0, 0, 0, 1];

function unit(v: Vec3): Vec3 | null {
  const n = Math.hypot(v[0], v[1], v[2]);
  return Number.isFinite(n) && n > 1e-12 ? [v[0] / n, v[1] / n, v[2] / n] : null;
}

/**
 * Drive-value limits per joint for the core search (a drive without limits, or no drive, gets +-360 deg) and
 * the limit drives of the final choice: exactly the limits the core was given, so the selected angles can
 * never leave the requested window (an unlimited joint stays unlimited in the final unwrap).
 */
function driveLimits(robot: RVRobotIK, opts: ExternalSolveOptions):
  { lower: number[]; upper: number[]; selection: AxisAngleDrive[] } {
  const lower: number[] = [], upper: number[] = [], selection: AxisAngleDrive[] = [];
  const drives = robot.getAxisDrives();
  for (let i = 0; i < 6; i++) {
    const d = drives?.[i];
    const explicitLo = opts.jointLimits?.lower[i];
    const explicitHi = opts.jointLimits?.upper[i];
    const limited = explicitLo !== undefined || explicitHi !== undefined || !!d?.UseLimits;
    const lo = explicitLo ?? (d?.UseLimits ? d.LowerLimit : -360);
    const hi = explicitHi ?? (d?.UseLimits ? d.UpperLimit : 360);
    lower.push(lo); upper.push(hi);
    selection.push({
      Direction: d?.Direction ?? DriveDirection.RotationZ,
      UseLimits: limited, LowerLimit: lo, UpperLimit: hi, currentPosition: d?.currentPosition ?? 0,
    });
  }
  return { lower, upper, selection };
}

/** The final angles themselves (not a representation of them) stand inside every limited joint's window. */
function withinSelectionLimits(angles: readonly number[], selection: readonly AxisAngleDrive[]): boolean {
  for (let i = 0; i < selection.length; i++) {
    const s = selection[i];
    if (!Number.isFinite(angles[i])) return false;
    if (s.UseLimits && (angles[i] < s.LowerLimit || angles[i] > s.UpperLimit)) return false;
  }
  return true;
}

/** Drive values -> core space for the Pieper kernel (inverse of pieperAnglesOut), limits and previous joints. */
function toSolverSpace(prep: PieperPrep | null, lower: number[], upper: number[], previous: readonly number[] | undefined):
  { lo: number[]; hi: number[]; prev: number[] | undefined } {
  if (!prep) return { lo: lower, hi: upper, prev: previous ? [...previous] : undefined };
  const lo: number[] = [], hi: number[] = [];
  const prev: number[] | undefined = previous ? [] : undefined;
  for (let i = 0; i < 6; i++) {
    if (prep.adapter) {
      // drive = sign * theta + offset  =>  theta = sign * (drive - offset)
      const s = prep.adapter.sign[i], o = prep.adapter.offsetDeg[i];
      const a = s * (lower[i] - o), b = s * (upper[i] - o);
      lo.push(Math.min(a, b)); hi.push(Math.max(a, b));
      if (prev) prev.push(s * (previous![i] - o));
    } else {
      // Stored Unity OPW: drive = theta - Offset  =>  theta = drive + Offset
      const o = prep.unityDrives?.[i]?.Offset ?? 0;
      lo.push(lower[i] + o); hi.push(upper[i] + o);
      if (prev) prev.push(previous![i] + o);
    }
  }
  return { lo, hi, prev };
}

/**
 * The external-axis entry (plan-2397). Returns null when no capable solver is loaded (replay-only) or the
 * robot cannot be solved at all (no chain / OPW geometry, a serial SCARA chain, a Cobot without the pro tier).
 * Otherwise the result carries the core's status; `Ok` always means at least one configuration closed
 * against the chain FK in Basis(e).
 */
export function solveExternalForRobot(robot: RVRobotIK, posF0: Vec3, quatF0: Quat, opts: ExternalSolveOptions): ExternalSolveResult | null {
  if (!ikSolverRegistry.canSolveExternal) return null;
  const dir = unit(opts.direction);
  const fail = (status: ExternalSolveStatus): ExternalSolveResult => ({
    status, externalAxisMm: opts.valueMm ?? 0, angles: null, solutions: [], cost: 0, probes: 0, closedForm: false, generic: false,
  });
  if (!dir) return fail('BadInput');
  for (let i = 0; i < 3; i++) if (!Number.isFinite(posF0[i])) return fail('BadInput');
  for (let i = 0; i < 4; i++) if (!Number.isFinite(quatF0[i])) return fail('BadInput');

  const cobot = robot.WristType === 'NonSpherical';
  let prep: PieperPrep | null = null;
  let chain: JointChainParams | null;
  let opw: OpwParams | null;
  if (cobot) {
    chain = robot.getJointChain();
    if (!chain || isSerialChain(chain) || !ikSolverRegistry.canSolveCobot) return null;
    opw = robot.getOpwParams();
  } else {
    const refusal = pieperToolTcpRefusal(robot);
    if (refusal) return { ...fail('UnsupportedGeometry'), refusalCode: refusal };
    prep = preparePieperRobot(robot);
    if (!prep) return null;
    chain = prep.chain;
    opw = prep.params;
  }

  // Target and rail direction in the frame the core reads. The Pieper conversion is affine in the position
  // for a fixed orientation, so the converted direction is the difference of two converted poses.
  let railDir: Vec3 = dir;
  if (prep) {
    pieperPoseIn(prep, posF0, quatF0, _pos, _quat);
    pieperPoseIn(prep, [posF0[0] + dir[0], posF0[1] + dir[1], posF0[2] + dir[2]], quatF0, _pos1, _quat1);
    const converted = unit([_pos1[0] - _pos[0], _pos1[1] - _pos[1], _pos1[2] - _pos[2]]);
    if (!converted) return fail('BadInput');
    railDir = converted;
  } else {
    for (let i = 0; i < 3; i++) _pos[i] = posF0[i];
    for (let i = 0; i < 4; i++) _quat[i] = quatF0[i];
  }

  const limits = driveLimits(robot, opts);
  // The reference is always given to the core (zero when the caller has none): the core orders and costs the
  // configurations by the same wrapped distance selectClosest applies below, so the cost belongs to the
  // configuration that is selected.
  const reference = opts.reference ?? new Array<number>(6).fill(0);
  const space = toSolverSpace(prep, limits.lower, limits.upper, reference);
  const weights = { ...DEFAULT_EXTERNAL_AXIS_WEIGHTS, ...opts.weights };
  const search = { ...DEFAULT_EXTERNAL_SEARCH, ...opts.search };
  let branchRefusal: ConfigurationRefusal | undefined;
  const request: ExternalSolveRequest = {
    kind: cobot ? 'cobot' : 'pieper', mode: opts.mode, configuration: opts.configuration,
    configurationAccepts: opts.configuration && opts.configuration !== 'Auto' ? solverAngles => {
      const angles = [...solverAngles]; if (prep) pieperAnglesOut(prep, angles);
      const selected = selectConfiguredSolution([{ angles, reachable: true }], reference, limits.selection, chain, opts.configuration);
      if (selected.refusal === 'configuration-singular' || selected.refusal && branchRefusal !== 'configuration-singular'
        && (selected.refusal === 'configuration-no-solution' || branchRefusal === undefined)) branchRefusal = selected.refusal;
      return !!selected.angles;
    } : undefined,
    ...(cobot && opts.mode === 'Auto' && genericRailSolveReleased() ? { allowGeneric: true } : {}),
    pos: [_pos[0], _pos[1], _pos[2]], quat: [_quat[0], _quat[1], _quat[2], _quat[3]], railDirection: railDir,
    lowerMm: opts.lowerMm, upperMm: opts.upperMm, unitsPerMm: opts.unitsPerMm, valueMm: opts.valueMm ?? 0,
    previousMm: opts.previousMm, previousJoints: space.prev,
    jointLower: space.lo, jointUpper: space.hi, weights, search, forceCore: opts.forceCore,
    chain: cobot ? chain! : undefined, opw: opw ?? undefined, cobotOpts: cobot && chain!.toolTcp && opts.mode === 'Fixed'
      ? { ...opts.cobotOpts, warmStart: opts.cobotOpts?.warmStart ?? Float64Array.from(reference) }
      : opts.cobotOpts,
  };
  const raw = ikSolverRegistry.solveExternal(request);
  if (!raw) return null;
  // Both kernels share the physical TCP endcheck and the drive-limit selection.
  const verify = (raw: ExternalSolveRaw): ExternalSolveResult => {
    const result: ExternalSolveResult = {
      status: raw.status, externalAxisMm: raw.externalAxisMm, angles: null, solutions: [],
      cost: raw.cost, probes: raw.probes, closedForm: raw.closedForm, generic: raw.generic === true,
    };
    if (raw.status !== 'Ok') {
      if (opts.configuration && opts.configuration !== 'Auto') result.configurationRefusal = branchRefusal ?? 'configuration-no-solution';
      return result;
    }

    // Endcheck: every configuration must close against the chain in Basis(e) = F0 * Trans(direction * e).
    const e = raw.externalAxisMm * (opts.unitsPerMm ?? 0.001);
    const target: Vec3 = [posF0[0] - dir[0] * e, posF0[1] - dir[1] * e, posF0[2] - dir[2] * e];
    for (const solution of raw.solutions) {
      if (!solution.reachable || solution.angles.length !== 6) continue;
      const angles = [...solution.angles];
      if (prep) pieperAnglesOut(prep, angles);
      if (!angles.every(Number.isFinite)) continue;
      const tcp = chainFk(chain!, angles, _fk).tcp;
      if (positionErrorMm(tcp.pos, target) < PIEPER_FK_POSITION_TOLERANCE_MM
          && orientationErrorDeg(tcp.quat, quatF0) < PIEPER_FK_ORIENTATION_TOLERANCE_DEG) result.solutions.push(angles);
    }
    if (result.solutions.length === 0) {
      // The core said Ok but nothing closes: report it as the unproven failure of the mode.
      result.status = opts.mode === 'Fixed' ? 'Unreachable' : 'SearchExhausted';
      return result;
    }
    const selected = selectConfiguredSolution(result.solutions.map(angles => ({ angles, reachable: true })), reference, limits.selection, chain, opts.configuration);
    result.angles = selected.angles;
    if (selected.refusal) result.configurationRefusal = selected.refusal;
    if (result.angles && !withinSelectionLimits(result.angles, limits.selection)) result.angles = null;
    if (!result.angles) {
      // Every closed configuration is refused by the drives' limits in every representation.
      result.status = opts.mode === 'Fixed' ? 'Unreachable' : 'SearchExhausted';
      result.solutions = [];
    }
    return result;
  };
  const result = verify(raw);
  if (result.status === 'Ok' || !cobot || !chain!.toolTcp || opts.mode !== 'Fixed') return result;

  const valueMm = opts.valueMm ?? 0;
  const unitsPerMm = opts.unitsPerMm ?? 0.001;
  // Retain the core's input/rail validation; a numeric retry must not bypass it.
  if (!Number.isFinite(valueMm) || !Number.isFinite(unitsPerMm) || unitsPerMm <= 0
      || valueMm < opts.lowerMm || valueMm > opts.upperMm || raw.status === 'BadInput') return result;
  const e = valueMm * unitsPerMm;
  const target: Vec3 = [posF0[0] - dir[0] * e, posF0[1] - dir[1] * e, posF0[2] - dir[2] * e];
  // Cobot angles already are drive degrees. The chain includes the tool frame;
  // no OPW ToolOffset or additional tool transform belongs here.
  const solutions = ikSolverRegistry.solveCobot(chain!, target, quatF0, {
    ...opts.cobotOpts, warmStart: Float64Array.from(reference),
  });
  if (!solutions) return result;
  return verify({ status: 'Ok', externalAxisMm: valueMm, solutions,
    cost: raw.cost, probes: raw.probes, closedForm: false, generic: false });
}
