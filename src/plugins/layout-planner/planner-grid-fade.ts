// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * planner-grid-fade — the planner's snap grid, faded towards the horizon with
 * the SAME radial profile as the viewer's checker floor.
 *
 * The plain three.js `GridHelper` drew every line at full strength out to its
 * 50 m edge, so in the planner the floor read as a hard, uniform tile surface
 * up to the image edge while the checker floor underneath faded out. This
 * builder keeps a `GridHelper` (so its type, `_layoutObject` marker, thumbnail
 * and export filters stay unchanged) but swaps in a geometry whose lines are
 * split into short segments carrying per-vertex alpha from
 * {@link groundFadeAlpha}, measured from the floor disc's centre and radius.
 * Per-vertex alpha works on both backends (WebGL `vertexAlphas`, WebGPU
 * NodeMaterial multiplies the vec4 vertex colour), so there is no shader patch.
 *
 * The floor disc only grows (`_fitGroundToContent`), so the owner calls
 * {@link FadedPlannerGrid.refit} from the viewer's before-frame hook — before
 * any render list is built, so a replaced geometry is never in flight. The
 * grid is never a raycast target and lives under `_layoutRoot`, outside every
 * bake (bake-picking R15/R16).
 */

import {
  BufferGeometry,
  Color,
  Float32BufferAttribute,
  GridHelper,
  LineBasicMaterial,
  type Object3D,
} from 'three';
import { FLOOR_OPAQUE_RATIO, groundFadeAlpha } from '../../core/engine/rv-ground-plane';

/** Where the floor disc is, in world metres (X/Z). */
export interface GridFadeFrame {
  centerX: number;
  centerZ: number;
  /** Disc radius = where the floor (and the grid) reach alpha 0. */
  radius: number;
}

/** Disc radius used when the viewer has no checker ground. */
export const GRID_FALLBACK_RADIUS_M = 25;
/** Fade samples per disc radius along each line — the linear alpha between two
 *  vertices then follows the radial profile to within a few percent. */
const SEGMENTS_PER_RADIUS = 24;
/** Upper bound of line segments (memory guard). Fine steps on a large floor
 *  draw every k-th line instead (still on multiples of the step). */
export const GRID_MAX_SEGMENTS = 200_000;
const CENTER_COLOR = new Color(0x999999);
const GRID_COLOR = new Color(0x808080);

/** The floor disc of the viewer's checker ground (200 × 200 plane, scaled). */
export function groundFadeFrame(ground: Object3D | null | undefined): GridFadeFrame {
  if (!ground) return { centerX: 0, centerZ: 0, radius: GRID_FALLBACK_RADIUS_M };
  return { centerX: ground.position.x, centerZ: ground.position.z, radius: Math.abs(ground.scale.x) * 100 };
}

/** Alpha of a grid vertex at world (x, z) — the floor's own fade profile. */
export function gridFadeAlphaAt(x: number, z: number, frame: GridFadeFrame): number {
  if (!(frame.radius > 0)) return 0;
  return groundFadeAlpha(Math.hypot(x - frame.centerX, z - frame.centerZ) / frame.radius, FLOOR_OPAQUE_RATIO);
}

/**
 * Build the faded line geometry in the grid's LOCAL frame. The grid object is
 * positioned at (`originX`, `originZ`), a multiple of `stepM`, so the lines
 * stay on world multiples of the step (alignment with the checker tiles).
 * The lines cover the whole fade disc; within {@link GRID_MAX_SEGMENTS} the
 * line spacing is widened to an integer multiple of the step if needed.
 */
export function buildFadedGridGeometry(stepM: number, originX: number, originZ: number, frame: GridFadeFrame): BufferGeometry {
  const geo = new BufferGeometry();
  const pos: number[] = [];
  const col: number[] = [];
  if (stepM > 0 && frame.radius > 0) {
    const reach = frame.radius + Math.hypot(frame.centerX - originX, frame.centerZ - originZ);
    // Fade samples per line: ~SEGMENTS_PER_RADIUS per radius over the full length.
    const segs = Math.max(2, Math.ceil((2 * reach) / (frame.radius / SEGMENTS_PER_RADIUS)));
    // Lines per direction within the budget: 2 × (2n + 1) × segs ≤ max.
    const maxN = Math.max(1, Math.floor((GRID_MAX_SEGMENTS / (2 * segs) - 1) / 2));
    const stride = Math.max(1, Math.ceil(reach / stepM / maxN));
    const spacing = stride * stepM;
    const n = Math.max(1, Math.ceil(reach / spacing));
    // Sample along each line only over the disc (±reach), not over the rounded
    // line extent: with a coarse step that extent can be far larger than the
    // disc and would stretch the fade past the floor edge.
    const half = reach;
    const segLen = (2 * half) / segs;
    const push = (lx: number, lz: number, c: Color, a: number) => {
      pos.push(lx, 0, lz);
      col.push(c.r, c.g, c.b, a);
    };
    for (let i = -n; i <= n; i++) {
      const c = i === 0 ? CENTER_COLOR : GRID_COLOR;
      const fixed = i * spacing;
      for (let s = 0; s < segs; s++) {
        const t0 = -half + s * segLen;
        const t1 = t0 + segLen;
        // Line parallel to Z at local x = fixed.
        let a0 = gridFadeAlphaAt(originX + fixed, originZ + t0, frame);
        let a1 = gridFadeAlphaAt(originX + fixed, originZ + t1, frame);
        if (a0 > 0 || a1 > 0) { push(fixed, t0, c, a0); push(fixed, t1, c, a1); }
        // Line parallel to X at local z = fixed.
        a0 = gridFadeAlphaAt(originX + t0, originZ + fixed, frame);
        a1 = gridFadeAlphaAt(originX + t1, originZ + fixed, frame);
        if (a0 > 0 || a1 > 0) { push(t0, fixed, c, a0); push(t1, fixed, c, a1); }
      }
    }
  }
  geo.setAttribute('position', new Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new Float32BufferAttribute(col, 4));
  return geo;
}

/** The planner snap grid and its re-fit to the floor disc. */
export interface FadedPlannerGrid {
  grid: GridHelper;
  /**
   * Re-read the floor; when its disc moved or grew, rebuild the geometry and
   * free the old one. Call it OUTSIDE a render (the viewer's before-frame
   * hook). Returns true when the grid changed, so the caller asks for a redraw.
   */
  refit(): boolean;
}

/** Create the planner snap grid: a `GridHelper` whose lines fade out with the floor. */
export function createFadedPlannerGrid(stepM: number, getGround: () => Object3D | null | undefined): FadedPlannerGrid {
  const grid = new GridHelper(1, 1);
  grid.geometry.dispose();
  (grid.material as LineBasicMaterial).dispose();
  grid.material = new LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  grid.position.y = 0.001;
  // Never a pick target: a generic recursive raycast must not walk the
  // subdivided segments (bake-picking R15/R16).
  grid.raycast = () => {};

  let key = '';
  const refit = (): boolean => {
    const frame = groundFadeFrame(getGround());
    const next = `${frame.centerX}|${frame.centerZ}|${frame.radius}`;
    if (next === key) return false;
    key = next;
    // Snap the grid origin to a step multiple so lines land on world multiples.
    grid.position.x = Math.round(frame.centerX / stepM) * stepM;
    grid.position.z = Math.round(frame.centerZ / stepM) * stepM;
    grid.updateMatrixWorld();
    const old = grid.geometry;
    grid.geometry = buildFadedGridGeometry(stepM, grid.position.x, grid.position.z, frame);
    old.dispose();
    return true;
  };
  refit();
  return { grid, refit };
}
