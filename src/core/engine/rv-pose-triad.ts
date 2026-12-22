// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-pose-triad.ts — coordinate triads at poses, constant on screen (plan-2562 Phase 3).
 *
 * One fat-line batch (`LineSegments2`) draws every pose of one owner: per pose the
 * three axes X red / Y green / Z blue along the pose frame (6 vertices), and
 * optionally a screen-facing ring around the centre (solid, or dashed = every
 * other segment). Shared by the robot path visualizer (IKPath points) and the
 * private MotionTarget overlay so both look identical (Thomas 2026-11-29); it lives
 * in the engine so neither plugin imports the other (plugins 2).
 *
 * Overlay rules: `HIGHLIGHT_OVERLAY_LAYER`, `depthTest: false`, raycast disabled and
 * no pick structure of any kind (bake-picking 15 + R15 amendment, 18; plugins 8).
 * The owner adds `line` to its scene and disposes the batch on rebuild, model clear
 * and deactivation (plugins 4).
 *
 * Size: `px` screen pixels whatever the camera distance, zoom, projection or canvas
 * size, measured at the view-space depth of each pose (`worldPerPixelAtDepth`).
 * `update()` rewrites the vertices only when a pose was set, or the camera matrix,
 * projection or canvas size changed since the last call; it never allocates.
 */

import { Vector3 } from 'three';
import type { Matrix4, Object3D, OrthographicCamera, PerspectiveCamera, Sprite } from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { HIGHLIGHT_OVERLAY_LAYER } from './rv-group-registry';
import { worldPerPixelAtDepth } from './rv-screen-space-scale';

/** Axis length on screen (Thomas 2026-11-29: 30-40 px, constant). */
export const POSE_TRIAD_PX = 32;
/** Ring radius on screen: around the centre dot, inside the triad. */
export const POSE_RING_PX = 14;
/** Segments of a full ring; a dashed ring draws every other one. */
export const POSE_RING_SEGMENTS = 32;
/** Ring styles of {@link PoseTriad.set}. */
export const RING_NONE = 0, RING_SOLID = 1, RING_DASHED = 2;
/** Glyph height of a label beside a triad, and the canvas font size of the gizmo text sprite. */
export const POSE_LABEL_PX = 13;
const LABEL_FONT_PX = 28;
/** Clearance between the triad's reach and a label, in screen pixels. */
const LABEL_GAP_PX = 6;
const AXIS_RGB = [1, 0.23, 0.23, 0.18, 0.8, 0.25, 0.24, 0.49, 1];

type TriadCamera = PerspectiveCamera | OrthographicCamera;

export interface PoseTriadOptions {
  /** Draw the three axes (default true). False = ring only. */
  axes?: boolean;
  /** Reserve ring segments per pose (default false). */
  rings?: boolean;
  /** Ring colour, 0xRRGGBB (default the active amber 0xffcc00). */
  ringColor?: number;
  /** Material opacity of the whole batch (default 1). */
  opacity?: number;
}

const noRaycast = (): void => {};
const _o = new Vector3(), _a = new Vector3(), _b = new Vector3();

export class PoseTriad {
  readonly line: LineSegments2;
  readonly material: LineMaterial;
  /** Poses drawn, `0..capacity`. Lower it to drop poses from the end. */
  count = 0;
  /** World units per pixel at each pose, from the last rewrite (for dots and labels). */
  readonly wpp: Float32Array;
  private readonly frames: Float64Array;
  private readonly rings: Uint8Array;
  private readonly tints: Int32Array;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly cam = new Float64Array(34);
  private readonly right = new Vector3();
  private readonly up = new Vector3();
  private readonly axes: boolean;
  private readonly ringRgb: number;
  private dirty = true;

  constructor(readonly capacity: number, opts: PoseTriadOptions = {}) {
    this.axes = opts.axes !== false;
    this.ringRgb = opts.ringColor ?? 0xffcc00;
    const segments = capacity * ((this.axes ? 3 : 0) + (opts.rings ? POSE_RING_SEGMENTS : 0));
    this.frames = new Float64Array(capacity * 16);
    this.rings = new Uint8Array(capacity);
    this.tints = new Int32Array(capacity);
    this.wpp = new Float32Array(capacity);
    this.pos = new Float32Array(segments * 6);
    this.col = new Float32Array(segments * 6);
    const geometry = new LineSegmentsGeometry();
    // The interleaved buffers wrap these arrays; later writes go in place (no per-frame allocation).
    geometry.setPositions(this.pos);
    geometry.setColors(this.col);
    geometry.instanceCount = 0;
    this.material = new LineMaterial({ linewidth: 2, vertexColors: true, transparent: true,
      opacity: opts.opacity ?? 1, depthTest: false, depthWrite: false, toneMapped: false });
    this.line = new LineSegments2(geometry, this.material);
    this.line.frustumCulled = false;
    this.line.raycast = noRaycast;
    this.line.layers.set(HIGHLIGHT_OVERLAY_LAYER);
  }

  /** Forces the next `update()` to rewrite, e.g. after `count` changed. */
  invalidate(): void { this.dirty = true; }

  /** Pose `i` from a world matrix (scale is ignored); `tint` >= 0 colours every segment of it. */
  set(i: number, matrix: Matrix4, ring = RING_NONE, tint = -1): void {
    this.frames.set(matrix.elements, i * 16);
    this.rings[i] = ring; this.tints[i] = tint;
    this.dirty = true;
  }

  /**
   * Rewrites the vertices when a pose was set or the camera or canvas changed.
   * `width`/`height` are the canvas size in CSS pixels (LineMaterial resolution).
   * Returns true when it rewrote, so the owner re-places its dots and labels.
   */
  update(camera: TriadCamera, width: number, height: number): boolean {
    const c = this.cam, m = camera.matrixWorld.elements, p = camera.projectionMatrix.elements;
    let changed = this.dirty;
    for (let k = 0; k < 16; k++) {
      if (c[k] !== m[k]) { c[k] = m[k]; changed = true; }
      if (c[16 + k] !== p[k]) { c[16 + k] = p[k]; changed = true; }
    }
    if (c[32] !== width || c[33] !== height) {
      c[32] = width; c[33] = height; changed = true;
      this.material.resolution.set(width || 1, height || 1);
    }
    if (!changed) return false;
    this.dirty = false;
    this.right.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    this.up.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
    let s = 0;
    for (let i = 0; i < this.count; i++) {
      const f = this.frames, b = i * 16, tint = this.tints[i];
      _o.set(f[b + 12], f[b + 13], f[b + 14]);
      const w = this.wpp[i] = worldPerPixelAtDepth(camera, height, _o);
      if (this.axes) for (let axis = 0; axis < 3; axis++) {
        _a.set(f[b + axis * 4], f[b + axis * 4 + 1], f[b + axis * 4 + 2]).normalize().multiplyScalar(POSE_TRIAD_PX * w).add(_o);
        s = this.segment(s, _o, _a, tint, axis);
      }
      const ring = this.rings[i];
      if (ring === RING_NONE) continue;
      for (let k = 0; k < POSE_RING_SEGMENTS; k++) {
        if (ring === RING_DASHED && k % 2) continue;
        s = this.segment(s, this.onRing(_a, k, w), this.onRing(_b, k + 1, w), tint < 0 ? this.ringRgb : tint, -1);
      }
    }
    const geometry = this.line.geometry;
    geometry.instanceCount = s;
    (geometry.attributes.instanceStart as unknown as { data: { needsUpdate: boolean } }).data.needsUpdate = true;
    (geometry.attributes.instanceColorStart as unknown as { data: { needsUpdate: boolean } }).data.needsUpdate = true;
    return true;
  }

  /** Centres a unit-diameter handle (the gizmo sphere) on pose `i` at `px` screen pixels. */
  placeDot(i: number, handle: Object3D, px: number): void {
    const b = i * 16;
    handle.position.set(this.frames[b + 12], this.frames[b + 13], this.frames[b + 14]);
    handle.scale.setScalar(px * this.wpp[i]);
  }

  /**
   * Puts a gizmo text sprite beside pose `i` (Thomas 2026-11-29, point 5): glyphs
   * `glyphPx` high on screen, the box up and right of the centre with its nearest
   * corner outside the triad's reach, so it never covers an axis, the ring or the
   * start of a path line. The sprite's parent must carry no transform (scene root
   * or an untransformed overlay group).
   */
  placeLabel(i: number, sprite: Sprite, glyphPx = POSE_LABEL_PX): void {
    const image = sprite.material.map?.image as { width: number; height: number } | undefined;
    if (!image) return;
    const b = i * 16, w = this.wpp[i], px = glyphPx / LABEL_FONT_PX;
    const corner = (POSE_TRIAD_PX + LABEL_GAP_PX) * Math.SQRT1_2;
    sprite.scale.set(image.width * px * w, image.height * px * w, 1);
    sprite.position.set(this.frames[b + 12], this.frames[b + 13], this.frames[b + 14])
      .addScaledVector(this.right, (corner + image.width * px / 2) * w)
      .addScaledVector(this.up, (corner + image.height * px / 2) * w);
  }

  dispose(): void {
    this.line.removeFromParent();
    this.line.geometry.dispose();
    this.material.dispose();
  }

  /** Point `k` of the ring around the current centre `_o`, in the camera plane. */
  private onRing(out: Vector3, k: number, w: number): Vector3 {
    const angle = (k * 2 * Math.PI) / POSE_RING_SEGMENTS, r = POSE_RING_PX * w;
    return out.copy(_o).addScaledVector(this.right, Math.cos(angle) * r).addScaledVector(this.up, Math.sin(angle) * r);
  }

  private segment(s: number, a: Vector3, b: Vector3, tint: number, axis: number): number {
    const o = s * 6, pos = this.pos, col = this.col;
    pos[o] = a.x; pos[o + 1] = a.y; pos[o + 2] = a.z; pos[o + 3] = b.x; pos[o + 4] = b.y; pos[o + 5] = b.z;
    for (let k = 0; k < 3; k++) {
      col[o + k] = col[o + 3 + k] = tint >= 0 ? ((tint >> (16 - 8 * k)) & 255) / 255 : AXIS_RGB[axis * 3 + k];
    }
    return s + 1;
  }
}
