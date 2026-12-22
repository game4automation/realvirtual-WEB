// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { makeTestCameraManager, makeFakeSource } from './helpers/camera-test-harness';
import { CameraManager } from '../src/core/rv-camera-manager';
import { CameraStartPosPlugin } from '../src/plugins/camera-startpos-plugin';
import { saveStartPos } from '../src/core/hmi/camera-startpos-store';
import { cameraSetPose } from '../src/core/hmi/camera-command-impl';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';

afterEach(() => localStorage.removeItem('rv-camera-start:PoseCancellation'));
describe('setPose wins over camera navigation', () => {
  it('cancels a real CameraStartPosPlugin flight and subsequent follow updates', () => {
    const h = makeTestCameraManager(); const manager = h as unknown as CameraManager;
    const viewer = {
      currentModelUrl: '/models/PoseCancellation.glb', pendingModelUrl: '/models/PoseCancellation.glb', scene: new Scene(),
      get camera() { return h.camera; }, controls: h.controls, getPlugin: () => undefined,
      animateCameraTo: manager.animateCameraTo.bind(manager), setCameraPose: manager.setCameraPose.bind(manager),
    } as unknown as RVViewer;
    saveStartPos('PoseCancellation', { px: 10, py: 20, pz: 30, tx: 0, ty: 0, tz: 0, duration: 5 });
    new CameraStartPosPlugin().onModelLoaded({} as LoadResult, viewer);
    h.tickCameraAnimation(0.5); expect(h.isCameraAnimating).toBe(true);
    const ctx = { viewer } as CommandContext;
    const pose = { position: [1000, 2000, 3000], target: [100, 200, 300] };
    cameraSetPose.run(ctx, pose);
    for (let i = 0; i < 120; i++) h.tickCameraAnimation(0.1);
    expect(h.camera.position.toArray()).toEqual([-1, 2, 3]);
    expect(h.controls.target.toArray()).toEqual([-0.1, 0.2, 0.3]);
    const moving = new Object3D(); manager.startFollow(makeFakeSource(moving));
    cameraSetPose.run(ctx, pose);
    moving.position.set(100, 200, 300); moving.updateMatrixWorld();
    for (let i = 0; i < 120; i++) { h.tickFollow(0.1); h.tickCameraAnimation(0.1); }
    expect(h.followMode).toBe('off');
    expect(h.camera.position.toArray()).toEqual([-1, 2, 3]);
    expect(h.controls.target.toArray()).toEqual([-0.1, 0.2, 0.3]);
  });
});
