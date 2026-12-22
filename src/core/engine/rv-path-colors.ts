// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-path-colors.ts — the ONE colour table of every path drawing (plan-2585):
 * IKPath (eager visualizer), MechanismPath and the MotionTarget overlay.
 *
 * Render-free and minimal on purpose (no three import, no logic, no types - those live
 * in the type-only `rv-robot-tools-types.ts`): the eager visualizers import only this
 * table, the drawing block `rv-path-visual.ts` comes on demand through the RobotTools
 * slot `robotTools.pathVisual`.
 */

/** Segment colour by the interpolation INTO a point, [r, g, b] 0..1: magenta 0xba68c8, orange 0xffa726, light blue 0x29b6f6. */
export const PATH_INTERP_RGB: Readonly<Record<string, readonly number[]>> = {
  PointToPoint: [0.729, 0.408, 0.784],
  PointToPointUnsynced: [1.0, 0.654, 0.149],
  Linear: [0.161, 0.714, 0.965],
};

/** Point dot colour by reach: lavender (IKTarget badge), red, grey (nothing was checked). */
export const PATH_REACH_COLOR = { reachable: 0xce93d8, unreachable: 0xff4d4d, unknown: 0x9e9e9e };

/** Instrument Blue (DESIGN.md): the interactive sphere at the centre of a path triad. */
export const PATH_POINT_BUBBLE = 0x4fc3f7;
export const PATH_POINT_BUBBLE_HOVER = 0xb3e5fc;
export const PATH_POINT_BUBBLE_TEXT = 0xffffff;
/** Dark glyph contour: 8.99:1 against Instrument Blue, 18.00:1 against white. */
export const PATH_POINT_BUBBLE_TEXT_OUTLINE = 0x081824;
/** Canvas stroke width: half of 7 px at 28 px font / 10 px screen glyph = 1.25 px outside the fill. */
export const PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH = 7;
/** Screen glyph height (formerly 13 px); long numbers scale down to fit the bubble. */
export const PATH_POINT_BUBBLE_LABEL_PX = 10;
/** Visible diameter, independent of the marker handle's hit area. */
export const PATH_POINT_BUBBLE_PX = 19;
/** Minimum hit diameter (bake-picking 13/15/18); retain the existing, larger handle radius. */
export const PATH_POINT_PICK_MIN_PX = 24;
export const PATH_POINT_PICK_RADIUS_PX = 44;

/**
 * Ring of the next / selected / pending point (Thomas 2026-12-01: "so wie bei Motion"),
 * tint and label colour of an `error` point (Motion `error` / `aborted`), opacity of `done`.
 */
export const PATH_RING_COLOR = 0xffcc00, PATH_ERROR_COLOR = 0xff0000, PATH_ERROR_LABEL_COLOR = 0xff3333, PATH_DONE_OPACITY = 0.35;

/** Shared unreachable tint for point gizmos and ghosts. */
export const POINT_UNREACHABLE_TINT = 0xff1744;
/** Hollow motion-target centre (distinct from the numbered IK bubble). */
export const MOTION_TARGET_CENTRE = 0xce93d8;
