// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Matrix4 } from 'three';
import type { RVRobotIK } from './rv-robot-ik';
import type { PathReach } from './rv-robot-tools-types';
import { ikSolverRegistry, isSerialChain, solveChainForRobot, solveFrameFor, solvePieperForRobot,
  targetPoseInBase, type CobotSolveOpts } from './rv-ik-solver';

/** The IK visualizer's cold world-pose reach check, shared with authored
 * MotionTargets. No PLC, robot writes, warm start or additional solver path.
 * Owners call only when the pose, robot definition or solver registration changes.
 */
export class RobotPointReach {
  private readonly position: [number, number, number] = [0, 0, 0];
  private readonly quaternion: [number, number, number, number] = [0, 0, 0, 1];
  private readonly cobotOptions: CobotSolveOpts = {};

  check(robot: RVRobotIK, target: Matrix4): PathReach {
    const params = robot.getOpwParams(), chain = robot.getJointChain(), serial = isSerialChain(chain);
    const unchecked = (serial ? !ikSolverRegistry.canSolveChain
      : (!params && !(robot.WristType === 'NonSpherical' && robot.hasToolTcp()) && !robot.getOpwAdapter?.()))
      || !ikSolverRegistry.available || !ikSolverRegistry.wouldGrantLiveSolve(robot.node.uuid);
    if (unchecked) return 'unknown';
    targetPoseInBase(robot.node.matrixWorld, target, this.position, this.quaternion, solveFrameFor(robot.WristType, chain));
    let solutions;
    if (serial) solutions = solveChainForRobot(robot, this.position, this.quaternion);
    else if (robot.WristType === 'NonSpherical') {
      if (!ikSolverRegistry.canSolveCobot || !chain) return 'unknown';
      this.cobotOptions.opw = params ?? undefined;
      this.cobotOptions.warmStart = undefined;
      solutions = ikSolverRegistry.solveCobot(chain, this.position, this.quaternion, this.cobotOptions);
    } else solutions = solvePieperForRobot(robot, this.position, this.quaternion);
    if (!solutions) return 'unknown';
    const drives = robot.getAxisDrives();
    return (serial ? ikSolverRegistry.selectClosest(solutions, drives.map(d => d.currentPosition), drives)
      : solutions.some(solution => solution.reachable)) ? 'reachable' : 'unreachable';
  }
}
