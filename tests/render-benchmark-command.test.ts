// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Scene } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered, createSimCommandDescriptors } from '../src/plugins/sim-controller/sim-commands';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

const id = 'sim.renderBenchmark';
let handle: TestViewerHandle;
beforeEach(async () => {
  handle = await createTestViewer('webgl', { width: 160, height: 120 });
  ensureSimCommandsRegistered();
  commandRegistry.attachViewer(handle.viewer);
}, 30_000);
afterEach(() => {
  vi.restoreAllMocks();
  commandRegistry.attachViewer(undefined);
  handle?.dispose();
});

function request(args: Record<string, unknown> = {}) {
  return commandRegistry.execute(id, args, { viewer: handle.viewer, origin: 'mcp' });
}

it('validates whole seconds on the read-only, non-macro command and refuses recording and XR', async () => {
  expect(createSimCommandDescriptors().find(d => d.id === id)).toMatchObject({
    readOnly: true, macro: false, scope: 'none', argsSchema: { durationS: 'number' },
  });
  for (const durationS of [null, 9, 10.1, 121, '60', NaN]) {
    expect(await request({ durationS })).toMatchObject({ ok: false, reason: expect.stringContaining('durationS') });
  }
  const viewer = handle.viewer;
  const capture = vi.spyOn(viewer, 'isCapturing', 'get').mockReturnValue(true);
  expect(await request()).toMatchObject({ ok: false, reason: expect.stringMatching(/recording/i) });
  capture.mockRestore();
  const xr = viewer.renderer.xr;
  const before = xr.isPresenting;
  try {
    xr.isPresenting = true;
    expect(await request({ durationS: 120 })).toMatchObject({ ok: false, reason: expect.stringContaining('XR') });
  } finally {
    xr.isPresenting = before;
  }
  expect(viewer.loop.renderTiming).toBeNull();
});

it.each(['pause', 'model', 'context'])('aborts on %s and returns no partial statistics', async (cause) => {
  const { viewer } = handle;
  expect(viewer.loop.renderTiming).toBeNull();
  const pending = request();
  await vi.waitFor(() => expect(viewer.loop.renderTiming?.benchmark).toBeTruthy());
  const timing = viewer.loop.renderTiming!;
  expect(await request()).toMatchObject({ ok: false, reason: expect.stringMatching(/already running/i) });
  viewer.renderFrameForCapture();
  if (cause === 'pause') viewer.setSimulationPaused('benchmark-test', true);
  if (cause === 'model') viewer.emit('model-cleared', undefined);
  if (cause === 'context') viewer.emit('renderer-context-lost', undefined);
  const result = await pending;
  expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(new RegExp(cause, 'i')) });
  expect(result).not.toHaveProperty('value');
  expect(timing.benchmark).toBeNull();
}, 15_000);

it('benchmarks a test model for ten seconds via web_query and returns pass means and environment', async () => {
  const { viewer } = handle;
  const scene = new Scene();
  const box = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
  scene.add(box);
  const data = await new GLTFExporter().parseAsync(scene, { binary: true }) as ArrayBuffer;
  box.geometry.dispose();
  box.material.dispose();
  await viewer.loadModel('render-benchmark.glb', { data });
  await viewer.whenSceneReady();
  const tools = new McpCommandTools(() => viewer);
  const start = performance.now();
  // A static box otherwise renders on demand only.
  const timer = setInterval(() => viewer.renderFrameForCapture(), 100);
  try {
    const response = JSON.parse(await tools.webQuery(id, JSON.stringify({ durationS: 10 })));
    expect(performance.now() - start).toBeGreaterThanOrEqual(9900);
    expect(response.ok).toBe(true);
    expect(viewer.loop.renderTiming).toBeNull();
    const { frames, cpuMs, gpuMs, passes, env, invalidSamples } = response.value;
    expect(frames).toBeGreaterThan(1);
    expect(invalidSamples).toBe(0);
    expect(cpuMs.samples).toBe(frames);
    expect(cpuMs.max).toBeGreaterThanOrEqual(cpuMs.p95);
    expect(cpuMs.p95).toBeGreaterThanOrEqual(cpuMs.p50);
    expect(gpuMs.samples).toBeLessThanOrEqual(frames);
    expect(Object.keys(passes).sort()).toEqual(['ao', 'main', 'mirror', 'outline', 'post', 'shadow']);
    expect(passes.main.calls).toBeGreaterThan(0);
    expect(passes.main.tris).toBeGreaterThanOrEqual(12);
    expect(env).toMatchObject({ backend: 'webgl2', dpr: viewer.renderer.getPixelRatio(),
      canvas: [viewer.renderer.domElement.width, viewer.renderer.domElement.height],
      simRunning: expect.any(Boolean), performanceLevel: expect.any(String) });
    expect(env).toHaveProperty('gpu');
    expect(env).toHaveProperty('preset');
  } finally {
    clearInterval(timer);
  }
}, 35_000);
