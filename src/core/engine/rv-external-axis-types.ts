// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-external-axis-types.ts - the types of the external axis read interface (plan-2397 Phase 2, 2.4). TYPE-ONLY: this
 * module has no runtime code, so importing it puts nothing into the startup bundle (NF8).
 *
 * A robot stands on a linear rail (7th axis). The `ExternalAxis` component (feature `external-axis`, loaded
 * on demand) puts one {@link ExternalAxisLink} per robot into the registry of `rv-external-axis-registry.ts`; the
 * engine (`RVIKPath`, the authoring helper, the visualizer) asks `externalAxisOf(robot)` (the seam in
 * `rv-external-axis-link.ts`) and gets null when the robot has no external axis - then nothing here is ever
 * evaluated and the robot behaves bit-identically to before (F15). The engine never imports the feature (plugins 2).
 *
 * Frame contract (plan-2397 2.3, F1): the fixed frame F0 is the RobotIK node at rail value 0 (drive
 * position 0). The base at rail value e (mm) is `F0 * Trans(direction * e * unitsPerMm)`, with `direction`
 * the unit rail direction and `unitsPerMm` the chain units per rail millimetre, both in the robot-local
 * chain frame. F0 is computed ANALYTICALLY from the static ancestors of the rail drive and the drive's own
 * home pose, never from the world matrix of the moving robot (`matrixWorld` lags the fixed step: the IK
 * path ticks before the drives, the scene refreshes matrices once per frame).
 */

import type { RVViewer } from '../rv-viewer';
import type { Matrix3, Matrix4, Object3D } from 'three';
import type { RVDrive } from './rv-drive';
import type { RVRobotIK } from './rv-robot-ik';
import type { Quat, Vec3 } from './rv-robot-fk';
import type { RVIKPath } from './rv-ik-path';
import type { RVIKTarget } from './rv-ik-target';
import type { OpwParams, IKSolution } from './rv-ik-solver';
import type { IkSolveOutcome } from './rv-ik-authoring';
import type { ExternalSolveOptions, ExternalSolveResult } from './rv-ik-external-solve';

/** Why an external axis cannot be used (named, never silent). Every value is also a Problems detail. */
export type ExternalAxisUnusable =
  | 'robot-unresolved' | 'robot-outside-placement' | 'drive-not-linear' | 'robot-not-carried' | 'serial-chain-unsupported';

/** The frame of one external axis: F0 as a world matrix, and the rail direction in the chain frame. */
export interface ExternalAxisFrame {
  /** World matrix of F0 (the RobotIK node at rail value 0). */
  readonly f0World: Matrix4;
  /** Unit rail direction in the robot-local chain frame (the frame of F0). */
  readonly direction: Vec3;
  /** Chain units per rail millimetre (1e-3 for an unscaled metre chain). */
  readonly unitsPerMm: number;
  /** Chain-frame vector to physical rail millimetres (full linear part of F0, so a non-uniform scale is exact). */
  readonly chainToMm: Matrix3;
}

/** What the engine knows about the external axis of one robot. */
export interface ExternalAxisLink {
  readonly robot: RVRobotIK;
  /** The rail drive (linear, carries the robot). */
  readonly drive: RVDrive;
  /** Null when usable; otherwise the named reason. The engine does not enter the external branch then. */
  readonly unusable: ExternalAxisUnusable | null;
}

/** The solve of a pose in F0 (`solveExternalForRobot`). */
export type ExternalPoseSolver = (robot: RVRobotIK, posF0: Vec3, quatF0: Quat, opts: ExternalSolveOptions) => ExternalSolveResult | null;

/** The segment driver an `RVIKPath` owns for a robot with an external axis; its body loads with the feature. */
export interface ExternalPathDriver {
  /** True while a rail segment moves (the DES snapshot refuses such a state until Phase 7). */
  readonly active: boolean;
  /** Start the segment to `target` (PTP, or LIN when the target asks for it) on the robot's rail. */
  drive(target: RVIKTarget, ext: ExternalAxisLink): void;
  /** One fixed step of the running segment. */
  step(dt: number): void;
  /** Stop the segment and release what it holds (cancel, reset). Safe to call repeatedly. */
  stop(): void;
  /** Stop and drop what the driver reported (path dispose). */
  dispose(): void;
  /** Cancel the run by name and report why in the Problems window (the texts live with the lazy driver, not in the path). */
  cancelForConfigChange(reason: string): void;
}

/**
 * Everything the engine core needs from the external-axis machinery, installed by the on-demand feature
 * `external-axis` (`rv-external-axis.ts`, NF8): the link registry, the pose solve, the segment driver of an `RVIKPath`,
 * the authoring solve and the reach state of a waypoint. The engine never imports those modules. Without the hooks
 * (feature not loaded) no robot has a link, so the engine never asks for the rest.
 */
export interface ExternalAxisHooks {
  targetEdit?: ExternalAxisTargetEdit;
  diagnostic?(robot: RVRobotIK): string;
  /** The usable link of a robot, or null. */
  linkOf(robot: RVRobotIK): ExternalAxisLink | null;
  solve: ExternalPoseSolver;
  createPathDriver(path: RVIKPath): ExternalPathDriver;
  /** The authoring solve in F0 (`solveRobotToWorldPose` calls it for a robot with an external axis). */
  authoringSolve(robot: RVRobotIK, link: ExternalAxisLink, targetMatrixWorld: Matrix4, seed: readonly number[] | null,
    external: { mode: 'Fixed' | 'Auto'; valueMm?: number; previousMm?: number } | undefined,
    base: Omit<IkSolveOutcome, 'reachable' | 'refusal' | 'refusalCode'>, wantIndex?: number): IkSolveOutcome;
  /** Reach state of a waypoint on a robot with an external axis (the visualizer); null without one.
   *  plan-2585 B9: `display` = the drawn pose and `railMm` = the rail value there (a running coupled
   *  path); without them the teach pose at the point's own ExternalAxisPos. */
  reach(robot: RVRobotIK, target: RVIKTarget, display?: Matrix4, railMm?: number): 'reachable' | 'unreachable' | 'unknown' | null;
}

/** Shared gesture data; the optional rail result exists only while editing a linked robot. */
export type IKEditCandidate = IKTargetEditCandidate | import('./rv-robot-tools-types').PointEditCandidate;
export interface IKTargetEditCandidate {
  kind: 'ik-target';
  node: Object3D; robot: RVRobotIK; params: OpwParams | null; drives: RVDrive[]; target: RVIKTarget; ikPath: RVIKPath;
  externalSolved?: IkSolveOutcome;
}

/** Browser authoring adapter, loaded with the feature rather than the eager gizmo. */
export interface ExternalAxisTargetEdit {
  /** Refuse a declared, unavailable rail and show its named reason. */
  refuse(c: IKTargetEditCandidate): boolean;
  /** Prepare matching joint/rail fields at the new world pose; null refuses insertion. */
  insert(c: IKTargetEditCandidate, targetWorld: Matrix4, decision?: IkSolveOutcome): { AxisPos: number[]; ExternalAxisPos?: number } | null;
  /** A display-only solve passes claim=false so querying never reserves a licence slot.
   *  plan-2585 R3-3: `displayRailMm` = the rail value of a coupled run at the display pose `targetWorld`
   *  (solved Fixed there); omitted for the authored solve, which keeps the target's own mode and value. */
  solve(c: IKTargetEditCandidate, seed: readonly number[] | null, targetWorld?: Matrix4, claim?: boolean, displayRailMm?: number): IKSolution[] | null | undefined;
  preview(c: IKTargetEditCandidate): void;
  restore(c: IKTargetEditCandidate): (() => void) | null;
  drives(robot: RVRobotIK, drives: RVDrive[]): RVDrive[];
  persist(c: IKTargetEditCandidate, nodePath: string | null | undefined, prevPos: [number, number, number],
    prevQuat: [number, number, number, number], angles: readonly number[] | null, allow?: () => boolean, viewer?: RVViewer): false | Promise<boolean>;
}
