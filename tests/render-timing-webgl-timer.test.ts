// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { readSamples } from '../src/core/engine/rv-render-stats';
import { activateRenderTiming } from '../src/core/engine/rv-render-timing';
import type { WebGLRenderer } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';

let handle: TestViewerHandle | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  handle?.dispose();
  handle = undefined;
});

it('skips timing on inactive frames and detaches on loop stop', async () => {
  handle = await createTestViewer('webgl', { width: 96, height: 96 });
  const { viewer } = handle;
  viewer.loop.stop();
  const gl = (viewer.renderer as unknown as WebGLRenderer).getContext() as WebGL2RenderingContext;
  const extension = vi.spyOn(gl, 'getExtension');
  const queries = vi.spyOn(gl, 'createQuery');
  expect(viewer.loop.renderTiming).toBeNull();
  viewer.renderFrameForCapture();
  expect(extension).not.toHaveBeenCalledWith('EXT_disjoint_timer_query_webgl2');
  expect(queries).not.toHaveBeenCalled();
  const timing = activateRenderTiming(viewer.loop);
  const begin = vi.spyOn(timing, 'begin');
  const end = vi.spyOn(timing, 'end');
  viewer.renderFrameForCapture();
  viewer.loop.stop();
  expect(viewer.loop.renderTiming).toBeNull();
  viewer.renderFrameForCapture();
  expect(begin).toHaveBeenCalledTimes(1);
  expect(end).toHaveBeenCalledTimes(1);
  expect(timing.readRing().seq).toBe(1);
}, 30_000);

it('collects an asynchronous WebGL2 elapsed time from a real viewer submission', async (ctx) => {
  handle = await createTestViewer('webgl', { width: 96, height: 96 });
  const { viewer } = handle;
  viewer.loop.stop();
  const gl = (viewer.renderer as unknown as WebGLRenderer).getContext() as WebGL2RenderingContext;
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) return ctx.skip('This browser does not expose EXT_disjoint_timer_query_webgl2');
  const timing = activateRenderTiming(viewer.loop);
  const cursor = readSamples(timing, 0).lastSeq;
  const begin = vi.spyOn(gl, 'beginQuery');
  const end = vi.spyOn(gl, 'endQuery');
  viewer.renderFrameForCapture();
  expect(begin).toHaveBeenCalledTimes(1);
  expect(begin.mock.calls[0][0]).toBe(ext.TIME_ELAPSED_EXT);
  expect(end).toHaveBeenCalledExactlyOnceWith(ext.TIME_ELAPSED_EXT);
  gl.flush();
  await vi.waitFor(() => {
    const { samples } = readSamples(timing, cursor);
    expect(samples).toHaveLength(1);
    expect(samples[0].gpuMs).toBeGreaterThanOrEqual(0);
  }, { timeout: 5000 });
  expect(timing.readRing().gpuTimer).toBe('EXT_disjoint_timer_query_webgl2');
}, 30_000);

it('discards the internal strategy fallback even though its mono render succeeds', async () => {
  handle = await createTestViewer('webgl');
  const { viewer } = handle;
  viewer.loop.stop();
  const timing = activateRenderTiming(viewer.loop);
  const cursor = readSamples(timing, 0).lastSeq;
  const failure = new Error('test strategy failure');
  const onFailed = vi.fn();
  expect(viewer.setRenderStrategy({ active: true, renderFrame() { throw failure; }, onFailed })).toBe(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const render = vi.spyOn(viewer.renderer, 'render');
  viewer.markRenderDirty();
  (viewer as unknown as { render(): void }).render();
  expect(onFailed).toHaveBeenCalledWith(failure);
  expect(render).toHaveBeenCalled();
  expect(viewer.renderStrategy).toBeNull();
  expect(readSamples(timing, cursor).samples).toHaveLength(0);
  viewer.renderFrameForCapture();
  expect(readSamples(timing, cursor).samples).toHaveLength(1);
}, 30_000);
