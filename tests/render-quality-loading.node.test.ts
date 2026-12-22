// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { createSeamHost } from './helpers/seam-harness';
import { VisualSettingsController } from '../src/core/viewer/rv-viewer-visual-settings';
import { CaptureController } from '../src/core/viewer/rv-viewer-capture';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { activateRenderTiming } from '../src/core/engine/rv-render-timing';
import type { PluginRenderQualityFacade } from '../src/core/rv-plugin-facades';

afterEach(() => {
  vi.doUnmock('../src/core/viewer/rv-render-quality-overrides');
});

it('keeps idle contexts, Wireframe, capture and direct timing reads independent of the import', async () => {
  const imported = vi.fn();
  vi.doMock('../src/core/viewer/rv-render-quality-overrides', async importOriginal => {
    imported();
    return importOriginal<typeof import('../src/core/viewer/rv-render-quality-overrides')>();
  });
  const host = createSeamHost();
  try {
    const v = host.viewer;
    const core = new VisualSettingsController(v);
    const applyAo = vi.fn();
    const mirror = { mesh: { visible: false }, setStrength() {}, setBlur() {} };
    Object.assign(host.internals, {
      _visualSettingsController: core,
      _visualSettings: { lightingMode: 'default' },
      _postProcessing: { aoMode: 'gtao', aoAvailable: true, applyAo },
      _groundReflector: mirror,
      _toon: { setSuppressed() {} },
      highlighter: { setWireframeMode() {} },
      selectionManager: { refreshHighlight() {} },
      raycastManager: null,
      loop: new SimulationLoop({ setAnimationLoop() {} }),
    });
    let plugin!: PluginRenderQualityFacade;
    host.install('idle', (_, ctx) => { plugin = ctx.renderQuality; });
    expect(plugin.readSamples(0)).toEqual({ available: false });
    expect(plugin.state.current().capture).toBe(false);
    core.batch(() => { v.reflectionEnabled = true; });
    expect(mirror.mesh.visible).toBe(true);
    host.internals.modes = { activeMode: 'editor' };
    v.wireframe = true;
    expect(applyAo).toHaveBeenLastCalledWith(false);
    expect(mirror.mesh.visible).toBe(false);
    core.capture(1);
    expect(plugin.state.current().capture).toBe(true);
    core.syncStrategy(true);
    core.capture(-1);
    expect(plugin.effectiveWithoutMe()).toMatchObject({ reflection: false, ao: false });
    v.wireframe = false;
    expect(applyAo).toHaveBeenLastCalledWith(true);
    expect(mirror.mesh.visible).toBe(true);
    await vi.dynamicImportSettled();
    expect(core.loading).toBeUndefined();
    expect(imported).not.toHaveBeenCalled();

    const timing = activateRenderTiming(v.loop);
    try {
      expect(plugin.readSamples(0)).toEqual({ available: false });
    } finally { timing.dispose(); }
    await vi.dynamicImportSettled();
    expect(core.loading).toBeUndefined();
    expect(imported).not.toHaveBeenCalled();
  } finally { host.dispose(); }
});

function setup() {
  const host = createSeamHost();
  const core = new VisualSettingsController(host.viewer);
  Object.assign(host.internals, {
    _visualSettingsController: core,
    _visualSettings: { lightingMode: 'default' },
    _postProcessing: { aoMode: 'gtao', aoAvailable: true, applyAo: vi.fn() },
    loop: new SimulationLoop({ setAnimationLoop() {} }),
  });
  host.viewer.reflectionEnabled = true;
  const owner = (id: string) => {
    let quality!: PluginRenderQualityFacade;
    host.install(id, (_, ctx) => { quality = ctx.renderQuality; });
    return quality;
  };
  return { host, core, owner };
}

it.each(['set', 'release', 'effective', 'state', 'mirror'])('starts loading on first %s call', async first => {
  const { host, core, owner } = setup();
  try {
    const q = owner('first');
    expect(core.loading).toBeUndefined();
    switch (first) {
      case 'set': q.set({}); break;
      case 'release': q.release(); break;
      case 'effective': q.onEffectiveChange(vi.fn())(); break;
      case 'state': q.state.onChange(vi.fn())(); break;
      case 'mirror': q.reportMirror(false); break;
    }
    expect(core.loading).toBeDefined();
    await core.loading;
    expect(core.quality).toBeDefined();
  } finally { host.dispose(); }
});

it('shares one import and replays replacements, releases, reports and listeners before one application', async () => {
  const imported = vi.fn();
  vi.doMock('../src/core/viewer/rv-render-quality-overrides', async importOriginal => {
    imported();
    return importOriginal<typeof import('../src/core/viewer/rv-render-quality-overrides')>();
  });
  const { host, core, owner } = setup();
  try {
    const a = owner('a'), b = owner('b'), observer = owner('observer');
    const order: string[] = [];
    const apply = vi.spyOn(core, 'applyQuality').mockImplementation(() => { order.push('apply'); });
    const replace = vi.spyOn(core.entries, 'replace');
    observer.state.onChange(() => order.push(observer.state.current().mirror));
    const first = core.loading;
    expect(first).toBeDefined();
    a.set({ ao: false });
    b.reportMirror(true);
    a.release();
    observer.onEffectiveChange(() => order.push('first'));
    b.set({ reflection: false });
    b.reportMirror(false);
    const value = { frameIntervalS: 0.2 };
    a.set(value);
    value.frameIntervalS = 2;
    b.release();
    observer.onEffectiveChange(() => order.push('second'));
    b.reportMirror(true);
    expect(core.loading).toBe(first);
    expect(replace).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    expect(observer.state.current().mirror).toBe('none');
    expect(host.viewer.loop.effectiveFrameInterval).toBe(0);
    await first;
    expect(imported).toHaveBeenCalledOnce();
    expect(core.pendingQuality.size).toBe(0);
    expect(replace.mock.calls.map(([, value]) => value)).toEqual([
      { ao: false }, {}, { reflection: false }, { frameIntervalS: 0.2 }, {},
    ]);
    expect(order).toEqual(['apply', 'first', 'second', 'environment']);
    expect(apply).toHaveBeenCalledWith(true, true);
    expect(observer.effectiveWithoutMe()).toEqual({ reflection: true, ao: true, frameIntervalS: 0.2 });
    expect(host.viewer.loop.effectiveFrameInterval).toBe(0.2);
  } finally { host.dispose(); }
});

it('does not retry or log per frame after a rejected import', async () => {
  const attempt = vi.fn(() => { throw new Error('offline'); });
  vi.doMock('../src/core/viewer/rv-render-quality-overrides', attempt);
  const { host, core, owner } = setup();
  try {
    const writer = owner('writer');
    owner('observer').onEffectiveChange(vi.fn());
    writer.set({ ao: false });
    await core.loading;
    for (let frame = 0; frame < 10; frame++) {
      core.syncStrategy();
      core.syncStrategy(false);
      expect(core.loading).toBeUndefined();
    }
    // A mirror sync would itself call the facade and retry the failed import.
    core.syncMirror = () => writer.reportMirror(false);
    core.capture(1);
    core.capture(-1);
    expect(core.loading).toBeUndefined();
    const failures = () => host.errors.filter(args => String(args[0]).includes('load failed'));
    expect(attempt).toHaveBeenCalledOnce();
    expect(failures()).toHaveLength(1);
    expect(core.loading).toBeUndefined();
    writer.set({ ao: false });
    expect(core.loading).toBeDefined();
    await core.loading;
    expect(failures()).toHaveLength(1);
    vi.doUnmock('../src/core/viewer/rv-render-quality-overrides');
    writer.reportMirror(false);
    await core.loading;
    expect(core.quality).toBeDefined();
  } finally { host.dispose(); }
});

it.each(['effective', 'state'])('defers video and still requests from a %s listener before importing the engine', async kind => {
  const started = vi.fn();
  const imported = vi.fn(() => ({ recordVideo: started, captureStill: started }));
  vi.doMock('../src/core/engine/rv-video-capture', imported);
  const { host, core, owner } = setup();
  try {
    const v = host.viewer;
    host.internals._captureController = new CaptureController(v);
    const observer = owner('observer');
    const requests = [() => v.recordVideo({ seconds: 1 }), () => v.captureStill({ width: 120, height: 80 })];
    // Both requests share a viewer lock and dynamically import the same mocked engine.
    const retry = async () => {
      for (const request of requests) await request();
    };
    const errors: unknown[] = [];
    let deferred: Promise<void> | undefined;
    const listener = () => {
      off();
      for (const request of requests) {
        try { request(); } catch (error) { errors.push(error); }
      }
      deferred = new Promise<void>(resolve => queueMicrotask(() => resolve(retry())));
    };
    const trigger = owner('trigger');
    trigger.set({ ao: false });
    await core.loading;
    const off = kind === 'effective' ? observer.onEffectiveChange(listener) : observer.state.onChange(listener);
    trigger.reportMirror(true);
    expect(errors).toHaveLength(2);
    for (const error of errors) expect(String(error)).toMatch(/queueMicrotask/);
    expect(core.captures).toBe(0);
    expect(imported).not.toHaveBeenCalled();
    await deferred;
    expect(imported).toHaveBeenCalledOnce();
    expect(started).toHaveBeenCalledTimes(2);
    expect(started).toHaveBeenNthCalledWith(1, v, { seconds: 1 });
    expect(started).toHaveBeenNthCalledWith(2, v, { width: 120, height: 80 });
  } finally {
    vi.doUnmock('../src/core/engine/rv-video-capture');
    host.dispose();
  }
});

it('captures user values synchronously before installation, including inside a settings batch', async () => {
  const { host, core, owner } = setup();
  try {
    const v = host.viewer, observer = owner('observer');
    const seen: boolean[] = [], passes: boolean[] = [];
    Object.assign(host.internals, {
      _captureController: new CaptureController(v),
      _renderBackends: { shouldRenderThree: () => true },
      render: () => passes.push(observer.effectiveWithoutMe().ao),
    });
    expect(v.renderFrameForCapture()).toBe(true);
    expect(core.loading).toBeUndefined();
    observer.state.onChange(() => seen.push(observer.state.current().capture));
    owner('writer').set({ ao: false });
    const pending = core.loading;
    core.batch(() => { v.renderFrameForCapture(); });
    expect(core.loading).toBe(pending);
    expect(passes).toEqual([true, true]);
    expect(v['_postProcessing'].applyAo).toHaveBeenLastCalledWith(true);
    expect(seen).toEqual([]);
    await pending;
    expect(seen).toEqual([false]);
    expect(v['_postProcessing'].applyAo).toHaveBeenLastCalledWith(false);
    v.renderFrameForCapture();
    expect(passes).toEqual([true, true, false]);
    expect(seen).toEqual([false, true, false]);
  } finally { host.dispose(); }
});

it.each([true, false])('reads strategy activity at installation (active = %s)', async active => {
  const { host, core, owner } = setup();
  try {
    const strategy = { active: false };
    host.internals._renderStrategy = strategy;
    const reader = owner('reader'), changed = vi.fn();
    core.syncStrategy();
    strategy.active = true;
    owner('writer').set({ ao: false, frameIntervalS: 1 }, { suspendDuring: ['strategy'] });
    reader.onEffectiveChange(changed);
    strategy.active = active;
    core.syncStrategy(active);
    expect(reader.effectiveWithoutMe().ao).toBe(true);
    expect(host.viewer.loop.effectiveFrameInterval).toBe(0);
    await core.loading;
    expect(host.viewer['_postProcessing'].applyAo).toHaveBeenLastCalledWith(active);
    expect(host.viewer.loop.effectiveFrameInterval).toBe(active ? 0 : 1);
    expect(changed).toHaveBeenCalledTimes(active ? 0 : 1);
    strategy.active = !active;
    core.syncStrategy();
    expect(host.viewer['_postProcessing'].applyAo).toHaveBeenLastCalledWith(!active);
  } finally { host.dispose(); }
});

it('excludes the activating owner and delivers foreign changes at installation', async () => {
  const { host, core, owner } = setup();
  try {
    const writer = owner('writer'), other = owner('other');
    const own = vi.fn(), foreign = vi.fn();
    writer.onEffectiveChange(own);
    other.onEffectiveChange(foreign);
    writer.set({ ao: false });
    await core.loading;
    expect(own).not.toHaveBeenCalled();
    expect(foreign).toHaveBeenCalledOnce();
    other.set({ reflection: false });
    expect(own).toHaveBeenCalledOnce();
  } finally { host.dispose(); }
});

it('retains live registrations through import rejection and retries an identical set', async () => {
  vi.doMock('../src/core/viewer/rv-render-quality-overrides', () => { throw new Error('offline'); });
  const { host, core, owner } = setup();
  try {
    const a = owner('writer'), b = owner('consumer'), removed = owner('removed');
    const changed = vi.fn(), state = vi.fn(), cancelled = vi.fn();
    b.onEffectiveChange(changed);
    b.state.onChange(state);
    b.reportMirror(true);
    const off = b.onEffectiveChange(cancelled);
    const offState = b.state.onChange(cancelled);
    removed.set({ reflection: false });
    removed.reportMirror(true);
    removed.state.onChange(cancelled);
    a.set({ ao: false });
    await core.loading;
    expect(host.errors.some(args => String(args[0]).includes('load failed'))).toBe(true);
    expect(core.quality).toBeUndefined();
    expect(b.effectiveWithoutMe().ao).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
    off();
    offState();
    host.remove('removed');
    expect(core.loading).toBeUndefined();
    vi.doUnmock('../src/core/viewer/rv-render-quality-overrides');
    a.set({ ao: false });
    await core.loading;
    expect(core.quality).toBeDefined();
    expect(a.state.current().mirror).toBe('environment');
    expect(b.effectiveWithoutMe()).toMatchObject({ ao: false, reflection: true });
    expect(changed).toHaveBeenCalledOnce();
    expect(state).toHaveBeenCalledOnce();
    changed.mockClear();
    state.mockClear();
    a.release();
    expect(changed).toHaveBeenCalledOnce();
    b.reportMirror(false);
    expect(a.state.current().mirror).toBe('none');
    expect(state).toHaveBeenCalledOnce();
    expect(cancelled).not.toHaveBeenCalled();
  } finally { host.dispose(); }
});

it('keeps the floor in sync through editor entry, a failed import and editor exit', async () => {
  vi.doMock('../src/core/viewer/rv-render-quality-overrides', () => { throw new Error('offline'); });
  const { host, core, owner } = setup();
  try {
    const env = owner('environment');
    const mesh = { visible: false };
    core.syncMirror = () => {
      mesh.visible = env.effectiveWithoutMe().reflection;
      env.reportMirror(mesh.visible);
    };
    env.onEffectiveChange(core.syncMirror);
    core.syncMirror();
    expect(mesh.visible).toBe(true);
    expect(core.loading).toBeDefined();
    core['_editorReflectionSuppressed'] = true;
    core._syncGroundVisibility();
    await core.loading;
    expect(core.loadFailed).toBe(true);
    expect(core.quality).toBeUndefined();
    expect(mesh.visible).toBe(false);
    core['_editorReflectionSuppressed'] = false;
    core._syncGroundVisibility();
    expect(mesh.visible).toBe(true);
    await core.loading;
    expect(core.quality).toBeUndefined();
  } finally { host.dispose(); }
});

it('drops a queued positive mirror report when the editor now suppresses reflection', async () => {
  const { host, core, owner } = setup();
  try {
    const env = owner('environment');
    const seen: string[] = [];
    env.reportMirror(true);
    env.state.onChange(() => seen.push(env.state.current().mirror));
    core['_editorReflectionSuppressed'] = true;
    await core.loading;
    expect(core.quality!.mirrors.size).toBe(0);
    expect(seen).toEqual(['none']);
  } finally { host.dispose(); }
});

it('corrects the environment mirror before the initial state notification', async () => {
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  vi.doMock('../src/core/viewer/rv-render-quality-overrides', async importOriginal => {
    await gate;
    return importOriginal<typeof import('../src/core/viewer/rv-render-quality-overrides')>();
  });
  const { host, core, owner } = setup();
  const apply = vi.spyOn(core, 'applyQuality');
  try {
    const writer = owner('writer'), env = owner('environment'), transient = owner('transient');
    writer.set({ ao: false });
    const seen: string[] = [];
    writer.state.onChange(() => seen.push(writer.state.current().mirror));
    transient.reportMirror(true);
    transient.reportMirror(false);
    let visible = env.effectiveWithoutMe().reflection;
    env.onEffectiveChange(() => {
      visible = env.effectiveWithoutMe().reflection;
      env.reportMirror(visible);
    });
    env.reportMirror(visible);
    expect(visible).toBe(true);
    writer.set({ reflection: false });
    expect(core.quality).toBeUndefined();
    resume();
    await core.loading;
    expect(visible).toBe(false);
    expect(apply).toHaveBeenCalledOnce();
    expect(writer.state.current().mirror).toBe('none');
    expect(seen).toEqual(['none']);
    writer.release();
    expect(visible).toBe(true);
    expect(writer.state.current().mirror).toBe('environment');
  } finally { resume(); host.dispose(); }
});

it('delivers the latest pause state once when installation completes', async () => {
  const { host, core, owner } = setup();
  try {
    const observer = owner('observer');
    const changed = vi.fn(() => observer.state.current().running);
    observer.state.onChange(changed);
    expect(core.loading).toBeDefined();
    vi.spyOn(host.viewer.loop, 'isPaused', 'get').mockReturnValue(true);
    host.viewer.emit('simulation-pause-changed', { paused: true, reason: 'test', reasons: ['test'] });
    expect(changed).not.toHaveBeenCalled();
    await core.loading;
    expect(changed).toHaveBeenCalledOnce();
    expect(changed).toHaveReturnedWith(false);
    expect(observer.state.current().running).toBe(false);
  } finally { host.dispose(); }
});

it('uses live user settings as the install baseline and observes later transitions', async () => {
  const { host, core, owner } = setup();
  try {
    const observer = owner('observer'), changed = vi.fn();
    observer.onEffectiveChange(changed);
    host.viewer.reflectionEnabled = false;
    await core.loading;
    expect(changed).not.toHaveBeenCalled();
    expect(observer.effectiveWithoutMe().reflection).toBe(false);
    host.viewer.reflectionEnabled = true;
    expect(changed).toHaveBeenCalledOnce();
  } finally { host.dispose(); }
});
