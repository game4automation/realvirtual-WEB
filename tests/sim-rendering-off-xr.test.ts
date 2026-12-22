// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebGLRenderer } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { setRenderingMode } from '../src/core/sim-rendering-settings-store';

let handle: TestViewerHandle | undefined;
afterEach(() => { handle?.dispose(); handle = undefined; setRenderingMode('full'); vi.restoreAllMocks(); });
function frame() {
  handle!.viewer.markRenderDirty();
  (handle!.viewer as unknown as { render(): void }).render();
}

describe('Rendering Off across an XR session', () => {
  it('releases only its own token during XR, draws, then reacquires the hold', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const v = handle.viewer; v.loop.stop();
    const renderer = v.renderer as unknown as WebGLRenderer;
    const xr = renderer.xr;
    const gpu = vi.spyOn(renderer, 'render').mockImplementation(() => {});
    const holds = (v as unknown as { _renderHolds: Set<symbol> })._renderHolds;
    setRenderingMode('off'); frame(); expect(gpu).not.toHaveBeenCalled();
    const foreign = v.holdRendering('another-owner');
    try {
      xr.isPresenting = true;
      xr.dispatchEvent({ type: 'sessionstart' });
      expect(holds.size).toBe(1);
      expect([...holds][0].description).toBe('another-owner');
      frame(); expect(gpu).not.toHaveBeenCalled();
      foreign(); frame(); expect(gpu).toHaveBeenCalled();
      expect(v.loop.shouldThrottle!()).toBe(false);
      gpu.mockClear();
      xr.isPresenting = false;
      xr.dispatchEvent({ type: 'sessionend' });
      expect(holds.size).toBe(1);
      expect([...holds][0].description).toBe('rendering-off');
      frame(); expect(gpu).not.toHaveBeenCalled();
      expect(v.loop.shouldThrottle!()).toBe(true);
      setRenderingMode('full'); frame(); expect(gpu).toHaveBeenCalled();
    } finally { xr.isPresenting = false; foreign(); }
  });

  it('a preference change during XR controls the post-session hold', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const v = handle.viewer; v.loop.stop();
    setRenderingMode('off');
    v.emit('xr-session-start', undefined);
    setRenderingMode('reduced');
    v.emit('xr-session-end', undefined);
    expect((v as unknown as { _renderHolds: Set<symbol> })._renderHolds.size).toBe(0);
    expect(v.loop.effectiveFrameInterval).toBe(0.2);
    setRenderingMode('off');
    handle.dispose();
    expect((v as unknown as { _renderHolds: Set<symbol> })._renderHolds.size).toBe(0);
    setRenderingMode('full'); setRenderingMode('off');
    expect((v as unknown as { _renderHolds: Set<symbol> })._renderHolds.size).toBe(0);
  });
});
