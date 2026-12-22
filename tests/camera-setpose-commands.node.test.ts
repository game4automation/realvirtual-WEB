// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { Object3D, OrthographicCamera, Vector3 } from 'three';
import { makeTestCameraManager, makeFakeSource } from './helpers/camera-test-harness';
import { CameraManager } from '../src/core/rv-camera-manager';
import { cameraSetPose, cameraGetPose } from '../src/core/hmi/camera-command-impl';
import { CommandError, type CommandContext } from '../src/core/hmi/rv-command-registry';

function setup() {
  const h = makeTestCameraManager();
  const manager = h as unknown as CameraManager;
  h.camera.position.set(0, 0, 5);
  const viewer = {
    get camera() { return h.camera; }, controls: h.controls,
    get projection() { return manager.projection; },
    get fov() { return manager.fov; },
    getPlugin: () => undefined,
    setCameraPose: manager.setCameraPose.bind(manager),
  };
  return { h, manager, ctx: { viewer } as unknown as CommandContext };
}

describe('literal camera pose commands', () => {
  it('round trips a perspective pose including target and field of view', () => {
    const { h, ctx } = setup();
    const pose = { position: [1200, -2400, 3600], target: [-400, 500, 600], projection: 'perspective' as const, fov: 67 };
    cameraSetPose.run(ctx, pose);
    expect(h.camera.position.toArray()).toEqual([-1.2, -2.4, 3.6]);
    expect(h.controls.target.toArray()).toEqual([0.4, 0.5, 0.6]);
    expect(cameraGetPose.run(ctx, {})).toEqual(pose);
  });

  it.each([
    { position: [0, 0, 0], target: [0, 0, 0] },
    { target: [0, Infinity, 0] }, { position: [0, 1] },
    { projection: 'keep' }, { fov: 9 }, { orthoHeight: 1e7 + 1 }, { duration: NaN },
  ])('rejects %j atomically with a CommandError', bad => {
    const { h, ctx } = setup();
    const before = h.camera.position.toArray();
    expect(() => cameraSetPose.run(ctx, { position: [1000, 2000, 3000], target: [0, 0, 0], ...bad } as never)).toThrow(CommandError);
    expect(h.camera.position.toArray()).toEqual(before);
    expect(h.controls.target.toArray()).toEqual([0, 0, 0]);
  });
  it('converts Unity mm once, round trips zoomed ortho, and reads without mutation', () => {
    const { h, ctx } = setup();
    cameraSetPose.run(ctx, { position: [1000, 2000, 3000], target: [100, 200, 300], projection: 'orthographic', orthoHeight: 2500, fov: 45 });
    expect(h.camera.position.toArray()).toEqual([-1, 2, 3]);
    const cam = h.camera as OrthographicCamera;
    cam.zoom *= 2;
    cam.updateProjectionMatrix();
    const before = { pos: cam.position.toArray(), zoom: cam.zoom, matrix: cam.projectionMatrix.toArray() };
    const pose = cameraGetPose.run(ctx, {}) as any;
    expect(pose.orthoHeight).toBeCloseTo(1250);
    expect(pose.position).toEqual([1000, 2000, 3000]);
    expect({ pos: cam.position.toArray(), zoom: cam.zoom, matrix: cam.projectionMatrix.toArray() }).toEqual(before);
    cameraSetPose.run(ctx, pose);
    expect(cam.zoom).toBeCloseTo(before.zoom);
    expect(cam.position.toArray()).toEqual(before.pos);
  });

  it('cancels the start flight, projection tween and follow before applying a pose', () => {
    const { h, manager, ctx } = setup();
    manager.startFollow(makeFakeSource(new Object3D()));
    manager.animateCameraTo(new Vector3(50, 50, 50), new Vector3(), 5);
    manager.animateProjectionTo('orthographic', 5);
    cameraSetPose.run(ctx, { position: [1000, 2000, 3000], target: [0, 0, 0] });
    h.tickCameraAnimation(10);
    manager.tickProjectionAnimation(10);
    h.tickFollow(10);
    expect(h.camera.position.toArray()).toEqual([-1, 2, 3]);
    expect(manager.isProjectionAnimating).toBe(false);
    expect(h.followMode).toBe('off');
    manager.startFollow(makeFakeSource(new Object3D()));
    cameraSetPose.run(ctx, { position: [2000, 3000, 4000], target: [0, 0, 0] });
    h.tickFollow(10);
    expect(h.followMode).toBe('off');
    expect(h.camera.position.toArray()).toEqual([-2, 3, 4]);
  });

  it('keeps exact orthographic height through an optional flight', () => {
    const { h, ctx } = setup();
    cameraSetPose.run(ctx, { position: [1000, 2000, 3000], target: [0, 0, 0], projection: 'orthographic', orthoHeight: 800, duration: 2 });
    h.tickCameraAnimation(1);
    expect((cameraGetPose.run(ctx, {}) as any).orthoHeight).toBeCloseTo(800);
    h.tickCameraAnimation(1);
    expect(h.camera.position.toArray()).toEqual([-1, 2, 3]);
    expect((cameraGetPose.run(ctx, {}) as any).orthoHeight).toBeCloseTo(800);
  });

  it('refuses invalid arguments before touching the camera', () => {
    const { h, ctx } = setup();
    for (const bad of [{ fov: 121 }, { orthoHeight: 0 }, { position: [NaN, 0, 0] }, { duration: -1 }]) {
      expect(() => cameraSetPose.run(ctx, { position: [1000, 2000, 3000], target: [0, 0, 0], ...bad })).toThrow();
      expect(h.camera.position.toArray()).toEqual([0, 0, 5]);
    }
  });
});
