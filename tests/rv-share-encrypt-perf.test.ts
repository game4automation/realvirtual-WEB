// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Opt-in browser measurement, PowerShell from WebViewer W:
 * $env:RV_SHARE_PERF='1'; $env:VITE_RV_SHARE_PERF=$env:RV_SHARE_PERF; npm test -- tests/rv-share-encrypt-perf.test.ts
 * VITE_ exposes the explicit opt-in to the browser without a config change.
 * Clear both variables after the run. No measurement runs in the default suite.
 */
import { describe, expect, it } from 'vitest';
import { encryptShareGlb, envelopeSizeFor } from '../src/core/share/rv-share-encrypt';

describe.skipIf(import.meta.env.VITE_RV_SHARE_PERF !== '1')('200 MiB share encryption performance', () => {
  it('reports progress and keeps browser frames below 500 ms', async () => {
    const plain = new ArrayBuffer(200 * 1024 * 1024);
    let events = 0;
    let last = performance.now();
    let maxPause = 0;
    let frames = 0;
    let frameId = 0;
    const heartbeat = (now: number) => {
      maxPause = Math.max(maxPause, now - last); last = now; frames++;
      frameId = requestAnimationFrame(heartbeat);
    };
    frameId = requestAnimationFrame(heartbeat);
    const start = performance.now();
    try {
      const result = await encryptShareGlb(plain, { onProgress: () => { events++; } });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      console.log('[share encryption perf]', { bytes: plain.byteLength, elapsedMs: performance.now() - start, events, frames, maxPauseMs: maxPause });
      expect(result.envelope.byteLength).toBe(envelopeSizeFor(plain.byteLength));
      expect(events).toBeGreaterThan(10);
      expect(frames).toBeGreaterThan(0);
      expect(maxPause).toBeLessThanOrEqual(500);
    } finally { cancelAnimationFrame(frameId); }
  }, 120_000);
});
