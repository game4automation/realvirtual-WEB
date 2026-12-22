// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-live-forces-types.ts — plain-data views of the live axis forces (plan-2281),
 * served by the private mechanism through `MechanismUiBridge.liveForcesSnapshot`
 * and read by the public live-force plugin, the Private Axis Forces window
 * (plan-2282) and `mechanism.forces`. Types plus the plugin id — no runtime code.
 */

/** One force-reporting joint of a {@link MechanismLiveForcesSnapshot}. */
export interface MechanismLiveForceJointView {
  jointPath: string;
  /** Component key of the joint on its node (`KinematicJoint`, `KinematicJoint_1`, …). */
  componentType: string;
  name: string;
  /** N for a Prismatic joint, N·m for a Revolute one. */
  unit: 'N' | 'N·m';
  /** Axial force / torque of the LAST sample; meaningful only while `valid`. */
  value: number;
  valid: boolean;
  /** Motor torque in N·m from the joint's DriveTrain, or null without one. */
  motorTorque: number | null;
  motorValid: boolean;
  /** DriveTrain reference lines, N·m; null when not given (0 in the file). */
  ratedTorque: number | null;
  peakTorque: number | null;
  /** False unless the DriveTrain is ticked Verified AND names a DataSource. */
  motorVerified: boolean;
  dataSource: string;
  /**
   * Path of the link this joint moves (BodyB, else BodyA) — the chart⇄model hover
   * key (plan-2282). Optional: an older bridge does not send it.
   */
  linkPath?: string | null;
  /** Joint origin in world space, scene units (m). Optional (plan-2282). */
  originWorld?: [number, number, number];
  /** Unit joint axis in world space. Optional (plan-2282). */
  axisWorld?: [number, number, number];
}

/** A live-force finding (count mismatch, invalid role, drive-train mismatch …). */
export interface MechanismLiveForceFindingView {
  code: string;
  message: string;
  jointPath: string | null;
}

/** Status of the last live-force sample. Only `ok` carries numbers. */
export type MechanismLiveForceStatus =
  | 'ok' | 'waiting' | 'dynamics-invalid' | 'mapping-unavailable' | 'mapping-singular' | 'probe-failed';

/**
 * The live axis forces of ONE mechanism with `LiveForces` on (plan-2281): the
 * values of the last sample the mechanism took on its own `ForceSampleRate`.
 * Reading it never triggers a solve.
 */
export interface MechanismLiveForcesSnapshot {
  mechanismPath: string;
  name: string;
  /** 'mapped' = ForceCarrying joints by virtual work, 'direct' = the driven joints' own forces. */
  mode: 'direct' | 'mapped';
  windowS: number;
  sampleRateHz: number;
  /** Increments with every sample (valid or not); 0 = none yet. */
  sampleSeq: number;
  /** Seconds of live operation at the last sample. */
  timeS: number;
  status: MechanismLiveForceStatus;
  statusText: string;
  /** True when at least one link mass is a geometric estimate (bounding box / hull) without an entered mass. */
  massesEstimated: boolean;
  /** cond(J) of the last mapped sample, or null. */
  conditionNumber: number | null;
  invalidSamples: number;
  /** Wall time of the last sample's evaluation, ms (mapping + probes). */
  lastSampleCostMs: number;
  findings: MechanismLiveForceFindingView[];
  joints: MechanismLiveForceJointView[];
}

// ─── The live-force store as its views read it (plan-2282: moved here from the
//     removed left panel, so the Private window reads the plugin by id, never by class) ──

/** Plugin id under which the live-force store is registered (`viewer.getPlugin`). */
export const LIVE_FORCES_PLUGIN_ID = 'mechanism-live-forces';

/** Window figures of one series (see `windowMetrics`). */
export interface LiveForceMetricsView {
  current: number | null;
  peak: number | null;
  rms: number | null;
}

/** One joint's rings, oldest → newest, NaN = invalid sample. */
export interface LiveForceSeriesView {
  key: string;
  jointPath: string;
  name: string;
  unit: 'N' | 'N·m';
  /** Moved link of the joint (hover key), or null when the bridge sends none. */
  linkPath: string | null;
  force: number[];
  forceMetrics: LiveForceMetricsView;
  motor: number[] | null;
  motorMetrics: LiveForceMetricsView | null;
  ratedTorque: number | null;
  peakTorque: number | null;
  motorVerified: boolean;
  dataSource: string;
}

/** One live mechanism as a view draws it. */
export interface LiveForceMechanismView {
  path: string;
  snapshot: MechanismLiveForcesSnapshot;
  /** Sample times, aligned with every series. */
  time: number[];
  capacity: number;
  series: LiveForceSeriesView[];
}

/** What a view needs from the live-force plugin (a structural type — no class import). */
export interface LiveForcesStoreLike {
  /** Notified when the set of live mechanisms changes. */
  subscribe(cb: () => void): () => void;
  getListVersion(): number;
  readonly livePaths: readonly string[];
  /** Bumped with every stored sample (views poll it). */
  readonly sampleVersion: number;
  views(): LiveForceMechanismView[];
}

/**
 * The live-force members of `MechanismUiBridge` (plan-2281), declared here so the
 * startup-path registry file only carries an `extends`. Optional so an older or
 * fake bridge stays a valid implementation.
 */
export interface MechanismLiveForcesBridge {
  /** Paths of every mechanism with `LiveForces` on. Empty = no icon, nothing sampled. */
  sizingSnapshot?(mechanismPath: string): MechanismSizingSnapshot | null;
  listLiveForceMechanisms?(): string[];
  /** The live axis forces of one mechanism, or null when it is unknown or LiveForces is off. */
  liveForcesSnapshot?(mechanismPath: string): MechanismLiveForcesSnapshot | null;
}

/** Plain sizing data shared by the bridge, commands and views. Margins are ratios except worstMargin (percent). */
export type MechanismSizingCriterionVerdict = 'pass' | 'warn' | 'fail' | 'unknown';
export type MechanismSizingVerdict = 'pass' | 'fail' | 'incomplete' | 'none';
export interface MechanismSizingCriterion {
  id: string; unit: string; required: number | null; rated: number; margin: number | null;
  verdict: MechanismSizingCriterionVerdict; hint?: boolean; note?: string;
}
/** Provenance of a drive train's datasheet values: ticked Verified with a source, assumed with a source, or no usable source. */
export type MechanismSizingDataBasis = 'verified' | 'assumed' | 'missing';
export interface MechanismSizingAssumedTrain { name: string; jointPath: string; dataSource: string }
export interface MechanismSizingChannel {
  dataBasis: MechanismSizingDataBasis;
  id: string; name: string; jointPath: string; driveTrainPath: string; verified: boolean; dataSource: string;
  validSamples: number; invalidSamples: number; validRatio: number; criteria: MechanismSizingCriterion[];
  lastCycleCriteria: MechanismSizingCriterion[] | null; verdict: MechanismSizingVerdict; worst: MechanismSizingCriterion | null;
}
export interface MechanismSizingSnapshot {
  verdict: MechanismSizingVerdict; incompleteReasons: string[]; window: 'Session' | 'LastCycle';
  safetyFactor: number; minValidSampleRatio: number; validCycles: number; worstAxis: string;
  worstMargin: number | null; channels: MechanismSizingChannel[]; hasFindings: boolean;
  /** 'assumed' when at least one drive train runs on assumed (unverified but sourced) data. */
  dataBasis: 'verified' | 'assumed'; assumedDriveTrains: MechanismSizingAssumedTrain[];
}
