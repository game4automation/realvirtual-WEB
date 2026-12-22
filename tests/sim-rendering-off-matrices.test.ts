// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Vector3, type WebGLRenderer } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { setRenderingMode } from '../src/core/sim-rendering-settings-store';

let handle: TestViewerHandle | undefined;
afterEach(() => { handle?.dispose(); handle = undefined; setRenderingMode('full'); vi.restoreAllMocks(); });

describe('world matrices without a scene pass (plan-2335)', () => {
  it.each(['off', 'reduced'] as const)('%s: a frozen sensor below a moving carrier detects the MU', async mode => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const v = handle.viewer;
    v.loop.stop();
    // Same essential sensor geometry as sim-loop-hidden: its local matrix is
    // frozen, so only the production world walk can make it follow the carrier.
    const carrier = new Object3D(), sensor = new Object3D();
    sensor.position.x = 0.2; carrier.add(sensor); v.scene.add(carrier);
    sensor.updateMatrix(); sensor.matrixAutoUpdate = false;
    v.scene.updateMatrixWorld();
    const world = new Vector3();
    let detectedAt = -1, time = 0;
    const originalStep = v.loop.onFixedUpdate;
    v.loop.onFixedUpdate = dt => {
      originalStep(dt); time += dt; carrier.position.x += dt;
      world.setFromMatrixPosition(sensor.matrixWorld);
      if (detectedAt < 0 && Math.abs(world.x - 0.5) < 0.05) detectedAt = time;
    };
    const before = vi.fn(); v.onBeforeFrame(before);
    const renderer = v.renderer as unknown as WebGLRenderer;
    const gpu = vi.spyOn(renderer, 'render');
    let tick!: (ms: number) => void;
    vi.spyOn(v.renderer, 'setAnimationLoop').mockImplementation(cb => { tick = cb as (ms: number) => void; });
    setRenderingMode(mode);
    const frame = renderer.info.render.frame;
    v.loop.start();
    for (let i = 0; i <= 60; i++) tick(i * 1000 / 60);
    v.loop.stop();
    expect(time).toBeGreaterThan(0.98);
    expect(detectedAt).toBeGreaterThan(0.2); expect(detectedAt).toBeLessThan(0.45);
    expect(sensor.matrixWorld.elements[12]).toBeCloseTo(carrier.position.x + 0.2, mode === 'off' ? 6 : 1);
    if (mode === 'off') {
      expect(gpu).not.toHaveBeenCalled();
      expect(renderer.info.render.frame).toBe(frame);
      expect(before).toHaveBeenCalledTimes(61);
    } else {
      expect(gpu).toHaveBeenCalled();
      expect(before).toHaveBeenCalledTimes(6);
    }
  });
});
