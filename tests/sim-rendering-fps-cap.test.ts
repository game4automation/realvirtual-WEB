// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Node suite: explicitly included by vitest.node.config.ts and excluded from the browser suite.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { setRenderingMode, REDUCED_FRAME_INTERVAL_S } from '../src/core/sim-rendering-settings-store';
import { renderingLoop } from './helpers/sim-rendering-loop';
import { loadVisualSettings } from '../src/core/hmi/visual-settings-store';
import { VisualSettingsController } from '../src/core/viewer/rv-viewer-visual-settings';
import type { RVViewer } from '../src/core/rv-viewer';

afterEach(() => { setRenderingMode('full'); vi.unstubAllGlobals(); });

describe('independent rendering mode and FPS cap', () => {
  it.each([true, false])('uses max of both intervals, rendering first=%s', renderingFirst => {
    const h = renderingLoop();
    const visual = new VisualSettingsController(h.viewer as unknown as RVViewer);
    try {
      if (renderingFirst) { setRenderingMode('reduced'); visual.fpsCap = 30; }
      else { visual.fpsCap = 30; setRenderingMode('reduced'); }
      expect(h.loop.minFrameInterval).toBe(1 / 30);
      expect(h.loop.effectiveFrameInterval).toBe(REDUCED_FRAME_INTERVAL_S);
      for (let i = 0; i <= 600; i++) h.tick(i * 1000 / 60);
      expect(h.renders).toBe(51);
      visual.fpsCap = 60;
      expect(h.loop.effectiveFrameInterval).toBe(REDUCED_FRAME_INTERVAL_S);
      setRenderingMode('full');
      expect(h.loop.effectiveFrameInterval).toBe(1 / 60);
      // Even an FPS limit below 5 Hz wins over Reduced.
      h.loop.minFrameInterval = 0.5; setRenderingMode('reduced');
      expect(h.loop.effectiveFrameInterval).toBe(0.5);
    } finally { h.dispose(); }
  });

  it('restores the saved FPS cap through Reduced -> Off -> Full', () => {
    const storage = new Map([['rv-visual-settings', '{"fpsCap":30}']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    });
    const h = renderingLoop();
    const visual = new VisualSettingsController(h.viewer as unknown as RVViewer);
    try {
      visual.fpsCap = loadVisualSettings().fpsCap;
      setRenderingMode('reduced'); expect(h.loop.effectiveFrameInterval).toBe(0.2);
      setRenderingMode('off'); expect(h.holds.size).toBe(1);
      expect(h.loop.minFrameInterval).toBe(1 / 30);
      setRenderingMode('full'); expect(h.holds.size).toBe(0);
      expect(h.loop.effectiveFrameInterval).toBe(1 / 30);
      expect(loadVisualSettings().fpsCap).toBe(30);
      expect(visual.fpsCap).toBe(30);
      expect(storage.get('rv-visual-settings')).toBe('{"fpsCap":30}');
      for (let i = 0; i <= 600; i++) h.tick(i * 1000 / 60);
      expect(h.renders).toBe(301);
      expect(h.steps).toBeGreaterThanOrEqual(599);
    } finally { h.dispose(); }
  });
});
