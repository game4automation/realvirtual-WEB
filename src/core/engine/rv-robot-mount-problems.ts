// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RobotOrMountResolution } from './rv-robot-mount-resolve';
import type { ProblemInput } from '../hmi/problems-store';

/** The host supplies diagnostics; engine resolution never loads HMI code. */
export interface RobotMountProblemsPort {
  report(problem: ProblemInput): void;
  clear(id: string): void;
}
let problems: RobotMountProblemsPort | null = null;
export function setRobotMountProblemsPort(port: RobotMountProblemsPort | null): void { problems = port; }

export const ROBOT_MOUNT_PROBLEM_CODES = Object.freeze({
  missing: 'mount-robot-missing', ambiguous: 'mount-robot-ambiguous', disabled: 'mount-robot-disabled',
});

export function clearRobotMountProblem(nodePath: string, componentType: string): void {
  problems?.clear(`robot-mount:${componentType}:${nodePath}`);
}

/** Loading is silent. A switched-off dependency is informative, never missing. */
export function reportRobotMountResolution(result: RobotOrMountResolution, nodePath: string, componentType: string): void {
  clearRobotMountProblem(nodePath, componentType);
  if (result.state === 'robot' || result.state === 'pending') return;
  problems?.report({ id: `robot-mount:${componentType}:${nodePath}`, code: ROBOT_MOUNT_PROBLEM_CODES[result.state],
    severity: result.state === 'disabled' ? 'info' : 'warning', nodePath, componentType,
    title: result.state === 'ambiguous' ? 'Mount contains multiple robots'
      : result.state === 'disabled' ? 'Robot mount is disabled' : 'Mount contains no robot',
    detail: result.state === 'ambiguous' ? `Expected one RobotIK in the mount content; found ${result.count}.`
      : result.state === 'disabled' ? 'The stored reference will bind when the placement is enabled.'
        : 'Expected one RobotIK in the mount content.' });
}
