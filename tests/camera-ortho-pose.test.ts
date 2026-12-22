// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { OrthographicCamera } from 'three';
import { makeTestCameraManager } from './helpers/camera-test-harness';
import { CameraManager } from '../src/core/rv-camera-manager';
import { cameraGetPose, cameraSetPose } from '../src/core/hmi/camera-command-impl';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';

describe('orthographic pose snapshot', () => {
  it('reads zoom without mutating controls, transforms or projection and restores visible height', () => {
    const h = makeTestCameraManager(); const manager = h as unknown as CameraManager;
    const viewer = { get camera() { return h.camera; }, controls: h.controls,
      get projection() { return manager.projection; }, get fov() { return manager.fov; },
      getPlugin: () => undefined, setCameraPose: manager.setCameraPose.bind(manager) };
    const ctx = { viewer } as unknown as CommandContext;
    cameraSetPose.run(ctx, { position: [1200, 2400, 3600], target: [100, 200, 300], projection: 'orthographic', orthoHeight: 4000 });
    const cam = h.camera as OrthographicCamera;
    cam.zoom *= 2.5; cam.updateProjectionMatrix();
    const snapshot = () => ({ position: cam.position.toArray(), quaternion: cam.quaternion.toArray(), target: h.controls.target.toArray(), zoom: cam.zoom, matrix: cam.projectionMatrix.toArray(), top: cam.top, bottom: cam.bottom });
    const before = snapshot(); const update = vi.spyOn(h.controls, 'update');
    const pose = cameraGetPose.run(ctx, {}) as { orthoHeight: number; position: number[]; target: number[] };
    expect(pose.orthoHeight).toBeCloseTo(1600);
    expect(snapshot()).toEqual(before); expect(update).not.toHaveBeenCalled();
    cameraSetPose.run(ctx, pose);
    expect((cam.top - cam.bottom) / cam.zoom * 1000).toBeCloseTo(1600);
    expect(cam.position.toArray()).toEqual(before.position);
    update.mockRestore();
  });
});
