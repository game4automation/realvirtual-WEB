// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { WebGLRenderer } from 'three';
import type { CommandImpl } from '../../core/hmi/rv-command-registry';
import { listPresets, matchPreset } from '../../core/hmi/visual-presets';
import { isRecordingMode } from '../../core/recording-mode';
import { readSimRealtimeClockStatus } from '../../core/engine/rv-sim-realtime';
import { runBenchmark } from '../../core/engine/rv-render-benchmark';
import { activateRenderTiming } from '../../core/engine/rv-render-timing';

export const renderBenchmarkImpl: CommandImpl<{ durationS?: number }, unknown> = {
  enabled({ viewer }, args) {
    const duration = args?.durationS;
    if (duration !== undefined && (!Number.isInteger(duration) || duration < 10 || duration > 120)) {
      return { reason: 'durationS must be a whole number from 10 to 120' };
    }
    if (viewer.isCapturing || isRecordingMode()) return { reason: 'Cannot benchmark during recording' };
    if (viewer.renderer.xr?.isPresenting) return { reason: 'Cannot benchmark during XR' };
    if (viewer.loop.renderTiming?.benchmark) return { reason: 'Render benchmark already running' };
    return true;
  },
  async run({ viewer, signal }, args) {
    const { loop, renderer } = viewer;
    const timing = activateRenderTiming(loop);
    const gl = viewer.isWebGPU ? null : (renderer as unknown as WebGLRenderer).getContext();
    const debugInfo = gl?.getExtension('WEBGL_debug_renderer_info');
    const env = {
      backend: viewer.isWebGPU ? viewer.rendererKind : 'webgl2',
      gpu: gl && debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) as string : null,
      dpr: renderer.getPixelRatio(), canvas: [renderer.domElement.width, renderer.domElement.height],
      preset: matchPreset(listPresets()), simRunning: loop.isRunning && !loop.isPaused && loop.integrationEnabled,
      performanceLevel: readSimRealtimeClockStatus(loop).level,
    };
    const modelChanged = () => timing.benchmark?.cancel('Model changed');
    const offClear = viewer.on('model-cleared', modelChanged);
    const offLoad = viewer.on('model-loaded', modelChanged);
    const offLost = viewer.on('renderer-context-lost', () => timing.benchmark?.cancel('Graphics context lost'));
    const abort = () => timing.benchmark?.cancel('Render benchmark cancelled');
    signal?.addEventListener('abort', abort);
    try {
      if (gl?.isContextLost()) throw new Error('Graphics context lost');
      if (signal?.aborted) throw new Error('Render benchmark cancelled');
      const result = await runBenchmark(timing, args?.durationS ?? 60);
      return { ...result, env };
    } finally {
      offClear();
      offLoad();
      offLost();
      signal?.removeEventListener('abort', abort);
    }
  },
};
