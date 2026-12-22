// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// tier-boundary 5/7: optional provider; only this types-and-slot seam is eager.
import type { RobotToolTcpProvider, ToolStateReader } from './rv-robot-tools-types';
import { isReleased } from '../rv-release-gate';

let provider: RobotToolTcpProvider | null = null;
export function setRobotToolTcpProvider(p: RobotToolTcpProvider | null): void { provider = p; }
export function robotToolTcpProvider() { return isReleased('robot.toolSocket') ? provider : null; }

const NO_TOOL_STATE = Object.freeze({ revision: 0, tool: null });

/** Independent observers must not consume each other's revision notification.
 *  Runs every fixed tick during a blend: the result may be a reused object, so
 *  read it immediately and never keep it. */
export const robotToolState: ToolStateReader = (robot, registry) =>
  robotToolTcpProvider()?.toolState?.(robot, registry) ?? NO_TOOL_STATE;
