// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-path-visual.ts — the ONE drawing block of a path (plan-2585): polyline, points,
 * numbers and the next target, for IKPath, MechanismPath and the MotionTarget overlay.
 *
 * The consumers are data sources only (`PathVisualSource`): world poses as drawn
 * (already in the moving frame of a coupled path, B9), the interpolation into each
 * point, the point state and the rule V input. The block draws
 *
 * - the polyline as one fat-line batch, each segment in `PATH_INTERP_RGB` of the
 *   interpolation INTO its end point;
 * - the points as one coordinate-triad batch (`PoseTriad`), `done` points in a second,
 *   faded batch, `error` points tinted red;
 * - the rings in their own batch: `next` and `selected` solid amber, `pending` dashed;
 *   with `inlineRings` (the MotionTarget overlay) inside the triad batch of their pose,
 *   exactly as the overlay drew them before;
 * - the owner's dot handles (pick handles stay with the owner, bake-picking 15) and
 *   number labels centred in Instrument Blue bubbles (selected amber, hover light blue,
 *   unreachable red regardless of selection or hover).
 *
 * A point whose `frame()` answers false is not drawn in that sync. `setVisibility` is the
 * only writer of `.visible` on these objects; `pathVisible` is rule V for every consumer.
 * Overlay rules: `HIGHLIGHT_OVERLAY_LAYER`, `depthTest: false`, raycast disabled,
 * `_highlightOverlay` (never a pick source, never exported; bake-picking 13/15/18,
 * plugins 8). `sync()` and `frame()` allocate nothing.
 *
 * Loaded on demand only: the robot tools feature and the mechanism planner install it
 * in the RobotTools slot `robotTools.pathVisual`; eager code reaches it only there
 * (tier-boundary 7, plugins 10).
 */

import { Group, Matrix4 } from 'three';
import type { Object3D, OrthographicCamera, PerspectiveCamera, Sprite, Vector3 } from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { HIGHLIGHT_OVERLAY_LAYER } from './rv-group-registry';
import { PoseTriad, RING_DASHED, RING_NONE, RING_SOLID } from './rv-pose-triad';
import { PATH_DONE_OPACITY, PATH_ERROR_LABEL_COLOR, PATH_ERROR_COLOR, PATH_INTERP_RGB, PATH_REACH_COLOR,
  PATH_RING_COLOR, PATH_POINT_BUBBLE, PATH_POINT_BUBBLE_HOVER, PATH_POINT_BUBBLE_TEXT,
  PATH_POINT_BUBBLE_PX, PATH_POINT_BUBBLE_LABEL_PX, PATH_POINT_BUBBLE_TEXT_OUTLINE,
  PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH } from './rv-path-colors';
import { isOverlayVisible, subscribeOverlayVisibility } from '../overlay-visibility-store';
import type { GizmoHandle } from './rv-gizmo-manager';
import type { PathPointState, PathVisibility, PathVisibilityInput, PathVisualFactory, PathVisualHandle,
  PathVisualOptions, PathVisualSource } from './rv-robot-tools-types';

/**
 * Rule V — the one visibility rule of every path drawing. Own document paths follow the
 * category; paths in placed content only while robot, path or a point is selected
 * (LOP #661); an inactive sample never; DrawPath (line) and DrawTargets (points, labels)
 * independently; the next-target ring stays while the path runs, also with DrawTargets off.
 */
export function pathVisible(input: PathVisibilityInput,
  out: PathVisibility = { line: false, points: false, labels: false, ring: false }): PathVisibility {
  const shown = !input.sampleInactive && input.categoryVisible && (!input.inPlacedContent || input.selectedTouches);
  out.line = shown && input.drawPath;
  out.points = out.labels = shown && input.drawTargets;
  out.ring = shown && (input.running || input.drawTargets);
  return out;
}

const noRaycast = (): void => {};
const BUBBLE_NORMAL = { color: PATH_POINT_BUBBLE, opacity: 1 };
const BUBBLE_HOVER = { color: PATH_POINT_BUBBLE_HOVER, opacity: 1 };
const BUBBLE_SELECTED = { color: PATH_RING_COLOR, opacity: 1 };
const BUBBLE_ERROR = { color: PATH_ERROR_COLOR, opacity: 1 };
const BUBBLE_DONE = { color: PATH_POINT_BUBBLE, opacity: PATH_DONE_OPACITY };
const BUBBLE_UNREACHABLE = { color: PATH_REACH_COLOR.unreachable, opacity: 1 };
const BUBBLE_UNREACHABLE_DONE = { color: PATH_REACH_COLOR.unreachable, opacity: PATH_DONE_OPACITY };
const DEFAULT_RGB = PATH_INTERP_RGB.PointToPoint;
const STATE_CODES: readonly PathPointState[] = ['normal', 'next', 'selected', 'pending', 'done', 'error'];
/** Per state code: triad batch class (0 live, 1 live red, 2 faded) and ring style. */
const TRIAD_CLASS = [0, 0, 0, 0, 2, 1];
const RING_CLASS = [RING_NONE, RING_SOLID, RING_SOLID, RING_DASHED, RING_NONE, RING_NONE];
const _m = new Matrix4();

/** Marks an object as a pure overlay: no pick source, no export, no raycast (bake-picking 13/15/18). */
function overlay<T extends Object3D>(object: T, renderOrder: number): T {
  object.userData._highlightOverlay = true;
  object.raycast = noRaycast;
  object.layers.set(HIGHLIGHT_OVERLAY_LAYER);
  object.frustumCulled = false;
  object.renderOrder = renderOrder;
  return object;
}

/** Gizmo roots may contain meshes: mark every descendant for the shared pick filter. */
function markHandleOverlay(object: Object3D): void {
  overlay(object, object.renderOrder);
}

export class PathVisual implements PathVisualHandle {
  readonly line: LineSegments2 | null;
  readonly triads: PoseTriad;
  /** The ring batch; with `inlineRings` an unused, never-added batch (the rings live in `triads`/`faded`). */
  readonly ring: PoseTriad;
  faded: PoseTriad | null = null;
  /** With `groupName`: the named group holding [triads, faded] (the MotionTarget overlay's marker group). */
  readonly group: Group | null;
  private readonly lineMaterial: LineMaterial | null;
  private readonly linePos: Float32Array;
  private readonly lineCol: Float32Array;
  private readonly inline: boolean;
  /** Drawn pose per point (16 floats), the dirty-check cache. */
  private readonly frames: Float64Array;
  /** Per point: placed this sync (frame() true). */
  private readonly placed: Uint8Array;
  /** Per point: state code, interpolation and last drawn bubble style. */
  private readonly states: Uint8Array;
  private readonly interps: string[];
  private readonly appearances: (typeof BUBBLE_NORMAL | undefined)[];
  /** Per point: batch slot, >= 0 in `triads`, < -1 as -(slot + 2) in `faded`, -1 = not drawn. */
  private readonly slots: Int32Array;
  private readonly labelShown: Uint8Array;
  private readonly outlineWidths: Float64Array;
  /** Reused style update; fitting a long number must not thin its screen-space contour. */
  private readonly outlineStyle = { textOutlineWidth: PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH };
  private readonly visIn: PathVisibilityInput = { inPlacedContent: false, selectedTouches: false, categoryVisible: true,
    drawPath: true, drawTargets: true, sampleInactive: false, running: false };
  private readonly visNext: PathVisibility = { line: false, points: false, labels: false, ring: false };
  private readonly vis: PathVisibility = { line: false, points: false, labels: false, ring: false };
  private readonly markers: readonly GizmoHandle[];
  private readonly labels: readonly GizmoHandle[];
  private readonly offOverlay: () => void;
  private lineDirty = true;
  private posesDirty = true;
  private ringDirty = true;
  private first = true;
  private disposed = false;

  constructor(private readonly scene: Object3D, private readonly src: PathVisualSource, private readonly opts: PathVisualOptions) {
    const n = src.count, segs = Math.max(0, n - 1);
    this.inline = opts.inlineRings === true;
    this.frames = new Float64Array(n * 16);
    this.placed = new Uint8Array(n);
    this.states = new Uint8Array(n);
    this.appearances = new Array(n);
    this.interps = new Array<string>(n).fill('');
    this.slots = new Int32Array(n).fill(-1);
    this.labelShown = new Uint8Array(n).fill(2);
    this.outlineWidths = new Float64Array(n).fill(PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH);
    this.markers = opts.markers ?? [];
    this.labels = opts.labels ?? [];
    for (const marker of this.markers) {
      marker.update({ renderOrder: 9999 });
      marker.root.traverse(markHandleOverlay);
    }
    for (const label of this.labels) {
      label.update({ color: PATH_POINT_BUBBLE_TEXT, textOutlineColor: PATH_POINT_BUBBLE_TEXT_OUTLINE,
        textOutlineWidth: PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH, renderOrder: 10000 });
      label.root.traverse(markHandleOverlay);
    }
    this.linePos = new Float32Array(segs * 6);
    this.lineCol = new Float32Array(segs * 6);
    if (opts.line !== false && segs > 0) {
      const geometry = new LineSegmentsGeometry();
      // The interleaved buffers wrap these arrays; later writes go in place.
      geometry.setPositions(this.linePos);
      geometry.setColors(this.lineCol);
      geometry.instanceCount = segs;
      this.lineMaterial = new LineMaterial({ linewidth: 2, vertexColors: true, transparent: true, opacity: 0.9,
        depthTest: false, depthWrite: false, toneMapped: false });
      this.line = overlay(new LineSegments2(geometry, this.lineMaterial), 9997);
      scene.add(this.line);
    } else { this.line = null; this.lineMaterial = null; }
    const capacity = Math.max(1, n);
    this.triads = new PoseTriad(capacity, this.inline ? { rings: true, ringColor: PATH_RING_COLOR } : {});
    this.ring = new PoseTriad(this.inline ? 1 : capacity, { axes: false, rings: true, ringColor: PATH_RING_COLOR });
    if (this.inline) {
      // Motion look: the faded batch exists from the start, rings inline in both batches.
      this.faded = new PoseTriad(capacity, { rings: true, ringColor: PATH_RING_COLOR, opacity: PATH_DONE_OPACITY });
      overlay(this.faded.line, 9998);
    }
    overlay(this.triads.line, 9998);
    if (opts.groupName) {
      this.group = overlay(new Group(), 9998);
      this.group.name = opts.groupName;
      this.group.add(this.triads.line);
      if (this.faded) this.group.add(this.faded.line);
      scene.add(this.group);
    } else {
      this.group = null;
      scene.add(this.triads.line);
      if (this.faded) scene.add(this.faded.line);
    }
    if (!this.inline) scene.add(overlay(this.ring.line, 9999));
    this.offOverlay = subscribeOverlayVisibility(() => { this.refreshVisibility(); this.opts.onChange?.(); });
    this.sync();
  }

  sync(): boolean {
    if (this.disposed) return false;
    const src = this.src, n = src.count, f = this.frames;
    let moved = this.first;
    for (let i = 0; i < n; i++) {
      const placed = src.frame(i, _m) ? 1 : 0;
      if (this.placed[i] !== placed) { this.placed[i] = placed; moved = true; }
      if (!placed) continue;
      const el = _m.elements, b = i * 16;
      for (let k = 0; k < 16; k++) if (f[b + k] !== el[k]) { f[b + k] = el[k]; moved = true; }
    }
    if (moved) { this.posesDirty = this.ringDirty = this.lineDirty = true; src.moved?.(); }
    for (let i = 0; i < n; i++) {
      const interp = src.interp(i);
      if (this.interps[i] !== interp) { this.interps[i] = interp; this.lineDirty = true; }
      const state = STATE_CODES.indexOf(src.state?.(i) ?? 'normal');
      const old = this.states[i];
      if (old !== state) {
        this.states[i] = state;
        // A target change moves only the ring; the triad batch is rewritten only when a point changes batch or tint.
        if (TRIAD_CLASS[old] !== TRIAD_CLASS[state] || this.inline) this.posesDirty = true;
        if (RING_CLASS[old] !== RING_CLASS[state]) this.ringDirty = true;
      }
    }
    if (this.lineDirty) this.writeLine();
    if (this.posesDirty) this.writePoses();
    if (this.ringDirty && !this.inline) this.writeRings();
    this.ringDirty = false;
    this.first = false;
    this.refreshVisibility();
    return moved;
  }

  frame(camera: PerspectiveCamera | OrthographicCamera, width: number, height: number): boolean {
    if (this.disposed) return false;
    this.lineMaterial?.resolution.set(width || 1, height || 1);
    const t = this.triads.update(camera, width, height);
    const d = this.faded?.update(camera, width, height) ?? false;
    const r = !this.inline && this.ring.update(camera, width, height);
    // Hover and cached reach can change after sync(), even with a stationary camera.
    const bubble = this.place();
    return t || d || r || bubble;
  }

  displayPosition(i: number, out: Vector3): Vector3 {
    const b = i * 16;
    return out.set(this.frames[b + 12], this.frames[b + 13], this.frames[b + 14]);
  }

  matrixAt(i: number, out: Matrix4): Matrix4 {
    return out.fromArray(this.frames, i * 16);
  }

  /** The batch and slot point `i` was drawn in this sync, or null (labels placed by the owner). */
  slotOf(i: number): { batch: PoseTriad; slot: number } | null {
    const slot = this.slots[i];
    return slot >= 0 ? { batch: this.triads, slot } : slot < -1 ? { batch: this.faded!, slot: -slot - 2 } : null;
  }

  refreshVisibility(): void {
    if (this.disposed) return;
    const input = this.visIn;
    input.inPlacedContent = false; input.selectedTouches = false; input.categoryVisible = isOverlayVisible(this.opts.category);
    input.drawPath = true; input.drawTargets = true; input.sampleInactive = false; input.running = false;
    this.src.visibility?.(input);
    const next = pathVisible(input, this.visNext), cur = this.vis;
    if (!this.first && next.line === cur.line && next.points === cur.points && next.labels === cur.labels && next.ring === cur.ring
      && !this.drifted()) return;
    this.setVisibility(next);
  }

  /** True when a scene-wide writer (a mode switch showing the scene's children) changed one of our objects. */
  private drifted(): boolean {
    const v = this.vis;
    return (this.line !== null && this.line.visible !== v.line) || this.triads.line.visible !== v.points
      || (!this.inline && this.ring.line.visible !== v.ring);
  }

  /** The ONLY writer of `.visible` on line, triads, ring, dots and labels. */
  setVisibility(v: PathVisibility): void {
    const cur = this.vis;
    cur.line = v.line; cur.points = v.points; cur.labels = v.labels; cur.ring = v.ring;
    if (this.line) this.line.visible = v.line;
    this.triads.line.visible = v.points;
    if (this.faded) this.faded.line.visible = v.points;
    if (!this.inline) this.ring.line.visible = v.ring;
    for (let i = 0; i < this.markers.length; i++) this.markers[i].setVisible(v.points);
    this.labelShown.fill(2);
    this.applyLabels();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offOverlay();
    if (this.line) {
      this.line.removeFromParent();
      this.line.geometry.dispose();
      this.lineMaterial!.dispose();
    }
    this.triads.dispose();
    this.ring.dispose();
    this.faded?.dispose();
    this.group?.removeFromParent();
  }

  private writeLine(): void {
    this.lineDirty = false;
    if (!this.line) return;
    const f = this.frames, pos = this.linePos, col = this.lineCol;
    for (let s = 0; s < this.src.count - 1; s++) {
      const a = s * 16, b = a + 16, o = s * 6;
      pos[o] = f[a + 12]; pos[o + 1] = f[a + 13]; pos[o + 2] = f[a + 14];
      pos[o + 3] = f[b + 12]; pos[o + 4] = f[b + 13]; pos[o + 5] = f[b + 14];
      const rgb = PATH_INTERP_RGB[this.interps[s + 1]] ?? DEFAULT_RGB;
      col[o] = col[o + 3] = rgb[0]; col[o + 1] = col[o + 4] = rgb[1]; col[o + 2] = col[o + 5] = rgb[2];
    }
    const g = this.line.geometry;
    (g.attributes.instanceStart as unknown as { data: { needsUpdate: boolean } }).data.needsUpdate = true;
    (g.attributes.instanceColorStart as unknown as { data: { needsUpdate: boolean } }).data.needsUpdate = true;
  }

  /** Slots per batch, then the pose of every drawn point (inline: with its ring). On a move or a batch/tint change. */
  private writePoses(): void {
    this.posesDirty = false;
    const n = this.src.count, f = this.frames;
    let live = 0, done = 0;
    for (let i = 0; i < n; i++) {
      if (!this.placed[i]) { this.slots[i] = -1; continue; }
      const code = this.states[i], state = STATE_CODES[code], ring = this.inline ? RING_CLASS[code] : RING_NONE;
      _m.fromArray(f, i * 16);
      if (state === 'done') {
        if (!this.faded) this.createFaded();
        this.slots[i] = -(done + 2);
        this.faded!.set(done++, _m);
      } else {
        this.slots[i] = live;
        this.triads.set(live++, _m, ring, state === 'error' ? PATH_ERROR_COLOR : -1);
      }
    }
    if (this.triads.count !== live || this.inline) { this.triads.count = live; this.triads.invalidate(); }
    if (this.faded && (this.faded.count !== done || this.inline)) { this.faded.count = done; this.faded.invalidate(); }
    this.applyLabels();
  }

  /** The ring batch: one ring per `next`/`selected` (solid) and `pending` (dashed) point. */
  private writeRings(): void {
    const n = this.src.count, f = this.frames;
    let rings = 0;
    for (let i = 0; i < n; i++) {
      const ring = RING_CLASS[this.states[i]];
      if (ring !== RING_NONE && this.placed[i]) this.ring.set(rings++, _m.fromArray(f, i * 16), ring);
    }
    if (this.ring.count !== rings) { this.ring.count = rings; this.ring.invalidate(); }
  }

  private createFaded(): void {
    this.faded = new PoseTriad(Math.max(1, this.src.count), { opacity: PATH_DONE_OPACITY });
    this.faded.line.visible = this.vis.points;
    this.scene.add(overlay(this.faded.line, 9998));
  }

  /** Labels: hidden for `done` points and beyond `maxLabels`; white with a dark contour. */
  private applyLabels(): void {
    const max = this.opts.maxLabels ?? Infinity;
    let rank = 0;
    for (let i = 0; i < this.labels.length; i++) {
      const state = STATE_CODES[this.states[i]];
      this.labels[i].update({ color: state === 'error' ? PATH_ERROR_LABEL_COLOR : PATH_POINT_BUBBLE_TEXT });
      const show = this.vis.labels && state !== 'done' && this.placed[i] && rank < max ? 1 : 0;
      if (state !== 'done') rank++;
      if (this.labelShown[i] !== show) { this.labelShown[i] = show; this.labels[i].setVisible(show === 1); }
    }
  }

  /** Dots and labels on the drawn poses, at a constant screen size. */
  private place(): boolean {
    const dotPx = Math.max(this.opts.dotPx ?? 0, PATH_POINT_BUBBLE_PX), labelPx = this.opts.labelPx ?? PATH_POINT_BUBBLE_LABEL_PX;
    let changed = false;
    for (let i = 0; i < this.src.count; i++) {
      const slot = this.slots[i];
      if (slot === -1) continue;
      const batch = slot >= 0 ? this.triads : this.faded!, s = slot >= 0 ? slot : -slot - 2;
      const marker = this.markers[i];
      const label = this.labels[i];
      if (label && this.labelShown[i]) {
        const sprite = label.root as Sprite;
        // A global gizmo shape change can replace the owner's root.
        if (!sprite.userData._highlightOverlay) sprite.traverse(markHandleOverlay);
        batch.placeLabel(s, sprite, labelPx);
        // Put the number's centre INSIDE the sphere.
        this.displayPosition(i, sprite.position);
        sprite.center.set(0.5, 0.5);
        // Fit longer numbers, including the padded contour, inside the fixed bubble.
        // The owner's independent screen-space marker handle retains its hit area.
        const wpp = batch.wpp[s];
        if (wpp > 0) {
          const diameter = Math.hypot(sprite.scale.x, sprite.scale.y) / wpp;
          const fit = diameter > dotPx ? dotPx / diameter : 1;
          const x = sprite.scale.x * fit, y = sprite.scale.y * fit;
          const outlineWidth = PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH * PATH_POINT_BUBBLE_LABEL_PX / (labelPx * fit);
          // Ignore roundoff from world/pixel conversion; redraw only when glyph size changes.
          if (Math.abs(this.outlineWidths[i] - outlineWidth) > 1e-3) {
            this.outlineWidths[i] = this.outlineStyle.textOutlineWidth = outlineWidth;
            label.update(this.outlineStyle);
            changed = true;
          }
          // A style redraw resets the sprite scale; restore the fitted screen size afterwards.
          sprite.scale.set(x, y, 1);
        }
      }
      if (marker) {
        const state = STATE_CODES[this.states[i]];
        const appearance = this.src.reach?.(i) === 'unreachable'
          ? (state === 'done' ? BUBBLE_UNREACHABLE_DONE : BUBBLE_UNREACHABLE)
          : state === 'selected' || state === 'next' ? BUBBLE_SELECTED
          : marker.root.userData._pathPointHovered === true ? BUBBLE_HOVER
          : state === 'error' ? BUBBLE_ERROR : state === 'done' ? BUBBLE_DONE : BUBBLE_NORMAL;
        if (this.appearances[i] !== appearance) { this.appearances[i] = appearance; changed = true; }
        marker.update(appearance);
        if (!marker.root.userData._highlightOverlay) marker.root.traverse(markHandleOverlay);
        batch.placeDot(s, marker.root, dotPx);
      }
    }
    return changed;
  }
}

/** The slot value of `robotTools.pathVisual`; stateless, installed idempotently. */
export const pathVisualFactory: PathVisualFactory = {
  create: (scene, src, opts) => new PathVisual(scene, src, opts),
  visible: pathVisible,
};
