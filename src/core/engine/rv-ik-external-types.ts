// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Types of the external-axis solve (plan-2397). Types only, so the startup graph never pays for them. */
import type { ArmConfiguration } from './rv-ik-configured-solution';
import type { CobotSolveOpts, IKSolution, JointChainParams, OpwParams } from './rv-ik-solver';

/** plan-2397: how the external (rail) axis value is determined for one target. */
export type ExternalAxisMode = 'Fixed' | 'Auto';

/** Result status of the external-axis solve; mirrors the Rust `STATUS_*` constants. */
export type ExternalSolveStatus =
  | 'Ok' | 'Unreachable' | 'NoSolution' | 'SearchExhausted' | 'LimitExceeded' | 'BadInput' | 'UnsupportedGeometry';

/** Auto-search cost weights (plan-2397 2.3). Defaults are the values measured in Phase 0/0b. */
export interface ExternalAxisWeights {
  /** Cost per metre of rail travel since the previous value [1/m]. */
  travelPerM: number;
  /** Cost for joints close to their limits (0 = centre, 1 = at the limit) [-]. */
  jointReserve: number;
  /** Cost per metre of deviation from the preferred offset [1/m]. */
  offsetPerM: number;
  /** Preferred offset of the base relative to the target along the rail [mm]. */
  preferredOffsetMm: number;
}

/** Fixed search resolution of the Auto search (plan-2397 2.5a point 6). */
export interface ExternalSearchParams {
  /** Grid points per candidate interval (2..257). */
  gridPoints: number;
  /** Bisection iterations per window edge. */
  bisectionIterations: number;
  /** Golden-section iterations. */
  goldenIterations: number;
}

/**
 * One external-axis solve in SOLVER space: pose, rail direction, previous joints and limits are already in
 * the frame and joint space the core reads (the caller in rv-ik-external-solve.ts prepares them).
 */
export interface ExternalSolveRequest {
  /** Cold configured search: the ABI returns candidates only at its selected rail position. */
  configuration?: ArmConfiguration;
  /** Prepared drive-space branch predicate; no WASM ABI or angle convention changes. */
  configurationAccepts?: (solverAngles: readonly number[]) => boolean;
  kind: 'pieper' | 'cobot';
  mode: ExternalAxisMode;
  /** Target position [m] and orientation (x,y,z,w) in the fixed frame F0, in the core's frame. */
  pos: [number, number, number];
  quat: [number, number, number, number];
  /** Unit vector of the positive rail direction in the same frame. */
  railDirection: [number, number, number];
  lowerMm: number;
  upperMm: number;
  /** Chain units per rail millimetre (default 0.001: a metre chain). A scaled placement passes its factor. */
  unitsPerMm?: number;
  /** Fixed: the rail value [mm]. */
  valueMm: number;
  /** Auto: previous rail value [mm] (cost and tie-break reference). */
  previousMm?: number;
  /** Previous joints in solver space [deg]; used for the cost reference and at wrist singularities. */
  previousJoints?: ArrayLike<number>;
  /** Joint limits in solver space [deg]. */
  jointLower: ArrayLike<number>;
  jointUpper: ArrayLike<number>;
  weights: ExternalAxisWeights;
  search: ExternalSearchParams;
  /** Test tool: skips the closed-form UR recognition; a Cobot then takes the numeric route
   * (the generic rail solve when released, else the Newton-Raphson search). */
  forceCore?: boolean;
  /** Opt in to the generic Auto rail solve. */
  allowGeneric?: boolean;
  /** Cobot only: the chain and NR options. Pieper reads `opw` only. */
  chain?: JointChainParams;
  opw?: OpwParams;
  cobotOpts?: CobotSolveOpts;
}

export interface ExternalSolveRaw {
  status: ExternalSolveStatus;
  /** Chosen (Auto) or given (Fixed) rail value [mm]. */
  externalAxisMm: number;
  /** Joint configurations in solver space (reachable ones only), core order. */
  solutions: IKSolution[];
  cost: number;
  /** Number of validity probes of the Auto search. */
  probes: number;
  /** True when the closed-form UR solution was used as the probe. */
  closedForm: boolean;
  /** True when the generic rail solver ran. */
  generic?: boolean;
}

