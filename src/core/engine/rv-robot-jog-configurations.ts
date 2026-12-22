// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVRobotIK } from './rv-robot-ik';
import { currentDriveAngles, solveRobotToWorldPose } from './rv-ik-authoring';
import { currentRobotToolWorld } from './rv-robot-tool-pose';
import { externalAxisOf } from './rv-external-axis-link';
import { configurationSolutionSet } from './rv-ik-solution-utils';

/** A cold solve enumerates numerical branches without claiming a solver slot or writing a drive. */
export function robotJogConfigurations(robot: RVRobotIK) {
  const tcp = currentRobotToolWorld(robot), railMm = externalAxisOf(robot)?.drive.currentPosition;
  const outcome = tcp ? solveRobotToWorldPose(robot, tcp, null, undefined,
    { claim: false, external: { mode: 'Fixed', valueMm: railMm } }) : null;
  const set = configurationSolutionSet(outcome?.solutions ?? [], robot.getAxisDrives(), currentDriveAngles(robot));
  return { solutions: set.kept, solutionIndex: set.selectedIndex, solutionCount: set.kept.length,
    // Opaque snapshot token: preserve order, every commanded joint representation and the fixed rail.
    expected: JSON.stringify([set.kept, railMm ?? null]),
    label: `${set.selectedIndex + 1}/${set.kept.length}`, railMm,
    reason: set.kept.length ? undefined : outcome?.refusal ?? 'The robot has no resolved TCP or solutions' };
}
