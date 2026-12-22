// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Save-only provenance stamp for a component bag from a file without idVersion.
 * Only a present, non-null ToolOffset is stamped: without an offset there is no
 * convention to assert.
 * Unity already stores TCP-local metres; no vector or existing marker is changed.
 * Do not recurse into overrides: those belong to another file.
 */
export function stampUnityToolOffsetConvention(extras: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(extras)) {
    if (!/^RobotIK(?:_\d+)?$/.test(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const robot = value as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(robot, 'ToolOffset') || robot.ToolOffset === null || robot.ToolOffset === undefined) continue;
    if (robot.ToolOffsetConvention === undefined) robot.ToolOffsetConvention = 'tcp-local';
  }
}
