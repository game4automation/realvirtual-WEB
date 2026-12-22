// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVRobotIK } from './rv-robot-ik';

export interface RobotJogSettings {
  stepMm: number;
  stepDeg: number;
  /** null is Unlimited; omitted arguments preserve the current session value. */
  speedPercent: number | null;
}
export type RobotJogOptions = Partial<RobotJogSettings>;

export function mergeRobotJogSettings(base: RobotJogSettings, options: RobotJogOptions): RobotJogSettings {
  return { stepMm: options.stepMm === undefined ? base.stepMm : options.stepMm,
    stepDeg: options.stepDeg === undefined ? base.stepDeg : options.stepDeg,
    speedPercent: options.speedPercent === undefined ? base.speedPercent : options.speedPercent };
}

export function robotJogOptionsRefusal(options: RobotJogOptions): string | undefined {
  if (options.stepMm !== undefined && ![0, 1, 10, 100].includes(options.stepMm)) return 'stepMm must be 0, 1, 10 or 100 mm';
  if (options.stepDeg !== undefined && ![0, 1, 5, 15].includes(options.stepDeg)) return 'stepDeg must be 0, 1, 5 or 15 deg';
  const speed = options.speedPercent;
  if (speed !== undefined && speed !== null && (!Number.isFinite(speed) || speed < 1 || speed > 100)) return 'speedPercent must be 1-100 or null (Unlimited)';
}

export function robotJogDefaults(robot: RVRobotIK): RobotJogSettings {
  return { stepMm: robot.JogStepLinear ?? 0, stepDeg: robot.JogStepAngular ?? 0,
    speedPercent: robot.JogSpeed == null || robot.JogSpeed === 0 ? null : robot.JogSpeed };
}
