// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-robot-external.ts - the rail (external axis) part of the waypoint tools (plan-2397 Phase 2).
 *
 * The waypoint tools of `rv-mcp-robot-tools.ts` solve through `solveRobotToWorldPose`; on a robot with an
 * `ExternalAxis` the answer also carries the rail value, which is stored next to `AxisPos` in the SAME edit batch
 * (one undo step) and mirrored to the live target. Every helper is inert for a robot without an external axis.
 */

// Compatibility entry: point authoring is owned by core (contract-plugins rule 2).
export * from '../../core/hmi/robot-point-external';
