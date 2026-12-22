// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, PerspectiveCamera, Quaternion, Scene, Vector3 } from 'three';
import { TransformGizmo, type TransformGizmoHandle } from '../src/core/engine/rv-transform-gizmo';

const dispose: Array<() => void> = [];
afterEach(() => dispose.splice(0).forEach(off => off()));
function fixture(space: 'world' | 'local') {
  const scene = new Scene(), camera = new PerspectiveCamera(50, 1, .01, 100), canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 400, 400) });
  const node = new Object3D(); node.position.set(.003, .007, .011); node.rotateY(.6); node.rotateZ(.4); node.updateMatrixWorld(true);
  const frame = space === 'local' ? node.quaternion.clone() : new Quaternion();
  camera.position.copy(node.position).add(new Vector3(0, 0, 3).applyQuaternion(frame));
  camera.up.copy(new Vector3(0, 1, 0).applyQuaternion(frame)); camera.lookAt(node.position); camera.updateMatrixWorld(true);
  const gizmo = new TransformGizmo({ scene, camera, renderer: { domElement: canvas }, controls: { enabled: true },
    markRenderDirty() {}, markShadowsDirty() {} }, { runtimeOnly: true });
  dispose.push(() => gizmo.dispose()); gizmo.attach([node]); gizmo.space = space; gizmo.update();
  const seam = gizmo as unknown as { beginDrag(e: PointerEvent, handle: TransformGizmoHandle): void;
    _onPointerMove(e: PointerEvent): void; _onPointerUp(e: PointerEvent): void };
  const at = (point: Vector3, shiftKey = false) => {
    const p = point.clone().project(camera);
    return new PointerEvent('pointermove', { pointerId: 42, button: 0, clientX: (p.x + 1) * 200, clientY: (1 - p.y) * 200, shiftKey });
  };
  return { node, frame, gizmo, seam, at };
}

describe.each(['world', 'local'] as const)('gizmo physical snapping in %s (World/Tool)', space => {
  it.each([[1, false, .0164, -.0236, .016, -.024], [1, true, .0164, -.0236, .02, -.02],
    [10, true, .0164, -.0236, .02, -.02]] as const)(
    'plane translation step=%s, Shift=%s stays relative to the active frame', (step, shift, x, y, expectedX, expectedY) => {
      const f = fixture(space), start = f.node.position.clone();
      const input = new Vector3(x, y, 0).applyQuaternion(f.frame).add(start);
      f.gizmo.snap = { translateMm: step };
      f.seam.beginDrag(f.at(start), 'center');
      const event = f.at(input, shift); f.seam._onPointerMove(event);
      const delta = f.node.position.clone().sub(start).applyQuaternion(f.frame.clone().invert());
      expect(delta.x).toBeCloseTo(expectedX, 9);
      expect(delta.y).toBeCloseTo(expectedY, 9);
      expect(delta.z).toBeCloseTo(0, 9);
      f.seam._onPointerUp(event);
    });
  it.each([null, 0] as const)('plane Shift without a configured step (%s) retains absolute world snapping', step => {
    const f = fixture(space), start = f.node.position.clone();
    const input = new Vector3(.0164, -.0236, 0).applyQuaternion(f.frame).add(start);
    f.gizmo.snap = step === null ? null : { translateMm: step };
    f.seam.beginDrag(f.at(start), 'center');
    const event = f.at(input, true); f.seam._onPointerMove(event);
    const expected = input.clone().set(Math.round(input.x / .01) * .01,
      Math.round(input.y / .01) * .01, Math.round(input.z / .01) * .01);
    expect(f.node.position.distanceTo(expected)).toBeLessThan(1e-9);
    f.seam._onPointerUp(event);
  });
  it.each([
    [null, false, .013, .013], [0, false, .013, .013], [10, false, .013, .01],
    [1, false, .0134, .013], [100, false, .136, .1], [1, true, .016, .02],
  ] as const)('translation step=%s, Shift=%s', (step, shift, input, expected) => {
    const f = fixture(space), start = f.node.position.clone(), axis = new Vector3(1, 0, 0).applyQuaternion(f.frame);
    f.gizmo.snap = step === null ? null : { translateMm: step };
    f.seam.beginDrag(f.at(start), 'x');
    const event = f.at(start.clone().addScaledVector(axis, input), shift); f.seam._onPointerMove(event);
    const delta = f.node.position.clone().sub(start);
    expect(delta.dot(axis)).toBeCloseTo(expected, 9);
    expect(delta.clone().cross(axis).length()).toBeLessThan(1e-9);
    f.seam._onPointerUp(event);
  });
  it.each([[1, false, 13.4, 13], [5, false, 13, 15], [15, false, 22, 15], [5, true, 51, 90], [0, false, 13, 13]] as const)(
    'rotation step=%s, Shift=%s', (step, shiftKey, degrees, expected) => {
      const f = fixture(space), before = f.node.quaternion.clone(); f.gizmo.snap = { rotateDeg: step };
      const pointer = (angle: number) => new PointerEvent('pointermove', { pointerId: 42, button: 0,
        clientX: 200 + 70 * Math.cos(angle), clientY: 200 + 70 * Math.sin(angle), shiftKey });
      f.seam.beginDrag(pointer(0), 'rz'); const event = pointer(degrees * Math.PI / 180);
      f.seam._onPointerMove(event);
      expect(f.node.quaternion.angleTo(before) * 180 / Math.PI).toBeCloseTo(expected, 6);
      const delta = f.node.quaternion.clone().multiply(before.clone().invert());
      const axis = new Vector3(delta.x, delta.y, delta.z).normalize();
      expect(Math.abs(axis.dot(new Vector3(0, 0, 1).applyQuaternion(f.frame)))).toBeCloseTo(1, 8);
      f.seam._onPointerUp(event);
    });
});
