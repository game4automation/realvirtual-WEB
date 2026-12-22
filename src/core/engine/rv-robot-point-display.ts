// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 R3-3 for IK points: the display pose of a path point whose path runs coupled to a moving
 * WorkObject. The marker draws the point at `displayFrame · P` (B9); the gizmo, the ghost solve and the
 * commit of the point editor use the same pose, and the commit maps a dropped display pose back to the
 * author's frame with `displayFrame^-1`. Read-only: nothing here writes a model node (node-identity 12),
 * the authored node changes only through the point editor's op.
 *
 * Loaded with the robot tools feature; the eager point editor reaches it through `RobotTools`.
 */
import { Matrix4 } from 'three';
import type { IKEditCandidate } from './rv-external-axis-types';
import { robotTools } from './rv-robot-tools-port';
import { refreshWorldMatricesDeep } from './rv-node-transform';

const frame = new Matrix4();

/** The frame a coupled point is drawn in right now, or false when its path does not run coupled. */
export function pointDisplayFrame(c: IKEditCandidate, out: Matrix4): boolean {
  return c.kind === 'adapter' ? false : robotTools.current?.coupled?.displayFrame(c.ikPath, out) ?? false;
}

/**
 * The pose the point is drawn at: `displayFrame · node` while its path runs coupled, else the node's
 * own world pose. True when the display frame applied (the pose differs from the authored one).
 */
export function pointDisplayWorld(c: IKEditCandidate, out: Matrix4): boolean {
  // Uncoupled: the node's matrixWorld as it stands (callers that solve refresh it themselves).
  if (!pointDisplayFrame(c, frame)) { out.copy(c.node.matrixWorld); return false; }
  refreshWorldMatricesDeep(c.node);
  out.multiplyMatrices(frame, c.node.matrixWorld);
  return true;
}

/**
 * Map a display pose back to the author's frame: `out = F^-1 · shown`, with `F` = `start` (the
 * display frame the pose was shown in, F_start of a gesture; never mutated) or else the current
 * display frame. False (and `out` untouched) when the path no longer runs coupled: the caller
 * refuses the edit rather than guessing.
 */
export function pointAuthorWorld(c: IKEditCandidate, shown: Matrix4, out: Matrix4, start?: Matrix4): boolean {
  if (!pointDisplayFrame(c, frame)) return false;
  if (start) frame.copy(start);
  out.multiplyMatrices(frame.invert(), shown);
  return true;
}

/** The rail value the coupled run uses at the display pose `shown`; undefined without a coupled rail. */
export function pointDisplayRail(c: IKEditCandidate, shown: Matrix4): number | undefined {
  if (c.kind === 'adapter') return undefined;
  const index = c.ikPath.targets.indexOf(c.target);
  if (index < 0) return undefined;
  const mm = robotTools.current?.coupled?.displayRail(c.ikPath, index, shown);
  return mm !== undefined && Number.isFinite(mm) ? mm : undefined;
}
