// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ADAPTIVE_QUALITY_FEATURE as ID, ADAPTIVE_QUALITY_GATE, ADAPTIVE_QUALITY_SET_COMMAND as SET,
  ADAPTIVE_QUALITY_STATUS_COMMAND as STATUS, setAdaptiveQuality,
} from '../src/core/adaptive-quality-settings-store';
import { createFrameStats } from '../src/core/engine/rv-frame-stats';
import { readSamples } from '../src/core/engine/rv-render-stats';
import { activateRenderTiming } from '../src/core/engine/rv-render-timing';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { getInstructions, hideInstruction, normalizeInstruction } from '../src/core/hmi/instruction-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureViewCommandsRegistered } from '../src/core/hmi/view-commands';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { VisualSettingsController } from '../src/core/viewer/rv-viewer-visual-settings';
import { AdaptiveQualityPlugin } from '../src/features/adaptive-quality.body';
import { defineAdaptiveQualityFeature } from '../src/features/adaptive-quality.register';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { createTestViewer } from './helpers/create-test-viewer';
import { visualTabCapableFake } from './helpers/fake-render-viewer';

const toast = () => getInstructions().find(item => item.id === ID);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] });
  vi.stubGlobal('__RV_RELEASED_GATES__', [ADAPTIVE_QUALITY_GATE]);
  ensureViewCommandsRegistered();
  setAdaptiveQuality(true);
  h = host();
});

afterEach(() => {
  h.dispose();
  commandRegistry.attachViewer(undefined);
  hideInstruction(ID);
  setAdaptiveQuality(true);
  localStorage.removeItem('rv-adaptive-quality');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Keep the real feature loader, plugin context, quality owners and timing ring.
function host() {
  const viewer = visualTabCapableFake();
  const features = new FeatureLoader(viewer);
  const core = new VisualSettingsController(viewer);
  const loop = new SimulationLoop({ setAnimationLoop() {} });
  const post = { aoMode: 'gtao', aoAvailable: true, applyAo: vi.fn() };
  let plugin!: AdaptiveQualityPlugin;
  Object.assign(viewer, {
    features, loop, _visualSettingsController: core, _visualSettings: { lightingMode: 'default' },
    _postProcessing: post, whenSceneReady: () => Promise.resolve(),
    getPlugin: (id: string) => id === ID ? plugin : undefined,
    use(instance: AdaptiveQualityPlugin) {
      plugin = instance;
      plugin.init(viewer, new PluginContextImpl(viewer, ID));
    },
  });
  defineAdaptiveQualityFeature(features);
  const frame = createFrameStats();
  function ticks(count: number, cpuMs = 40) {
    for (let i = 0; i < count; i++) {
      const timing = loop.renderTiming!;
      const start = performance.now();
      for (let j = 1; j <= 5; j++) {
        const end = start + j * 50;
        timing.begin(null);
        timing.end(end - cpuMs, end, true, frame);
      }
      vi.advanceTimersByTime(250);
    }
  }
  async function ready() {
    plugin.onModelLoaded();
    await core.loading;
    await Promise.resolve();
  }
  return {
    viewer, features, loop, core, post, ticks, ready,
    get plugin() { return plugin; },
    dispose() { plugin?.dispose(); loop.stop(); },
  };
}

let h: ReturnType<typeof host>;

async function start() {
  h.viewer.use(new AdaptiveQualityPlugin({ notified: false }));
  await h.ready();
}

it('activates on scene:ready and starts measuring on installation', async () => {
  expect(h.features.isActive(ID)).toBe(false);
  await h.features.ensureForTrigger('scene:ready');
  expect(h.features.isActive(ID)).toBe(true);
  await h.ready();
  expect(h.loop.renderTiming).not.toBeNull();
  expect(h.plugin.status()).toMatchObject({ active: true, level: 0, cpuMsP95: null });
});

it('retries an unavailable initial cursor and evaluates only samples after the successful seek', async () => {
  h.viewer.use(new AdaptiveQualityPlugin({ notified: false }));
  await h.core.loading;
  const reads = vi.spyOn(h.core.quality!, 'samples')
    .mockReturnValueOnce({ available: false })
    .mockReturnValueOnce({ available: false });
  await h.ready();
  vi.advanceTimersByTime(250);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(h.loop.renderTiming).toBeNull();
  vi.advanceTimersByTime(250);
  expect(reads.mock.calls.map(([, seq]) => seq)).toEqual(Array(3).fill(Number.MAX_SAFE_INTEGER));
  expect(h.loop.renderTiming).not.toBeNull();
  h.ticks(2);
  expect(h.plugin.status()).toMatchObject({ level: 0, cpuMsP95: 40 });
  h.ticks(8);
  expect(h.plugin.status()).toMatchObject({ level: 2, trigger: 'render-time' });
});

it('includes the internal load in the CPU time of a real main pass', async () => {
  vi.useRealTimers();
  const handle = await createTestViewer('webgl', { width: 96, height: 96, desRunner: false });
  try {
    const { viewer } = handle;
    viewer.loop.stop();
    viewer.renderFrameForCapture();
    const timing = activateRenderTiming(viewer.loop);
    const cursor = readSamples(timing, 0).lastSeq;
    vi.stubGlobal('__rvAdaptiveQualityTest', { loadMs: 40 });
    viewer.renderFrameForCapture();
    const { samples } = readSamples(timing, cursor);
    expect(samples).toHaveLength(1);
    expect(samples[0].cpuMs).toBeGreaterThanOrEqual(40);
  } finally { handle.dispose(); }
}, 30_000);

it('holds benchmark levels while disabled, releases on pause and resumes normal decisions after clearing the hook', async () => {
  const hook: { holdLevel?: number } = { holdLevel: 3 };
  vi.stubGlobal('__rvAdaptiveQualityTest', hook);
  setAdaptiveQuality(false);
  await start();
  expect(h.plugin.status()).toMatchObject({ enabled: false, active: true, level: 3, levers: ['ao:off', 'fps:15'], trigger: null });
  expect(h.loop.effectiveFrameInterval).toBe(1 / 15);
  expect(h.loop.renderTiming).toBeNull();
  h.loop.setPaused('user', true);
  h.core.refreshQuality();
  expect(h.core.entries.size).toBe(0);
  h.loop.setPaused('user', false);
  h.core.refreshQuality();
  expect(h.plugin.status().level).toBe(3);
  hook.holdLevel = 0;
  vi.advanceTimersByTime(250);
  expect(h.core.entries.size).toBe(0);
  setAdaptiveQuality(true);
  hook.holdLevel = 2;
  vi.advanceTimersByTime(3000);
  expect(h.plugin.status().level).toBe(2);
  expect(h.loop.renderTiming).toBeNull();
  expect(toast()).toBeUndefined();
  delete hook.holdLevel;
  vi.advanceTimersByTime(250);
  expect(h.core.entries.size).toBe(0);
  expect(h.plugin.status()).toMatchObject({ active: true, level: 0, cpuMsP95: null });
  h.ticks(10);
  expect(h.plugin.status()).toMatchObject({ level: 2, trigger: 'render-time' });
});

it('stops polling when a disabled benchmark releases its hold', async () => {
  const idleTimers = vi.getTimerCount();
  await start();
  const hook: { holdLevel?: number } = { holdLevel: 3 };
  vi.stubGlobal('__rvAdaptiveQualityTest', hook);
  setAdaptiveQuality(false);
  expect(h.plugin.status().level).toBe(3);
  expect(vi.getTimerCount()).toBe(idleTimers + 1);
  delete hook.holdLevel;
  vi.advanceTimersByTime(250);
  expect(h.plugin.status()).toMatchObject({ active: false, level: 0 });
  expect(h.core.entries.size).toBe(0);
  expect(vi.getTimerCount()).toBe(idleTimers);
});

it('answers a cold web_query before scene readiness and ignores a superseded load', async () => {
  const tools = new McpCommandTools(() => h.viewer);
  expect(JSON.parse(await tools.webQuery(STATUS))).toMatchObject({ ok: true, recorded: false, value: {
    available: true, enabled: true, active: false, level: 0, levers: [], cpuMsP95: null, budgetMs: 33,
  } });
  expect(h.features.isActive(ID)).toBe(true);
  h.plugin.onModelLoaded();
  h.plugin.onModelCleared();
  await h.core.loading;
  expect(h.loop.renderTiming).toBeNull();
  await h.ready();
  expect(h.plugin.status().active).toBe(true);
});

it.each(['pause', 'editor', 'rendering off', 'clear', 'disable', 'deactivate', 'dispose'])(
  'releases immediately on %s and stays released through repeated teardown', async reason => {
    await start();
    h.ticks(9);
    expect(h.plugin.status()).toMatchObject({ level: 0, cpuMsP95: 40 });
    h.ticks(1);
    expect(h.plugin.status()).toMatchObject({ level: 2, levers: ['ao:off'], trigger: 'render-time', cpuMsP95: null });
    expect(h.post.applyAo).toHaveBeenLastCalledWith(false);
    switch (reason) {
      case 'pause': h.loop.setPaused('user', true); h.core.refreshQuality(); break;
      case 'editor': h.viewer.setMode('editor'); break;
      case 'rendering off': h.loop.renderingMode = 'off'; h.core.refreshQuality(); break;
      case 'clear': h.plugin.onModelCleared(); break;
      case 'disable': setAdaptiveQuality(false); break;
      case 'deactivate': h.plugin.onDeactivate(); break;
      case 'dispose': h.plugin.dispose(); expect(toast()).toBeUndefined(); break;
    }
    expect(h.plugin.status()).toMatchObject({ active: false, level: 0, levers: [], trigger: null, cpuMsP95: null });
    expect(h.post.applyAo).toHaveBeenLastCalledWith(true);
    expect(h.core.entries.size).toBe(0);
    h.plugin.onDeactivate();
    h.plugin.dispose();
    h.plugin.dispose();
    setAdaptiveQuality(true);
    h.core.refreshQuality();
    expect(h.core.quality!.listeners.size).toBe(0);
    expect(h.plugin.status().active).toBe(false);
  },
);

it('skips frames recorded during pause, model clear and deactivation', async () => {
  await start();
  h.ticks(9);
  h.loop.setPaused('user', true);
  h.core.refreshQuality();
  expect(h.plugin.status().suspendedBy).toBe('paused');
  h.ticks(3);
  h.loop.setPaused('user', false);
  h.core.refreshQuality();
  h.ticks(1);
  expect(h.plugin.status()).toMatchObject({ level: 0, cpuMsP95: null });
  h.plugin.onModelCleared();
  h.ticks(3);
  await h.ready();
  h.ticks(1);
  expect(h.plugin.status().cpuMsP95).toBeNull();
  h.plugin.onDeactivate();
  h.ticks(3);
  h.plugin.onActivate();
  h.ticks(1);
  expect(h.plugin.status()).toMatchObject({ active: true, level: 0, cpuMsP95: null });
});

it.each(['capture', 'xr', 'strategy'] as const)('suspends the override before the first %s pass', async flag => {
  await start();
  h.ticks(10);
  const checkFrame = () => expect(h.post.applyAo).toHaveBeenLastCalledWith(true);
  const strategy = { active: false };
  Object.assign(h.viewer, { _renderStrategy: strategy });
  if (flag === 'capture') h.core.capture(1, checkFrame);
  if (flag === 'xr') h.viewer.emit('xr-session-start', undefined);
  if (flag === 'strategy') { strategy.active = true; h.core.syncStrategy(); }
  checkFrame();
  h.ticks(24);
  expect(h.plugin.status()).toMatchObject({ level: 2, suspendedBy: flag });
  if (flag === 'capture') h.core.capture(-1);
  if (flag === 'xr') h.viewer.emit('xr-session-end', undefined);
  if (flag === 'strategy') { strategy.active = false; h.core.syncStrategy(); }
  expect(h.post.applyAo).toHaveBeenLastCalledWith(false);
  h.ticks(1);
  expect(h.plugin.status()).toMatchObject({ level: 2, suspendedBy: null, cpuMsP95: null });
});

it('resets the renderBound hold on Realtime → RAF and releases ineffective contributions on rebase', async () => {
  h.core.reflectionEnabled = true;
  await start();
  const meter = h.loop.loadMeter;
  vi.spyOn(meter, 'read').mockReturnValue({ ...meter.read(), renderBound: true });
  vi.spyOn(meter, 'isFresh').mockReturnValue(true);
  h.loop.start();
  h.loop.markClockPrimaryActive(true);
  h.ticks(8, 8);
  h.loop.markClockPrimaryActive(false);
  h.ticks(10, 8);
  expect(h.plugin.status().level).toBe(0);
  h.loop.markClockPrimaryActive(true);
  h.ticks(9, 8);
  expect(h.plugin.status()).toMatchObject({ level: 1, trigger: 'render-bound', levers: ['reflection:off'] });
  h.core.reflectionEnabled = false;
  expect(h.plugin.status().level).toBe(0);
  expect(h.core.entries.size).toBe(0);
});

it('respects Reduced and a slower user cap without adding an ineffective cap', async () => {
  h.post.aoMode = 'off';
  h.loop.renderingMode = 'reduced';
  h.loop.renderingFrameInterval = 0.2;
  await start();
  h.ticks(10);
  expect(h.plugin.status().level).toBe(0);
  h.loop.renderingMode = 'full';
  h.loop.renderingFrameInterval = 0;
  h.core.refreshQuality();
  h.ticks(1);
  expect(h.loop.effectiveFrameInterval).toBe(1 / 15);
  h.loop.minFrameInterval = 0.1;
  h.core.refreshQuality();
  expect(h.plugin.status().level).toBe(0);
  expect(h.loop.effectiveFrameInterval).toBe(0.1);
});

it('shows effective levers once and dispatches only Switch off through the UI registry', async () => {
  await start();
  h.ticks(10);
  const first = toast()!;
  expect(normalizeInstruction(first)).not.toBeNull();
  expect(first).toMatchObject({
    id: ID, anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast',
    dismissible: true, autoClearAfterMs: 10_000,
    text: 'Quality lowered to keep the simulation smooth: AO off.',
  });
  const dispatch = vi.spyOn(commandRegistry, 'execute');
  expect(first.actions?.map(action => action.label)).toEqual(['Switch off']);
  const disable = first.actions![0]!;
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  await disable.onClick();
  expect(toast()?.text).toBe(`${first.text} development`);
  expect(h.plugin.status().level).toBe(2);
  vi.stubGlobal('__RV_RELEASED_GATES__', [ADAPTIVE_QUALITY_GATE]);
  await disable.onClick();
  expect(dispatch).toHaveBeenCalledWith(SET, { enabled: false }, expect.objectContaining({ origin: 'ui' }));
  expect(h.plugin.status()).toMatchObject({ enabled: false, active: false, level: 0 });
  expect(toast()).toBeUndefined();
  setAdaptiveQuality(true);
  h.ticks(10);
  expect(h.plugin.status().level).toBe(2);
  expect(toast()).toBeUndefined();
});
