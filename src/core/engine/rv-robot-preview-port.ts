// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVRobotIK } from './rv-robot-ik';
import type { RobotJogFrame } from './rv-robot-jog';
import type { AxisOwner } from './rv-axis-ownership';
import type { RobotJogOptions } from './rv-robot-jog-settings';

/** Optional detached editor motion. The provider owns restoration and writes no ops. */
export interface RobotPreviewPort {
  available(robot: RVRobotIK): boolean;
  /** Exempts only this preview's claim from the shared motion authority check. */
  ownerOf?(robot: RVRobotIK): AxisOwner | undefined;
  jog(robot: RVRobotIK, on: boolean, frame?: RobotJogFrame, options?: RobotJogOptions): string | undefined;
  goTo(robot: RVRobotIK, destinations: readonly number[] | 'home'): string | undefined;
  stop(robot?: RVRobotIK): void;
  reset(): void;
}

/** Installed with the editor tools; runtime imports stay in their on-demand chunks. */
export const robotPreview: { current?: RobotPreviewPort } = {};

