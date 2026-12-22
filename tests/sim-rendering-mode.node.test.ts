// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSimRenderingSettings, parseStoredSimRenderingSettings, setRenderingMode,
  subscribeSimRenderingSettings, type RenderingMode } from '../src/core/sim-rendering-settings-store';
import { renderingLoop } from './helpers/sim-rendering-loop';

afterEach(() => { setRenderingMode('full'); vi.unstubAllGlobals(); });

describe('rendering preference and gate', () => {
  it('defaults missing, corrupt and unknown settings to Full', () => {
    for (const raw of [null, '', '{', 'null', 'false', '{"renderingMode":"future"}', '{"renderingMode":4}']) {
      expect(parseStoredSimRenderingSettings(raw)).toEqual({ renderingMode: 'full' });
    }
    expect(parseStoredSimRenderingSettings('{"renderingMode":"off"}')).toEqual({ renderingMode: 'off' });
  });

  it('persists independently, notifies only changes, and tolerates unavailable storage', () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem });
    const listener = vi.fn();
    const off = subscribeSimRenderingSettings(listener);
    try {
      setRenderingMode('reduced'); setRenderingMode('reduced');
      expect(listener).toHaveBeenCalledOnce();
      expect(setItem).toHaveBeenCalledWith('rv-sim-rendering-settings', '{"renderingMode":"reduced"}');
      setItem.mockImplementation(() => { throw new Error('storage denied'); });
      expect(() => setRenderingMode('off')).not.toThrow();
      expect(getSimRenderingSettings().renderingMode).toBe('off');
      setRenderingMode('unknown' as RenderingMode);
      expect(getSimRenderingSettings().renderingMode).toBe('off');
    } finally { off(); }
  });

  it.each(['full', 'reduced', 'off'] as const)('%s preserves simulation steps; Reduced draws at 5 Hz, Off keeps dispatching', mode => {
    setRenderingMode(mode);
    const h = renderingLoop();
    try {
      for (let i = 0; i <= 600; i++) h.tick(i * 1000 / 60);
      expect(h.steps).toBeGreaterThanOrEqual(599);
      expect(h.steps).toBeLessThanOrEqual(600);
      expect(h.renders).toBe(mode === 'reduced' ? 51 : 601);
      if (mode === 'reduced') {
        expect(h.matrixBlocks).toBeGreaterThan(300);
        expect(h.matrixBlocks).toBeLessThanOrEqual(550);
      } else expect(h.matrixBlocks).toBe(0);
      expect(h.holds.size).toBe(mode === 'off' ? 1 : 0);
      expect(h.loop.clockStatus.renderingMode).toBe(mode);
    } finally { h.dispose(); }
  });

  it('refreshes skipped frames only if they stepped; XR/capture bypass the Reduced gate', () => {
    setRenderingMode('reduced');
    const h = renderingLoop();
    try {
      h.tick(0); h.tick(1); h.tick(2);
      expect(h.matrixBlocks).toBe(0);
      h.tick(20);
      expect(h.matrixBlocks).toBe(1);
      h.loop.shouldThrottle = () => false;
      h.tick(30); h.tick(40);
      expect(h.renders).toBe(3);
      h.loop.shouldThrottle = () => true;
      h.tick(50); h.tick(60);
      expect(h.renders).toBe(4);
    } finally { h.dispose(); }
  });

  it('releases its hold on mode change and disposal and unsubscribes', () => {
    const h = renderingLoop();
    setRenderingMode('off');
    expect([...h.holds][0].description).toBe('rendering-off');
    setRenderingMode('full'); expect(h.holds.size).toBe(0);
    setRenderingMode('off'); h.dispose(); expect(h.holds.size).toBe(0);
    setRenderingMode('full'); setRenderingMode('off'); expect(h.holds.size).toBe(0);
  });
});
