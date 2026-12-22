// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { SimClockSegment } from '../src/plugins/sim-controller/SimControllerToolbar';
import type { RVViewer } from '../src/core/rv-viewer';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { createFrameStats } from '../src/core/engine/rv-frame-stats';
import { buildMultiDispatcher } from '../src/core/engine/rv-mcp-tools';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { McpBridgePlugin } from '../src/plugins/mcp-bridge-plugin';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { formatRenderTime, readRenderTime } from '../src/plugins/sim-controller/render-time';

afterEach(() => commandRegistry.attachViewer(undefined));

it('exposes the same live timings through web_query and detailed web_status without Realtime', async () => {
  const loop = new SimulationLoop();
  const viewer = {
    loop, modes: { activeMode: 'hmi' }, drives: [], scene: { traverse() {} },
    transportManager: { sensors: [], mus: [] }, emit() {}, on: () => () => {},
  } as unknown as RVViewer;
  ensureSimCommandsRegistered();
  commandRegistry.attachViewer(viewer);
  const query = new McpCommandTools(() => viewer);
  const clock = async () => JSON.parse(await query.webQuery('sim.clockStatus'));
  // Use the bridge dispatcher and its real decorators with an in-memory transport.
  const plugin = new McpBridgePlugin();
  const sent: string[] = [];
  const bridge = plugin as unknown as {
    viewer: RVViewer;
    _aiEnabled: boolean;
    _dispatcher: ReturnType<typeof buildMultiDispatcher>;
    _ws: { readyState: number; send(data: string): void; close(): void };
    _handleMessage(data: string): Promise<void>;
  };
  bridge.viewer = viewer;
  bridge._aiEnabled = true;
  bridge._dispatcher = buildMultiDispatcher(plugin.mcpToolInstances);
  bridge._ws = { readyState: 1, send(data) { sent.push(data); }, close() {} };
  let id = 0;
  async function status(detail?: string) {
    await bridge._handleMessage(JSON.stringify({ type: 'call', id: ++id, tool: 'web_status', arguments: { detail } }));
    const response = JSON.parse(sent.shift()!);
    expect(response.error).toBeUndefined();
    return JSON.parse(response.result);
  }
  expect(loop.clockStatus.clockPrimary).toBe(false);
  const basic = await status();
  expect(basic.detail).toBe('basic');
  expect(basic).not.toHaveProperty('render');
  expect(basic).not.toHaveProperty('simClock');
  expect(loop.renderTiming).toBeNull();
  for (const detail of ['render', 'full']) {
    const first = await status(detail);
    expect(first.render.timing).toEqual({ active: false });
    expect(first.simClock.render).toEqual(first.render.timing);
    expect(loop.renderTiming).toBeTruthy();
    loop.stop();
    expect(loop.renderTiming).toBeNull();
  }
  expect(await clock()).toMatchObject({ ok: true, value: { clockPrimary: false, render: { active: false } } });
  const timing = loop.renderTiming!;
  const reads = vi.spyOn(timing, 'readRing');
  await status();
  expect(loop.clockStatus.clockPrimary).toBe(false);
  expect(reads).not.toHaveBeenCalled();
  expect((await status('render')).render.timing).toEqual({ active: false });
  expect(reads).toHaveBeenCalledTimes(1);
  reads.mockRestore();

  const stats = createFrameStats();
  const now = performance.now();
  for (let i = 1; i <= 9; i++) timing.end(now - i, now, true, stats);
  expect((await clock()).value.render).toMatchObject({ cpuSamples: 9, cpuMsP50: null, cpuMsP95: null });
  timing.end(now - 10, now, true, stats);
  const { value } = await clock();
  expect(value.render).toEqual({ cpuSamples: 10, cpuMsP50: 5, cpuMsP95: 10, gpuSamples: 0,
    gpuMsP95: null, gpuTimer: 'unavailable', windowS: 2 });
  for (const detail of ['render', 'full']) {
    const response = await status(detail);
    expect(response.render.timing).toEqual(value.render);
    expect(response.simClock.render).toEqual(value.render);
  }
  expect(readRenderTime(loop)).toBe('10.0 ms (10 frames)');
  expect(formatRenderTime({ ...value.render, gpuMsP95: 3.25 })).toContain('GPU 3.3 ms');
  expect(formatRenderTime({ ...value.render, cpuMsP95: null })).toBeNull();
  loop.stop();
}, 30_000);

it('only starts measuring for an open tooltip with fresh load data', async () => {
  const loop = new SimulationLoop();
  let active = false;
  const viewer = {
    loop, simTime: 0,
    get simLoad() {
      return { active, sampleAtMs: performance.now(), severity: 'ok', loopPace: 1, paceRatio: 1,
        realtimeFactor: 1, speed: 1, tickLoadPct: 5, meanStepMs: 1, fixedStepMs: 20,
        lostSeconds: 0, simSec: 1, wallSec: 1, requestedSec: 1 };
    },
  } as unknown as RVViewer;
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const clock = render(createElement(SimClockSegment, { viewer }));
  try {
    expect(loop.renderTiming).toBeNull();
    fireEvent.mouseOver(clock.getByTestId('sim-clock'));
    await clock.findByRole('tooltip');
    expect(loop.renderTiming).toBeNull();
    active = true;
    await waitFor(() => expect(loop.renderTiming).toBeTruthy(), { timeout: 3000 });
    const stats = createFrameStats();
    const now = performance.now();
    for (let i = 0; i < 10; i++) loop.renderTiming!.end(now - 2, now, true, stats);
    expect(await clock.findByText('2.0 ms (10 frames)', {}, { timeout: 2000 })).toBeTruthy();
  } finally {
    clock.unmount();
    hidden.mockRestore();
    loop.stop();
  }
}, 10_000);

it('renews timing on tooltip reads and expires after the last poll', () => {
  vi.useFakeTimers();
  const loop = new SimulationLoop();
  try {
    expect(readRenderTime(loop)).toBeNull();
    const timing = loop.renderTiming!;
    vi.advanceTimersByTime(9000);
    const stats = createFrameStats();
    const now = performance.now();
    for (let i = 0; i < 10; i++) timing.end(now - 2, now, true, stats);
    expect(readRenderTime(loop)).toBe('2.0 ms (10 frames)');
    vi.advanceTimersByTime(1000);
    expect(loop.renderTiming).toBe(timing);
    vi.advanceTimersByTime(9000);
    expect(loop.renderTiming).toBeNull();
  } finally {
    loop.stop();
    vi.useRealTimers();
  }
});
