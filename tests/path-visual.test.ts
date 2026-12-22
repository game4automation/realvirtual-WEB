// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 9.1: the one path drawing block `PathVisual` (rv-path-visual.ts).
 *
 * A synthetic source drives the real block: batch sizes, segment colours from the one
 * table `PATH_INTERP_RGB`, the next target as the solid amber ring exactly at its point,
 * a target change rewriting only the ring batch, the Motion states (pending dashed, done
 * faded, error red), dots and labels placed on the drawn pose, and no allocation in
 * `sync()` / `frame()` (constructor counter on the three classes).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, PerspectiveCamera, Quaternion, Scene, Sprite, SpriteMaterial, Texture, Vector3 } from 'three';
import type { LineSegments2 } from 'three/addons/lines/LineSegments2.js';

const allocations = vi.hoisted(() => ({ Matrix4: 0, Vector3: 0, Quaternion: 0 }));
vi.mock('three', async importOriginal => {
  const actual = await importOriginal<typeof import('three')>();
  const counted = <T extends typeof actual.Matrix4 | typeof actual.Vector3 | typeof actual.Quaternion>(name: keyof typeof allocations, ctor: T) =>
    new Proxy(ctor, { construct(target, args, newTarget) {
      allocations[name]++; return Reflect.construct(target, args, newTarget);
    } });
  return { ...actual, Matrix4: counted('Matrix4', actual.Matrix4), Vector3: counted('Vector3', actual.Vector3), Quaternion: counted('Quaternion', actual.Quaternion) };
});

import { PathVisual } from '../src/core/engine/rv-path-visual';
import { PATH_DONE_OPACITY, PATH_INTERP_RGB, PATH_REACH_COLOR, PATH_RING_COLOR, PATH_POINT_BUBBLE_PX, PATH_POINT_BUBBLE_TEXT,
  PATH_POINT_BUBBLE_LABEL_PX, PATH_POINT_BUBBLE_TEXT_OUTLINE, PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH } from '../src/core/engine/rv-path-colors';
import { POSE_RING_SEGMENTS, POSE_TRIAD_PX } from '../src/core/engine/rv-pose-triad';
import type { PathPointState, PathReach, PathVisibilityInput, PathVisualSource } from '../src/core/engine/rv-robot-tools-types';

const resetAllocations = () => { allocations.Matrix4 = allocations.Vector3 = allocations.Quaternion = 0; };

interface FakeHandle {
  root: Object3D; visible: boolean; color: number | null; opacity?: number; textOutlineColor?: number; textOutlineWidth?: number;
  setVisible(v: boolean): void;
  update(o: { color?: number; opacity?: number; textOutlineColor?: number; textOutlineWidth?: number }): void;
}
function dotHandle(): FakeHandle {
  const h: FakeHandle = { root: new Object3D(), visible: true, color: null,
    setVisible(v) { h.visible = v; h.root.visible = v; }, update(o) {
      if (o.color !== undefined) h.color = o.color;
      if (o.opacity !== undefined) h.opacity = o.opacity;
    } };
  return h;
}
function labelHandle(): FakeHandle {
  const map = new Texture(); (map as unknown as { image: unknown }).image = { width: 40, height: 28 };
  const h: FakeHandle = { root: new Sprite(new SpriteMaterial({ map })), visible: true, color: null,
    setVisible(v) { h.visible = v; h.root.visible = v; }, update(o) {
      if (o.color !== undefined) h.color = o.color;
      if (o.textOutlineColor !== undefined) h.textOutlineColor = o.textOutlineColor;
      if (o.textOutlineWidth !== undefined) h.textOutlineWidth = o.textOutlineWidth;
    } };
  return h;
}

class TestSource implements PathVisualSource {
  frames: Matrix4[]; interps: string[]; states: PathPointState[];
  reach?: (i: number) => PathReach;
  moves = 0;
  vis: Partial<PathVisibilityInput> = {};
  constructor(readonly count: number) {
    this.frames = Array.from({ length: count }, (_, i) => new Matrix4().compose(new Vector3(i * .3, .1 * i, -2),
      new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), .2 * i), new Vector3(1, 1, 1)));
    this.interps = Array.from({ length: count }, (_, i) => (['PointToPoint', 'Linear', 'PointToPointUnsynced'] as const)[i % 3]);
    this.states = Array.from({ length: count }, () => 'normal');
  }
  frame(i: number, out: Matrix4): boolean { out.copy(this.frames[i]); return true; }
  interp(i: number): string { return this.interps[i]; }
  state(i: number): PathPointState { return this.states[i]; }
  moved(): void { this.moves++; }
  visibility(out: PathVisibilityInput): PathVisibilityInput {
    return Object.assign(out, { inPlacedContent: false, selectedTouches: false, categoryVisible: true, drawPath: true,
      drawTargets: true, sampleInactive: false, running: this.states.includes('next') }, this.vis);
  }
}

function segments(line: LineSegments2): Array<{ a: Vector3; b: Vector3; rgb: number[] }> {
  const g = line.geometry, start = g.attributes.instanceStart, end = g.attributes.instanceEnd, color = g.attributes.instanceColorStart;
  return Array.from({ length: g.instanceCount }, (_, i) => ({
    a: new Vector3().fromBufferAttribute(start as never, i), b: new Vector3().fromBufferAttribute(end as never, i),
    rgb: [color.getX(i), color.getY(i), color.getZ(i)],
  }));
}
const rgbOf = (hex: number) => [(hex >> 16 & 255) / 255, (hex >> 8 & 255) / 255, (hex & 255) / 255];
const close = (a: number[], b: readonly number[]) => a.forEach((v, k) => expect(v).toBeCloseTo(b[k], 5));

const visuals: PathVisual[] = [];
afterEach(() => { visuals.splice(0).forEach(v => v.dispose()); });

function build(count = 3, opts: { line?: boolean; maxLabels?: number } = {}) {
  const scene = new Scene(), src = new TestSource(count);
  const markers = Array.from({ length: count }, dotHandle), labels = Array.from({ length: count }, labelHandle);
  labels.forEach(l => scene.add(l.root));
  const visual = new PathVisual(scene, src, { category: 'robot-paths', markers: markers as never, labels: labels as never,
    ...opts });
  visuals.push(visual);
  const camera = new PerspectiveCamera(50, 800 / 600, .01, 100);
  camera.position.set(.3, .1, 2); camera.lookAt(.3, .1, -2); camera.updateMatrixWorld(true);
  const step = () => { visual.sync(); visual.frame(camera, 800, 600); };
  step();
  return { scene, src, markers, labels, visual, camera, step };
}

describe('PathVisual (plan-2585 9.1)', () => {
  it('one line, one triad batch and one ring batch on the overlay; segments coloured by the interpolation INTO their end point', () => {
    const { scene, visual, src } = build(3);
    expect(visual.line!.parent).toBe(scene); expect(visual.triads.line.parent).toBe(scene); expect(visual.ring.line.parent).toBe(scene);
    expect(visual.line!.geometry.instanceCount).toBe(2);
    expect(visual.triads.line.geometry.instanceCount).toBe(9);
    expect(visual.ring.line.geometry.instanceCount).toBe(0);
    const segs = segments(visual.line!);
    for (let s = 0; s < 2; s++) {
      expect(segs[s].a.distanceTo(new Vector3().setFromMatrixPosition(src.frames[s]))).toBeLessThan(1e-6);
      expect(segs[s].b.distanceTo(new Vector3().setFromMatrixPosition(src.frames[s + 1]))).toBeLessThan(1e-6);
      close(segs[s].rgb, PATH_INTERP_RGB[src.interps[s + 1]]);
    }
  });

  it('next target: ONE solid amber ring exactly at the point; a target change rewrites only the ring', () => {
    const { visual, src, step, camera } = build(4);
    src.states[1] = 'next'; step();
    let ring = segments(visual.ring.line);
    expect(ring).toHaveLength(POSE_RING_SEGMENTS);
    const centre = ring.reduce((sum, s) => sum.add(s.a), new Vector3()).divideScalar(ring.length);
    expect(centre.distanceTo(new Vector3().setFromMatrixPosition(src.frames[1]))).toBeLessThan(1e-5);
    ring.forEach(s => close(s.rgb, rgbOf(PATH_RING_COLOR)));
    // Advance: next 1 -> 2. Only the ring batch is rewritten.
    const triadSet = vi.spyOn(visual.triads, 'set'), ringSet = vi.spyOn(visual.ring, 'set');
    const lineVersion = (visual.line!.geometry.attributes.instanceStart as unknown as { data: { version: number } }).data.version;
    src.states[1] = 'normal'; src.states[2] = 'next';
    expect(visual.sync()).toBe(false); // no point moved
    visual.frame(camera, 800, 600);
    expect(triadSet).not.toHaveBeenCalled();
    expect(ringSet).toHaveBeenCalledTimes(1);
    expect((visual.line!.geometry.attributes.instanceStart as unknown as { data: { version: number } }).data.version).toBe(lineVersion);
    ring = segments(visual.ring.line);
    const moved = ring.reduce((sum, s) => sum.add(s.a), new Vector3()).divideScalar(ring.length);
    expect(moved.distanceTo(new Vector3().setFromMatrixPosition(src.frames[2]))).toBeLessThan(1e-5);
    // Stop: no ring.
    src.states[2] = 'normal'; step();
    expect(visual.ring.line.geometry.instanceCount).toBe(0);
  });

  it('repaints changed reach after sync with a stationary camera, preserving next rings and done opacity', () => {
    const { visual, src, markers, camera, step } = build(2);
    src.states = ['next', 'done'];
    let reach: PathReach = 'unknown';
    src.reach = () => reach;
    step();
    const draw = () => visual.frame(camera, 800, 600);
    expect(draw()).toBe(false);
    reach = 'unreachable';
    expect(draw()).toBe(true);
    expect(markers[0]).toMatchObject({ color: PATH_REACH_COLOR.unreachable, opacity: 1 });
    expect(markers[1]).toMatchObject({ color: PATH_REACH_COLOR.unreachable, opacity: PATH_DONE_OPACITY });
    expect(visual.ring.count).toBe(1);
    expect(draw()).toBe(false);
    reach = 'reachable';
    expect(draw()).toBe(true);
    expect(markers[0].color).toBe(PATH_RING_COLOR);
  });

  it('Motion states: pending dashed, done in the faded batch at 0.35, error tinted red; at most one ring per point', () => {
    const { visual, src, step } = build(4);
    src.states = ['done', 'next', 'pending', 'error']; step();
    expect(segments(visual.ring.line)).toHaveLength(POSE_RING_SEGMENTS + POSE_RING_SEGMENTS / 2);
    expect(visual.faded).not.toBeNull();
    expect(visual.faded!.material.opacity).toBeCloseTo(PATH_DONE_OPACITY, 6);
    expect(visual.faded!.line.geometry.instanceCount).toBe(3);
    const live = segments(visual.triads.line);
    expect(live).toHaveLength(9);
    // The error pose is the last live pose: every axis red.
    live.slice(6).forEach(s => close(s.rgb, [1, 0, 0]));
    expect(live.slice(0, 6).some(s => s.rgb[1] > .5)).toBe(true);
  });

  it('dots and labels sit on the drawn pose at a constant screen size; displayPosition returns the drawn point', () => {
    const { visual, src, markers, labels } = build(3);
    for (let i = 0; i < 3; i++) {
      const p = new Vector3().setFromMatrixPosition(src.frames[i]);
      expect(markers[i].root.position.distanceTo(p)).toBeLessThan(1e-6);
      expect(visual.displayPosition(i, new Vector3()).distanceTo(p)).toBeLessThan(1e-6);
      expect(markers[i].root.scale.x / visual.triads.wpp[i]).toBeCloseTo(PATH_POINT_BUBBLE_PX, 5);
      expect(labels[i].root.position.distanceTo(markers[i].root.position)).toBeLessThan(1e-6);
      expect(labels[i].root.scale.y / visual.triads.wpp[i]).toBeCloseTo(PATH_POINT_BUBBLE_LABEL_PX, 5);
    }
  });

  it('long numbers fit inside the fixed bubble instead of enlarging it', () => {
    const { visual, markers, labels, step } = build(1);
    const sprite = labels[0].root as Sprite;
    (sprite.material.map!.image as { width: number }).width = 120;
    step();
    expect(markers[0].root.scale.x / visual.triads.wpp[0]).toBeCloseTo(PATH_POINT_BUBBLE_PX, 5);
    expect(Math.hypot(sprite.scale.x, sprite.scale.y) / visual.triads.wpp[0]).toBeCloseTo(PATH_POINT_BUBBLE_PX, 5);
  });

  it('moved points: one rewrite, the source is told once; unchanged frames do nothing', () => {
    const { visual, src } = build(3);
    const set = vi.spyOn(visual.triads, 'set');
    expect(visual.sync()).toBe(false); expect(set).not.toHaveBeenCalled();
    const before = src.moves;
    src.frames[2].setPosition(1, 1, -2);
    expect(visual.sync()).toBe(true);
    expect(src.moves).toBe(before + 1);
    expect(set).toHaveBeenCalledTimes(3);
    expect(visual.sync()).toBe(false);
  });

  it('allocates nothing in sync() and frame(), also while the camera and the next target change', () => {
    const { visual, src, camera } = build(5);
    resetAllocations();
    for (let k = 0; k < 20; k++) {
      src.states.fill('normal'); src.states[k % 5] = 'next';
      src.frames[k % 5].elements[12] += .001;
      camera.position.x += .01; camera.updateMatrixWorld(true);
      visual.sync(); visual.frame(camera, 800, 600);
    }
    expect(allocations).toEqual({ Matrix4: 0, Vector3: 0, Quaternion: 0 });
  });

  it('labels: at most maxLabels, done points unlabelled, error labels red', () => {
    const { labels, src, step } = build(5, { maxLabels: 2 });
    src.states = ['done', 'normal', 'error', 'normal', 'normal']; step();
    expect(labels.map(l => l.visible)).toEqual([false, true, true, false, false]);
    expect(labels[2].color).toBe(0xff3333);
    expect(labels[1].color).toBe(PATH_POINT_BUBBLE_TEXT);
    expect(labels[1].textOutlineColor).toBe(PATH_POINT_BUBBLE_TEXT_OUTLINE);
    expect(labels[1].textOutlineWidth).toBe(PATH_POINT_BUBBLE_TEXT_OUTLINE_WIDTH);
    expect(labels[2].textOutlineColor).toBe(PATH_POINT_BUBBLE_TEXT_OUTLINE);
  });

  it('dispose releases every batch and removes it from the scene', () => {
    const { scene, visual } = build(3);
    const released = vi.fn();
    for (const o of [visual.line!, visual.triads.line, visual.ring.line]) o.geometry.addEventListener('dispose', released);
    visual.dispose(); visuals.splice(visuals.indexOf(visual), 1);
    expect(released).toHaveBeenCalledTimes(3);
    expect(scene.children.some(o => (o as LineSegments2).isLineSegments2)).toBe(false);
  });

  it('without a line (option line:false) draws only points and rings', () => {
    const { visual } = build(3, { line: false });
    expect(visual.line).toBeNull();
    expect(visual.triads.line.geometry.instanceCount).toBe(9);
  });
});
