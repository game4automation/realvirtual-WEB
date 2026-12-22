// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2562 Phase 3 — coordinate-triad markers for robot path points (gate `robot.pointTriad`).
 *
 * Real viewer, real visualizer, real point markers: one fat-line triad batch per
 * path, constant on screen (off-axis, zoomed, orthographic, after a canvas resize,
 * for moving targets under a still camera), labels at a constant size beside the
 * triad, overlay layer without any pick structure (bake-picking 15/18), the Robot
 * paths switch hides everything, deactivate/model clear release, and the selected
 * point keeps exactly one 44 px pick handle plus one pooled ring.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, OrthographicCamera, PerspectiveCamera, Quaternion, Raycaster, Vector2, Vector3 } from 'three';
import type { Sprite } from 'three';
import type { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { robotHoverWorld, pointerOverRobotPoint } from './helpers/robot-hover-world';
import { PoseTriad, POSE_RING_PX, POSE_RING_SEGMENTS, POSE_TRIAD_PX, RING_DASHED, RING_SOLID } from '../src/core/engine/rv-pose-triad';
import { worldPerPixelAtDepth } from '../src/core/engine/rv-screen-space-scale';
import { drawnRobotPoints, robotTools } from '../src/core/engine/rv-robot-tools-port';
import { PATH_POINT_BUBBLE_PX, PATH_POINT_BUBBLE_LABEL_PX, PATH_POINT_PICK_MIN_PX,
  PATH_POINT_PICK_RADIUS_PX } from '../src/core/engine/rv-path-colors';
import { ikEditStore, type IKEditActive, type IKEditController } from '../src/core/hmi/ik-edit-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import type { GizmoHandle } from '../src/core/engine/rv-gizmo-manager';
import type { IKPathVisualizerPlugin } from '../src/plugins/ik-path-visualizer-plugin';

type World = Awaited<ReturnType<typeof robotHoverWorld>>;
type Viewer = World['viewer'];
interface VisualView { triads?: unknown; markers: GizmoHandle[]; labels: GizmoHandle[]; targetNodes: Object3D[]; line: Object3D }
interface VisualizerView { shown: Map<unknown, VisualView>; onRender(): void; onModelCleared(): void }

const worlds: World[] = [];
afterEach(() => {
  ikEditStore.clear();
  setOverlayVisible('robot-paths', true);
  worlds.splice(0).forEach(w => w.h.dispose());
  vi.unstubAllGlobals();
});

async function triadWorld(gate = true): Promise<World> {
  vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['robot.pointTriad'] : []);
  const world = await robotHoverWorld('hmi', false, true, 2);
  worlds.push(world);
  world.viewer.selectionManager.select(world.viewer.registry!.getPathForNode(world.robots[0].node)!);
  return world;
}

const visualizerOf = (viewer: Viewer) => viewer.getPlugin<IKPathVisualizerPlugin>('ik-path-visualizer') as unknown as VisualizerView;
const visualOf = (viewer: Viewer) => [...visualizerOf(viewer).shown.values()][0];
/** The on-demand RobotTools triads (rv-robot-point-triads.ts, plan-2585: an adapter over the one path drawing
 *  block PathVisual): one triad batch and one ring batch per path visual. */
type TriadsView = { paths: Map<object, { visual: { triads: PoseTriad; ring: PoseTriad } }> };
const triadsView = () => robotTools.current!.pointTriads as unknown as TriadsView;
const triadOf = (visual: VisualView) => triadsView().paths.get(visual)!.visual.triads;
/** The ring of the path that owns `visual` (null once released). */
const ringOf = (visual: VisualView) => triadsView().paths.get(visual)?.visual.ring ?? null;

/** One frame: current matrices, then the visualizer's render hook. */
function frame(viewer: Viewer): void {
  viewer.camera.updateMatrixWorld(true); viewer.scene.updateMatrixWorld(true);
  visualizerOf(viewer).onRender();
}

/** The loader freezes static nodes; an edit unfreezes the node it moves (as the point editor does). */
function unfreeze(node: Object3D): void { node.matrixAutoUpdate = true; node.matrixWorldAutoUpdate = true; }

function aimAt(viewer: Viewer, target: Vector3, from: Vector3): void {
  viewer.camera.position.copy(from); viewer.camera.lookAt(target);
  frame(viewer);
}

/** Canvas CSS pixel of a world point. */
function pixel(viewer: Viewer, world: Vector3): Vector2 {
  const ndc = world.clone().project(viewer.camera), canvas = viewer.renderer.domElement;
  return new Vector2((ndc.x + 1) * canvas.clientWidth / 2, (1 - ndc.y) * canvas.clientHeight / 2);
}

/** Screen length of a world length laid in the camera plane at `origin` (the screen-constant measure). */
function screenLength(viewer: Viewer, origin: Vector3, length: number): number {
  const right = new Vector3().setFromMatrixColumn(viewer.camera.matrixWorld, 0).normalize();
  return pixel(viewer, origin).distanceTo(pixel(viewer, origin.clone().addScaledVector(right, length)));
}

function segments(line: LineSegments2): Array<{ a: Vector3; b: Vector3; rgb: number[] }> {
  const g = line.geometry, start = g.attributes.instanceStart, end = g.attributes.instanceEnd, color = g.attributes.instanceColorStart;
  return Array.from({ length: g.instanceCount }, (_, i) => ({
    a: new Vector3().fromBufferAttribute(start as never, i), b: new Vector3().fromBufferAttribute(end as never, i),
    rgb: [color.getX(i), color.getY(i), color.getZ(i)],
  }));
}

/** Every triad axis starts on its point, follows its frame and spans POSE_TRIAD_PX on screen. */
function expectConstantTriads(viewer: Viewer, visual: VisualView): void {
  const segs = segments(triadOf(visual).line);
  expect(segs).toHaveLength(visual.targetNodes.length * 3);
  visual.targetNodes.forEach((node, i) => {
    const origin = new Vector3().setFromMatrixPosition(node.matrixWorld);
    for (let axis = 0; axis < 3; axis++) {
      const { a, b } = segs[i * 3 + axis];
      expect(a.distanceTo(origin)).toBeLessThan(1e-5);
      const along = new Vector3().setFromMatrixColumn(node.matrixWorld, axis).normalize();
      expect(b.clone().sub(a).normalize().angleTo(along)).toBeLessThan(1e-3);
      expect(screenLength(viewer, origin, a.distanceTo(b))).toBeCloseTo(POSE_TRIAD_PX, 0);
    }
  });
}

/** plan-2585 C: constant glyph height; the number is centered in the bubble (C1). */
function expectLabelsCentered(viewer: Viewer, visual: VisualView): void {
  const up = new Vector3().setFromMatrixColumn(viewer.camera.matrixWorld, 1).normalize();
  visual.labels.forEach((label, i) => {
    const sprite = label.root as Sprite, image = sprite.material.map!.image as { width: number; height: number };
    const centre = pixel(viewer, sprite.position);
    const halfH = pixel(viewer, sprite.position.clone().addScaledVector(up, sprite.scale.y / 2)).distanceTo(centre);
    const scale = Math.min(PATH_POINT_BUBBLE_LABEL_PX / 28, PATH_POINT_BUBBLE_PX / Math.hypot(image.width, image.height));
    expect(2 * halfH).toBeCloseTo(image.height * scale, 0);
    const origin = pixel(viewer, new Vector3().setFromMatrixPosition(visual.targetNodes[i].matrixWorld));
    expect(centre.distanceTo(origin)).toBeLessThan(1e-3); // plan-2585 C: number IN the bubble
  });
}

function activeEdit(path: string): IKEditActive {
  return { path, name: path, interpolation: 'Linear', speedToTarget: 1, linearSpeed: 500, linearAccel: 100,
    enableBlending: false, blendRadius: 0, waitForSeconds: 0, pickAndPlace: false, reachable: true,
    solutionCount: 0, solutionIndex: -1, poseMm: [0, 0, 0], poseDeg: [0, 0, 0] };
}

describe('robot point triads (plan-2562 Phase 3)', () => {
  it('draws one overlay triad batch per path with RGB axes, no pick structure, constant 32 px and labels centered in the bubble', async () => {
    const { viewer } = await triadWorld();
    const visual = visualOf(viewer), line = triadOf(visual).line;
    const point = new Vector3().setFromMatrixPosition(visual.targetNodes[0].matrixWorld);
    aimAt(viewer, point, point.clone().add(new Vector3(0, 0, 3)));
    expect(visualizerOf(viewer).shown.size).toBe(1);
    expect(line.isLineSegments2).toBe(true);
    expect(line.parent).toBe(viewer.scene);
    expect(line.layers.mask).toBe(1 << 3);
    expect(line.material.depthTest).toBe(false);
    const segs = segments(line);
    expect(segs.slice(0, 3).map(s => s.rgb.indexOf(Math.max(...s.rgb)))).toEqual([0, 1, 2]);
    // Bake-picking 15/18: the batch never picks, is no aux target and no marker entry.
    const raycaster = new Raycaster(); raycaster.setFromCamera(new Vector2(0, 0), viewer.camera); raycaster.camera = viewer.camera;
    const hits: unknown[] = []; line.raycast(raycaster, hits as never); expect(hits).toEqual([]);
    const aux = viewer.raycastManager as unknown as { _auxTargets: Object3D[] };
    expect(aux._auxTargets).not.toContain(line);
    expect([...drawnRobotPoints.keys()].map(h => h.root)).toEqual(expect.not.arrayContaining([line]));
    expect([...drawnRobotPoints.values()].filter(m => visual.targetNodes.includes(m.node))).toHaveLength(3);
    expectConstantTriads(viewer, visual);
    expectLabelsCentered(viewer, visual);
    // The bubble contains the centered number and keeps its minimum screen diameter.
    const dot = visual.markers[0].root;
    expect(dot.position.distanceTo(point)).toBeLessThan(1e-5);
    expect(screenLength(viewer, point, dot.scale.x)).toBeCloseTo(PATH_POINT_BUBBLE_PX, 0);
    expect(visual.labels[0].root.position.distanceTo(dot.position)).toBeLessThan(1e-5);
  }, 180_000);

  it('stays constant off-axis, at zoom, after a canvas resize and for moving targets under a still camera', async () => {
    const { viewer } = await triadWorld();
    const visual = visualOf(viewer), node = visual.targetNodes[0];
    const point = new Vector3().setFromMatrixPosition(node.matrixWorld);
    // Off-axis: the point sits far left in the view.
    aimAt(viewer, point.clone().add(new Vector3(1.2, 0, 0)), point.clone().add(new Vector3(1.2, .4, 2.5)));
    expect(Math.abs(pixel(viewer, point).x - viewer.renderer.domElement.clientWidth / 2)).toBeGreaterThan(150);
    expectConstantTriads(viewer, visual); expectLabelsCentered(viewer, visual);
    // Zoom (projection only, camera matrix unchanged).
    const camera = viewer.camera as PerspectiveCamera;
    camera.zoom = 2.5; camera.updateProjectionMatrix(); frame(viewer);
    expectConstantTriads(viewer, visual); expectLabelsCentered(viewer, visual);
    camera.zoom = 1; camera.updateProjectionMatrix(); frame(viewer);
    // Canvas resize: LineMaterial resolution follows, the pixel size stays.
    const canvas = viewer.renderer.domElement, before = { w: canvas.style.width, h: canvas.style.height, aspect: camera.aspect };
    canvas.style.width = '420px'; canvas.style.height = '300px'; camera.aspect = 420 / 300; camera.updateProjectionMatrix();
    try {
      frame(viewer);
      expect(triadOf(visual).material.resolution.toArray()).toEqual([420, 300]);
      expectConstantTriads(viewer, visual); expectLabelsCentered(viewer, visual);
    } finally {
      canvas.style.width = before.w; canvas.style.height = before.h;
      camera.aspect = before.aspect; camera.updateProjectionMatrix();
    }
    // A moving target under a still camera: the triad follows and keeps its size.
    aimAt(viewer, point, point.clone().add(new Vector3(0, 0, 3)));
    const camWorld = viewer.camera.matrixWorld.clone();
    const unmoved = node.matrixWorld.clone();
    unfreeze(node); node.position.x += .2; node.rotation.z += .7;
    frame(viewer);
    expect(node.matrixWorld.equals(unmoved)).toBe(false);
    expect(viewer.camera.matrixWorld.equals(camWorld)).toBe(true);
    expect(segments(triadOf(visual).line)[0].a.distanceTo(new Vector3().setFromMatrixPosition(node.matrixWorld))).toBeLessThan(1e-5);
    expectConstantTriads(viewer, visual); expectLabelsCentered(viewer, visual);
  }, 180_000);

  it('Robot paths OFF hides triad, dot, ring and labels; ON shows them again', async () => {
    const { viewer } = await triadWorld();
    const visual = visualOf(viewer);
    ikEditStore.setActive(activeEdit(viewer.registry!.getPathForNode(visual.targetNodes[1])!), {} as IKEditController);
    const ring = ringOf(visual)!;
    expect(robotTools.current?.pointMarkers).toBeDefined();
    const parts = () => [triadOf(visual).line, ring.line, visual.line, ...visual.markers.map((m: GizmoHandle) => m.root), ...visual.labels.map((l: GizmoHandle) => l.root)];
    expect(parts().every(o => o.visible)).toBe(true);
    setOverlayVisible('robot-paths', false);
    expect(parts().map(o => o.visible)).toEqual(parts().map(() => false));
    setOverlayVisible('robot-paths', true);
    expect(parts().every(o => o.visible)).toBe(true);
  }, 180_000);

  it('the selected point keeps one 44 px pick handle and gets the one pooled ring; it is never picked twice', async () => {
    const { viewer } = await triadWorld();
    const visual = visualOf(viewer), node = visual.targetNodes[0];
    const pointPath = viewer.registry!.getPathForNode(node)!;
    const point = new Vector3().setFromMatrixPosition(node.matrixWorld);
    const { x, y } = await pointerOverRobotPoint(viewer, point);
    frame(viewer);
    const markers = robotTools.current!.pointMarkers;
    ikEditStore.setActive(activeEdit(pointPath), {} as IKEditController);
    frame(viewer);
    const ring = ringOf(visual)!;
    // One pooled ring, solid, centred on the selected point, not a pick handle.
    expect(ring.count).toBe(1);
    const ringSegs = segments(ring.line);
    expect(ringSegs).toHaveLength(POSE_RING_SEGMENTS);
    const centre = ringSegs.reduce((sum, s) => sum.add(s.a), new Vector3()).divideScalar(ringSegs.length);
    expect(centre.distanceTo(point)).toBeLessThan(1e-4);
    expect([...drawnRobotPoints.keys()].some(h => h.root === ring.line)).toBe(false);
    // The dot keeps its opacity (no opacity-0 hiding) and stays the ONE entry of that point.
    const dotMaterial = (visual.markers[0].root as unknown as { material: { opacity: number } }).material;
    expect(dotMaterial.opacity).toBeGreaterThan(0.9);
    expect([...drawnRobotPoints.values()].filter(m => m.node === node)).toHaveLength(1);
    expect(markers.pick({ clientX: x, clientY: y })).toBe(node);
    // Independent handle diameter >= 24 px, including hits outside the visible bubble.
    expect(PATH_POINT_PICK_MIN_PX).toBeGreaterThanOrEqual(24);
    expect(2 * PATH_POINT_PICK_RADIUS_PX).toBeGreaterThanOrEqual(PATH_POINT_PICK_MIN_PX);
    expect(markers.pick({ clientX: x + PATH_POINT_PICK_MIN_PX / 2 - 1, clientY: y })).toBe(node);
    // Existing 44 px radius remains (the neighbours lie on the other side).
    expect(markers.pick({ clientX: x + PATH_POINT_PICK_RADIUS_PX - 4, clientY: y })).toBe(node);
    expect(markers.pick({ clientX: x + PATH_POINT_PICK_RADIUS_PX + 6, clientY: y })).toBeNull();
    // Another selection moves the same ring; clearing empties it.
    ikEditStore.setActive(activeEdit(viewer.registry!.getPathForNode(visual.targetNodes[2])!), {} as IKEditController);
    frame(viewer);
    expect(ringOf(visual)).toBe(ring);
    const moved = segments(ring.line).reduce((sum, s) => sum.add(s.a), new Vector3()).divideScalar(POSE_RING_SEGMENTS);
    expect(moved.distanceTo(new Vector3().setFromMatrixPosition(visual.targetNodes[2].matrixWorld))).toBeLessThan(1e-4);
    ikEditStore.clear(); frame(viewer);
    expect(ring.line.geometry.instanceCount).toBe(0);
  }, 180_000);

  it('stays constant through the perspective/orthographic tween, whose projection matrix is lerped, in front of and behind the target plane', async () => {
    const { viewer } = await triadWorld();
    const visual = visualOf(viewer), selected = visual.targetNodes[1];
    ikEditStore.setActive(activeEdit(viewer.registry!.getPathForNode(selected)!), {} as IKEditController);
    const positions = visual.targetNodes.map(n => new Vector3().setFromMatrixPosition(n.matrixWorld));
    const mid = positions.reduce((sum, v) => sum.add(v), new Vector3()).divideScalar(positions.length);
    // Close enough that the points lie clearly in front of and behind the orbit target's plane.
    viewer.controls.target.copy(mid);
    aimAt(viewer, mid, mid.clone().add(new Vector3(.25, .3, .8)));
    const forward = new Vector3().setFromMatrixColumn(viewer.camera.matrixWorld, 2).negate();
    const depths = positions.map(v => v.clone().sub(viewer.camera.position).dot(forward) - mid.clone().sub(viewer.camera.position).dot(forward));
    expect(Math.min(...depths)).toBeLessThan(-0.02); expect(Math.max(...depths)).toBeGreaterThan(0.02);
    const manager = (viewer as unknown as { _cameraManager: { tickProjectionAnimation(dt: number): void } })._cameraManager;
    const check = () => {
      frame(viewer);
      expectConstantTriads(viewer, visual); expectLabelsCentered(viewer, visual);
      const ring = ringOf(visual)!, centre = pixel(viewer, new Vector3().setFromMatrixPosition(selected.matrixWorld));
      expect(segments(ring.line)).toHaveLength(POSE_RING_SEGMENTS);
      for (const segment of segments(ring.line)) expect(pixel(viewer, segment.a).distanceTo(centre)).toBeCloseTo(POSE_RING_PX, 0);
    };
    check();
    for (const target of ['orthographic', 'perspective'] as const) {
      viewer.animateProjectionTo(target, 1);
      for (const step of [.15, .25, .3]) {
        manager.tickProjectionAnimation(step);
        expect(viewer.isProjectionAnimating).toBe(true);
        check();
      }
      manager.tickProjectionAnimation(1); // completes and swaps the camera
      expect(viewer.isProjectionAnimating).toBe(false);
      check();
    }
  }, 180_000);

  it('unchanged frames rewrite no triad; one target move rewrites its path exactly once (through the visualizer render hook)', async () => {
    const { viewer } = await triadWorld();
    const visual = visualOf(viewer), triad = triadOf(visual);
    frame(viewer); frame(viewer);
    const set = vi.spyOn(triad, 'set'), update = vi.spyOn(triad, 'update');
    // The fixture's points are rotated by angles float32 cannot represent exactly.
    for (let i = 0; i < 10; i++) frame(viewer);
    expect(update).toHaveBeenCalledTimes(10);
    expect(update.mock.results.every(r => r.value === false)).toBe(true);
    expect(set).not.toHaveBeenCalled();
    const moving = visual.targetNodes[2], before = moving.matrixWorld.clone();
    unfreeze(moving); moving.rotation.x += .1;
    for (let i = 0; i < 5; i++) frame(viewer);
    expect(moving.matrixWorld.equals(before)).toBe(false);
    expect(set).toHaveBeenCalledTimes(visual.targetNodes.length);
    expect(update.mock.results.slice(10).filter(r => r.value === true)).toHaveLength(1);
  }, 180_000);

  it('deactivate/reactivate and model clear release every triad and the ring; reactivation rebuilds them', async () => {
    const { viewer } = await triadWorld();
    const visual = visualOf(viewer);
    ikEditStore.setActive(activeEdit(viewer.registry!.getPathForNode(visual.targetNodes[0])!), {} as IKEditController);
    const ring = ringOf(visual)!, triad = triadOf(visual), released = vi.fn();
    triad.line.geometry.addEventListener('dispose', released);
    ring.line.geometry.addEventListener('dispose', released);
    viewer.setPluginUserEnabled('ik-path-visualizer', false);
    expect(released).toHaveBeenCalledTimes(2);
    expect(triad.line.parent).toBeNull(); expect(ring.line.parent).toBeNull();
    expect(triadsView().paths.size).toBe(0);
    expect(ringOf(visual)).toBeNull();
    viewer.setPluginUserEnabled('ik-path-visualizer', true);
    frame(viewer);
    const rebuilt = visualOf(viewer);
    expect(rebuilt).not.toBe(visual);
    expect(triadOf(rebuilt).line.parent).toBe(viewer.scene);
    expect(triadOf(rebuilt).line.geometry.instanceCount).toBe(9);
    expect(ringOf(rebuilt)?.count).toBe(1); // the edit store still names the point
    // Model clear (the plugin hook the viewer calls): every triad and the ring are released.
    const again = vi.fn(), rebuiltRing = ringOf(rebuilt)!, rebuiltTriad = triadOf(rebuilt);
    rebuiltTriad.line.geometry.addEventListener('dispose', again);
    rebuiltRing.line.geometry.addEventListener('dispose', again);
    visualizerOf(viewer).onModelCleared();
    expect(again).toHaveBeenCalledTimes(2);
    expect(visualizerOf(viewer).shown.size).toBe(0);
    expect(ringOf(rebuilt)).toBeNull();
    expect(viewer.scene.children.some(o => o === rebuiltTriad.line || o === rebuiltRing.line)).toBe(false);
    expect(triadsView().paths.size).toBe(0);
  }, 180_000);

  it('gate off: today\'s round markers, no triads, the edited marker fades to opacity 0', async () => {
    const { viewer } = await triadWorld(false);
    const visual = visualOf(viewer);
    expect(visual.triads).toBeUndefined();
    expect(triadsView().paths.size).toBe(0);
    expect(viewer.scene.children.some(o => (o as LineSegments2).isLineSegments2)).toBe(false);
    const scale = visual.markers[0].root.scale.x;
    aimAt(viewer, new Vector3(), new Vector3(0, 0, 9));
    expect(visual.markers[0].root.scale.x).toBe(scale);
    ikEditStore.setActive(activeEdit(viewer.registry!.getPathForNode(visual.targetNodes[0])!), {} as IKEditController);
    const opacity = (h: GizmoHandle) => (h.root as unknown as { material: { opacity: number } }).material.opacity;
    expect(opacity(visual.markers[0])).toBe(0);
    expect(opacity(visual.markers[1])).toBeGreaterThan(0);
    expect(ringOf(visual)).toBeNull();
  }, 180_000);
});

describe('PoseTriad builder (shared with the MotionTarget overlay)', () => {
  const pose = new Matrix4().compose(new Vector3(1, 2, -3), new Quaternion().setFromAxisAngle(new Vector3(1, 1, 0).normalize(), .8), new Vector3(2, 2, 2));

  it('orthographic: 32 px at any zoom, rings solid/dashed, tint, no rewrite without a change', () => {
    const camera = new OrthographicCamera(-4, 4, 3, -3, .1, 100);
    camera.position.set(0, 0, 10); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
    const triad = new PoseTriad(2, { rings: true });
    triad.count = 2; triad.set(0, pose, RING_SOLID); triad.set(1, pose, RING_DASHED, 0xff0000);
    for (const zoom of [1, 3]) {
      camera.zoom = zoom; camera.updateProjectionMatrix();
      expect(triad.update(camera, 800, 600)).toBe(true);
      const segs = segments(triad.line), wpp = (camera.top - camera.bottom) / (600 * zoom);
      expect(segs).toHaveLength(3 + POSE_RING_SEGMENTS + 3 + POSE_RING_SEGMENTS / 2);
      expect(segs[0].a.distanceTo(new Vector3(1, 2, -3))).toBeLessThan(1e-5);
      for (let axis = 0; axis < 3; axis++) expect(segs[axis].a.distanceTo(segs[axis].b) / wpp).toBeCloseTo(POSE_TRIAD_PX, 3);
      // The tinted (error) pose: every segment red, including its dashed ring.
      expect(segs.slice(3 + POSE_RING_SEGMENTS).every(s => s.rgb[0] === 1 && s.rgb[1] === 0 && s.rgb[2] === 0)).toBe(true);
    }
    expect(triad.update(camera, 800, 600)).toBe(false);
    triad.dispose();
  });

  it('perspective: the view-space depth decides, not the euclidean distance', () => {
    const camera = new PerspectiveCamera(50, 1, .1, 100);
    camera.position.set(0, 0, 10); camera.updateMatrixWorld();
    const off = new Vector3(6, 0, 0); // far off-axis: euclidean distance > view depth
    expect(worldPerPixelAtDepth(camera, 1000, off)).toBeCloseTo(2 * Math.tan(25 * Math.PI / 180) * 10 / 1000, 9);
    const triad = new PoseTriad(1); triad.count = 1;
    triad.set(0, new Matrix4().setPosition(off)); triad.update(camera, 1000, 1000);
    const [x] = segments(triad.line);
    const px = (v: Vector3) => new Vector2((v.clone().project(camera).x + 1) * 500, 0);
    expect(px(x.b).distanceTo(px(x.a))).toBeCloseTo(POSE_TRIAD_PX, 1);
    triad.dispose();
  });
});
