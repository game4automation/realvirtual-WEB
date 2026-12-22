// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVRobotIK } from './rv-robot-ik';
import { isSerialChain, type JointChainParams } from './rv-ik-solver';

/** FK paired with linSolveStep: legacy spherical targets use the Pieper TCP
 * convention, while numerical and serial chains retain their measured TCP.
 * Loaded with the blend controller or motion kernel, outside the eager solver.
 */
export function motionJointChainFor(robot: RVRobotIK): JointChainParams | null {
  const chain = robot.getJointChain();
  return robot.WristType === 'Spherical' && !isSerialChain(chain) ? robot.getPieperJointChain() : chain;
}
