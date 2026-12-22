// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Cold, shared branch selection. Values are authored schema enums, never solver slot numbers. */
import { classifyArmConfiguration } from './rv-ik-arm-flags';
import { ikSolverRegistry, solvePieperForRobot, type IKSolution, type JointChainParams, type CobotSolveOpts } from './rv-ik-solver';
import type { AxisAngleDrive } from './rv-axis-angle-utils';
import type { RVRobotIK } from './rv-robot-ik';

export type ArmConfiguration = 'Auto' | 'FrontUpFlip' | 'FrontUpNoFlip' | 'FrontDownFlip' | 'FrontDownNoFlip'
  | 'BackUpFlip' | 'BackUpNoFlip' | 'BackDownFlip' | 'BackDownNoFlip';
export type ConfigurationRefusal = 'configuration-geometry-unsupported' | 'configuration-singular' | 'configuration-no-solution';
export interface ConfiguredSolution { angles: number[] | null; refusal: ConfigurationRefusal | null }

export function isArmConfiguration(value: unknown): value is ArmConfiguration {
  return value === 'Auto' || typeof value === 'string' && /^(Front|Back)(Up|Down)(Flip|NoFlip)$/.test(value);
}
export function armConfigurationOf(value: unknown): ArmConfiguration {
  return value === undefined || value === null ? 'Auto' : isArmConfiguration(value) ? value : 'Auto';
}

/** Classification uses final, drive-normalised angles. Unsupported geometry and dead bands stay distinct. */
export function configurationOfAngles(chain: JointChainParams | null, angles: readonly number[]):
  { configuration: ArmConfiguration | null; refusal: ConfigurationRefusal | null } {
  if (!chain) return { configuration: null, refusal: 'configuration-geometry-unsupported' };
  const f = classifyArmConfiguration(chain, angles), m = f.metrics;
  if (m.refusal || !m.armNormal || m.wristReference === 'undetermined'
    || m.upperArmLengthMm !== null && m.upperArmLengthMm <= 0.01
    || m.forearmLengthMm !== null && m.forearmLengthMm <= 0.01)
    return { configuration: null, refusal: 'configuration-geometry-unsupported' };
  if (f.shoulder === 'undetermined' || f.elbow === 'undetermined' || f.wrist === 'undetermined')
    return { configuration: null, refusal: 'configuration-singular' };
  return { configuration: `${f.shoulder === 'front' ? 'Front' : 'Back'}${f.elbow === 'up' ? 'Up' : 'Down'}${f.wrist === 'flip' ? 'Flip' : 'NoFlip'}`, refusal: null };
}

/** Filter BEFORE closest selection. A stored choice never falls back to Auto. */
export function selectConfiguredSolution(solutions: readonly IKSolution[], reference: readonly number[],
  drives: readonly AxisAngleDrive[], chain: JointChainParams | null, configuration: ArmConfiguration = 'Auto'): ConfiguredSolution {
  if (configuration === 'Auto') return { angles: ikSolverRegistry.selectClosest([...solutions], [...reference], [...drives]), refusal: null };
  if (!chain) return { angles: null, refusal: 'configuration-geometry-unsupported' };
  const matches: IKSolution[] = [];
  let classifiedCount = 0;
  let singular = false, supported = false;
  for (const solution of solutions) {
    if (!solution.reachable) continue;
    // Normalise each candidate into the actual drive windows before classifying it.
    const angles = ikSolverRegistry.selectClosest([solution], [...reference], [...drives]);
    if (!angles) continue;
    classifiedCount++;
    const classified = configurationOfAngles(chain, angles);
    singular ||= classified.refusal === 'configuration-singular';
    supported ||= classified.refusal !== 'configuration-geometry-unsupported';
    if (classified.configuration === configuration) matches.push({ angles, reachable: true });
  }
  const angles = matches.length ? ikSolverRegistry.selectClosest(matches, [...reference], [...drives]) : null;
  return { angles, refusal: angles ? null : singular ? 'configuration-singular'
    : classifiedCount > 0 && !supported ? 'configuration-geometry-unsupported' : 'configuration-no-solution' };
}

export function solveConfiguredForRobot(robot: RVRobotIK, pos: [number, number, number], quat: [number, number, number, number],
  reference: readonly number[], configuration: ArmConfiguration, opts?: CobotSolveOpts): ConfiguredSolution {
  if (robot.getAxisDrives().length !== 6) return { angles: null, refusal: 'configuration-geometry-unsupported' };
  const chain = robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
  const solutions = robot.WristType === 'NonSpherical'
    ? chain && ikSolverRegistry.solveCobot(chain, pos, quat, { ...opts, warmStart: Float64Array.from(reference), opw: robot.getOpwParams() ?? undefined })
    : solvePieperForRobot(robot, pos, quat);
  return selectConfiguredSolution(solutions || [], reference, robot.getAxisDrives(), chain, configuration);
}
