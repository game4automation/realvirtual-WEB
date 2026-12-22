// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, type Material, type WebGLRenderer } from 'three';
import { installStageRecordCapabilities } from '../src/core/facades/stage-record-facades';
import type { SimCaptureFacade } from '../src/core/usd/stage-record-types';
import type { RenderStrategyContext } from '../src/core/engine/rv-render-strategy';
import { setRenderingMode } from '../src/core/sim-rendering-settings-store';
import { loadVisualSettings } from '../src/core/hmi/visual-settings-store';
import { GaussianSplatPlugin } from '../src/plugins/gaussian-splat-plugin';
import { afterReadback, chooseN8AO, qualityViewer } from './helpers/render-quality';

describe('quality during XR exit with auto-resize', () => {
  const view = qualityViewer('webgl', true);

  it('restores suppression before the resize render and notifies once before the viewer end event', () => {
    const { v, owner, post } = view();
    const xr = (v.renderer as unknown as WebGLRenderer).xr;
    owner.set({ ao: false, reflection: false }, { suspendDuring: ['xr'] });
    xr.isPresenting = true;
    xr.dispatchEvent({ type: 'sessionstart' });
    expect(post.gtaoPass!.enabled).toBe(true);
    expect(v['_groundReflector']!.mesh.visible).toBe(true);
    const order: unknown[] = [];
    owner.state.onChange(() => order.push(['quality', owner.state.current().xr]));
    vi.spyOn(v as unknown as { render(): void }, 'render').mockImplementation(() => {
      order.push(['render', xr.isPresenting, post.gtaoPass!.enabled, v['_groundReflector']!.mesh.visible]);
    });
    v.on('xr-session-end', () => order.push('viewer end'));
    xr.isPresenting = false;
    xr.dispatchEvent({ type: 'sessionend' });
    expect(order).toEqual([['quality', false], ['render', false, false, false], 'viewer end']);
  });
});

describe('quality transitions before the first dependent pass', () => {
  const view = qualityViewer();

  describe.each(['effective', 'state'])('%s listener', kind => {
    function rejectThenDefer<T>(change: () => T, trigger: () => void): Promise<T> {
      const { owner } = view();
      let rejection: unknown;
      let deferred: Promise<T> | undefined;
      const listener = () => {
        off();
        try { change(); } catch (error) { rejection = error; }
        deferred = new Promise<T>((resolve, reject) => queueMicrotask(() => {
          try { resolve(change()); } catch (error) { reject(error); }
        }));
      };
      const off = kind === 'state' ? owner.state.onChange(listener) : owner.onEffectiveChange(listener);
      trigger();
      expect(rejection).toBeInstanceOf(Error);
      expect(String(rejection)).toMatch(/queueMicrotask/);
      return deferred!;
    }

    it.each(['paused', 'omniverse'])(
      'rejects synchronous frame capture when Three rendering is unavailable (%s)', async mode => {
        const { v, install } = view();
        const trigger = install('trigger');
        if (mode === 'paused') {
          v.pauseRendering();
        } else {
          v.registerRenderBackendFactory('omniverse', () => ({ id: 'omniverse', mount() {}, dispose() {} }));
          await v.setRenderBackend('omniverse');
        }
        const capture = () => v.renderFrameForCapture();
        expect(capture()).toBe(false);
        expect(await rejectThenDefer(capture, () => trigger.reportMirror(true))).toBe(false);
      });

    it('can retry a refused plugin capture start and stop in microtasks', async () => {
      const { v, install } = view();
      const uninstall = installStageRecordCapabilities();
      try {
        let sim!: SimCaptureFacade;
        v.use({ id: 'recorder', init(_, ctx) { sim = ctx!.simCapture!; } });
        vi.spyOn(v, 'capturePreflight').mockReturnValue(null);
        const trigger = install('trigger');
        const begin = rejectThenDefer(() => sim.begin(), () => trigger.reportMirror(true));
        expect(v.isCapturing).toBe(false);
        const result = await begin;
        if ('refusal' in result) throw new Error(result.refusal);
        expect(v.isCapturing).toBe(true);
        const end = rejectThenDefer(() => result.session.end(), () => trigger.reportMirror(false));
        expect(v.isCapturing).toBe(true);
        await end;
        expect(v.isCapturing).toBe(false);
      } finally {
        v.endCapture();
        uninstall();
      }
    });

    it.each(['install', 'remove', 'begin', 'end', 'frame', 'video frame'])(
      'rejects synchronous %s before mutation and permits the same call in a microtask', async action => {
        const { v, owner, install, post } = view();
        const trigger = install('trigger');
        const core = v['_visualSettingsController'];
        const opts = { width: 120, height: 80, frameDt: 1 / 30 };
        vi.spyOn(v, 'capturePreflight').mockReturnValue(null);
        v.renderer.setPixelRatio(2);
        const strategy = { active: true, pixelRatio: 1, renderFrame() {}, onFailed() {} };
        owner.set({ ao: false }, { suspendDuring: ['capture', 'strategy'] });
        const video = action === 'end' || action === 'video frame';
        if (action === 'remove') v.setRenderStrategy(strategy);
        if (video) v.beginCapture(opts);
        const passes: boolean[] = [];
        vi.spyOn(v as unknown as { render(): void }, 'render').mockImplementation(() => {
          passes.push(post.gtaoPass!.enabled);
        });
        const change = () => {
          switch (action) {
            case 'install': return v.setRenderStrategy(strategy);
            case 'remove': return v.setRenderStrategy(null);
            case 'begin': return v.beginCapture(opts);
            case 'end': return v.endCapture();
            case 'frame': return v.renderFrameForCapture();
            case 'video frame': return v.captureRenderFrame(1, opts.frameDt);
            default: throw new Error('Unexpected capture or strategy action');
          }
        };
        const snapshot = () => [
          v.renderStrategy, v.renderer.getPixelRatio(), v.isCapturing, core.captures,
          v['_capture']?.clockSec, v['_strategyBypass'], v['_renderDirty'], v['_lastRenderFailed'],
          v.loop.isRunning, post.gtaoPass!.enabled,
        ];
        const initial = snapshot();
        try {
          const deferred = rejectThenDefer(change, () => trigger.reportMirror(true));
          expect(snapshot()).toEqual(initial);
          expect(passes).toEqual([]);
          await deferred;
          const capturing = action === 'begin' || action === 'video frame';
          expect(v.isCapturing).toBe(capturing);
          expect(core.captures).toBe(capturing ? 1 : 0);
          expect(v.renderStrategy).toBe(action === 'install' ? strategy : null);
          expect(v.renderer.getPixelRatio()).toBe(capturing || action === 'install' ? 1 : 2);
          expect(passes).toEqual(action.endsWith('frame') ? [true] : []);
          expect(post.gtaoPass!.enabled).toBe(capturing || action === 'install');
        } finally {
          v.endCapture();
          v.setRenderStrategy(null);
        }
      });
  });

  it('rejects a second video session from an entry observer and restarts the live loop', () => {
    const { v, owner } = view();
    const opts = { width: 120, height: 80, frameDt: 1 / 30 };
    v.renderer.setPixelRatio(2);
    const strategy = { active: true, pixelRatio: 1, renderFrame() {}, onFailed() {} };
    v.setRenderStrategy(strategy);
    // Bypass only the missing signed model. The listener guard must precede the lock refusal.
    const preflight = v.capturePreflight.bind(v);
    vi.spyOn(v, 'capturePreflight').mockImplementation(() => v.isCapturing ? preflight() : null);
    const edges: boolean[][] = [];
    let rejection: unknown, removal: unknown;
    owner.state.onChange(() => {
      edges.push([owner.state.current().capture, v.isCapturing, v.loop.isRunning]);
      if (edges.length === 1) {
        try { v.beginCapture(opts); } catch (error) { rejection = error; }
        try { v.setRenderStrategy(null); } catch (error) { removal = error; }
      }
    });
    v.loop.start();
    try {
      v.beginCapture(opts);
      expect(v.renderStrategy).toBe(strategy);
      expect(v.renderer.getPixelRatio()).toBe(1);
    } finally { v.endCapture(); }
    expect(String(rejection)).toMatch(/queueMicrotask/);
    expect(String(removal)).toMatch(/queueMicrotask/);
    expect(edges).toEqual([[true, true, false], [false, false, true]]);
    v.setRenderStrategy(null);
    expect(v.renderer.getPixelRatio()).toBe(2);
    expect(v.loop.isRunning).toBe(true);
    expect(v['_visualSettingsController'].captures).toBe(0);
    expect(owner.state.current().capture).toBe(false);
  });

  it('delivers both strategy edges and restores DPR after deferred removal', async () => {
    const { v, owner, post } = view();
    const gl = v.renderer;
    gl.setPixelRatio(2);
    owner.set({ ao: false }, { suspendDuring: ['strategy'] });
    const ratios: number[] = [];
    const effective: number[] = [];
    let restoredAo: boolean | undefined;
    let refusal: unknown;
    owner.onEffectiveChange(() => {
      effective.push(gl.getPixelRatio());
      if (v.renderStrategy) {
        try { v.setRenderStrategy(null); } catch (error) { refusal = error; }
      }
    });
    owner.state.onChange(() => {
      ratios.push(gl.getPixelRatio());
      if (owner.state.current().strategy) {
        queueMicrotask(() => {
          v.setRenderStrategy(null);
          restoredAo = post.gtaoPass!.enabled;
        });
      }
    });
    v.setRenderStrategy({ active: true, pixelRatio: 1, renderFrame() {}, onFailed() {} });
    expect(v.renderer.getPixelRatio()).toBe(1);
    expect(String(refusal)).toMatch(/queueMicrotask/);
    expect(ratios).toEqual([1]);
    await Promise.resolve();
    expect(v.renderStrategy).toBeNull();
    expect(restoredAo).toBe(false);
    expect(gl.getPixelRatio()).toBe(2);
    expect(ratios).toEqual([1, 2]);
    expect(effective).toEqual([1, 2]);
  });

  it.each([false, true])('nests direct captures and restores strategy and quality on throw (installed %s)', installed => {
    const { owner, v, post } = view();
    owner.set({ ao: false, frameIntervalS: 1 }, { suspendDuring: ['capture'] });
    if (installed) v.setRenderStrategy({ active: true, renderFrame() {}, onFailed() {} });
    const states: boolean[] = [];
    owner.state.onChange(() => states.push(owner.state.current().capture));
    const render = vi.spyOn(v as unknown as { render(force?: boolean): void }, 'render');
    render.mockImplementationOnce(() => {
      expect(owner.state.current()).toMatchObject({ capture: true, strategy: false });
      expect(v.loop.effectiveFrameInterval).toBe(0);
      expect(post.gtaoPass!.enabled).toBe(true);
      expect(v.renderFrameForCapture()).toBe(true);
      expect(v['_strategyBypass']).toBe(true);
      expect(owner.state.current().capture).toBe(true);
      throw new Error('capture aborted');
    });
    expect(() => v.renderFrameForCapture()).toThrow('capture aborted');
    expect(states).toEqual([true, false]);
    expect(v['_strategyBypass']).toBe(false);
    expect(owner.state.current().strategy).toBe(installed);
    expect(post.gtaoPass!.enabled).toBe(false);
    expect(v.loop.effectiveFrameInterval).toBe(1);
    v.setRenderStrategy(null);
  });

  it('uses full quality for preparation and the first video frame and rolls back a failed start', () => {
    const { v, owner, post } = view();
    owner.set({ reflection: false, ao: false }, { suspendDuring: ['capture'] });
    // The empty fixture lacks a signed model. Keep the actual capture setup and rendering.
    vi.spyOn(v, 'capturePreflight').mockReturnValue(null);
    const opts = { width: 120, height: 80, frameDt: 1 / 30 };
    const prepare = vi.spyOn(v.outlineManager, 'getStyle');
    prepare.mockImplementationOnce(() => {
      expect(post.gtaoPass!.enabled).toBe(true);
      expect(v['_groundReflector']!.mesh.visible).toBe(true);
      throw new Error('preparation failed');
    });
    expect(() => v.beginCapture(opts)).toThrow('preparation failed');
    expect(owner.state.current().capture).toBe(false);
    expect(post.gtaoPass!.enabled).toBe(false);
    vi.spyOn(v as unknown as { _applyCaptureSize(w: number, h: number, aspect: number): void }, '_applyCaptureSize')
      .mockImplementationOnce(() => { throw new Error('resize failed'); });
    expect(() => v.beginCapture(opts)).toThrow('resize failed');
    expect(v.isCapturing).toBe(false);
    expect(owner.state.current().capture).toBe(false);
    expect(post.gtaoPass!.enabled).toBe(false);
    const changed = vi.fn();
    owner.state.onChange(changed);
    v.beginCapture(opts);
    try {
      expect(v.captureRenderFrame(0, opts.frameDt)).toBe(true);
      expect(changed).toHaveBeenCalledOnce();
      expect(post.gtaoPass!.enabled).toBe(true);
    } finally { v.endCapture(); }
    expect(changed).toHaveBeenCalledTimes(2);
    expect(post.gtaoPass!.enabled).toBe(false);
  });

  it('tracks stereo activated after installation and switches back before the next mono pass', () => {
    const { owner, v, post } = view();
    owner.set({ ao: false, frameIntervalS: 0.1 }, { suspendDuring: ['strategy'] });
    const passes: boolean[] = [];
    const strategy = {
      active: false, onFailed: vi.fn(),
      renderFrame(ctx: RenderStrategyContext) {
        const w = ctx.canvasWidth / 2;
        for (const x of [0, w]) {
          passes.push(post.gtaoPass!.enabled);
          ctx.renderViewport({ x, y: 0, w, h: ctx.canvasHeight }, new PerspectiveCamera());
        }
      },
    };
    v.setRenderStrategy(strategy);
    expect(post.gtaoPass!.enabled).toBe(false);
    strategy.active = true;
    expect(v.loop.effectiveFrameInterval).toBe(0);
    v.markRenderDirty();
    v['render']();
    expect(strategy.onFailed).not.toHaveBeenCalled();
    expect(passes).toEqual([true, true]);
    strategy.active = false;
    let mono: boolean | undefined;
    vi.spyOn(v.scene, 'onBeforeRender').mockImplementationOnce(() => { mono = post.gtaoPass!.enabled; });
    v.markRenderDirty();
    v['render']();
    expect(mono).toBe(false);
    v.setRenderStrategy(null);
    strategy.active = true;
    v.setRenderStrategy(strategy);
    expect(post.gtaoPass!.enabled).toBe(true);
    v.setRenderStrategy(null);
    expect(post.gtaoPass!.enabled).toBe(false);
  });

  it('reports pause, Rendering Off and XR edges once and reads the real loop status', () => {
    const { v, owner, post } = view();
    owner.set({ ao: false }, { suspendDuring: ['xr'] });
    const changed = vi.fn();
    owner.state.onChange(changed);
    expect(owner.renderBound()).toBe(v.loop.clockStatus.renderBound);
    v.setSimulationPaused('quality', true);
    expect(owner.state.current().running).toBe(false);
    v.setSimulationPaused('quality', false);
    expect(owner.state.current().running).toBe(true);
    setRenderingMode('off');
    expect(owner.state.current().running).toBe(false);
    setRenderingMode('full');
    v.emit('xr-session-start', undefined);
    expect(post.gtaoPass!.enabled).toBe(true);
    expect(owner.state.current().xr).toBe(true);
    v.emit('xr-session-end', undefined);
    expect(post.gtaoPass!.enabled).toBe(false);
    expect(changed).toHaveBeenCalledTimes(6);
  });

  it('reports a fresh render-bound sample from a running primary clock', () => {
    const { v: { loop }, owner } = view();
    const sample = loop.loadMeter.read();
    vi.spyOn(loop.loadMeter, 'read').mockReturnValue({ ...sample, renderBound: true });
    vi.spyOn(loop.loadMeter, 'isFresh').mockReturnValue(true);
    loop.start();
    try {
      loop.markClockPrimaryActive(true);
      expect(loop.clockStatus.renderBound).toBe(true);
      expect(owner.renderBound()).toBe(true);
    } finally {
      loop.markClockPrimaryActive(false);
      loop.stop();
    }
    expect(owner.renderBound()).toBe(false);
  });

  it('preserves the editor blend when wireframe releases and allows release then set', async () => {
    const { owner, v } = view();
    v.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
    await v.modes.setModeAsync('editor');
    const material = v.groundMesh!.material as Material;
    v.wireframe = true;
    expect(material.opacity).toBe(1);
    v.wireframe = false;
    expect(material.opacity).toBeCloseTo(0.7);
    expect(v['_groundReflector']!.mesh.visible).toBe(false);
    owner.set({ reflection: false });
    owner.release();
    owner.set({ reflection: false });
    expect(material.opacity).toBe(1);
  });

  it('keeps the existing deadline when Reduced hides a changed override and user cap', () => {
    const { owner, v } = view();
    const loop = v.loop;
    loop.shouldThrottle = () => true;
    const render = loop.onRender = vi.fn();
    setRenderingMode('reduced');
    loop['dispatchRender'](1, 0.01);
    const deadline = loop['_nextRenderAt'];
    owner.set({ frameIntervalS: 0.1 });
    v.fpsCap = 30;
    loop['dispatchRender'](1.05, 0.01);
    owner.set({ frameIntervalS: 0.15 });
    loop['dispatchRender'](1.1, 0.01);
    expect(loop['_nextRenderAt']).toBe(deadline);
    expect(render).toHaveBeenCalledOnce();
    setRenderingMode('full');
    loop['dispatchRender'](1.11, 0.01);
    expect(render).toHaveBeenCalledTimes(2);
  });

  it('isolates a throwing subscriber and drains two reacting owners without recursion', () => {
    const { owner: a, install, post } = view();
    const b = install('other');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const order: string[] = [];
    b.onEffectiveChange(() => { throw new Error('bad subscriber'); });
    b.onEffectiveChange(() => {
      order.push('b');
      b.set({ ao: false });
      order.push('return');
    });
    a.onEffectiveChange(() => {
      order.push('a');
      a.set({ reflection: false });
    });
    a.set({ reflection: false });
    expect(order).toEqual(['b', 'return', 'a']);
    expect(errors).toHaveBeenCalledOnce();
    expect(post.gtaoPass!.enabled).toBe(false);
  });

  it('keeps the Visual tab request across temporary Gaussian splat suppression and model clear', async () => {
    const { v, post } = view();
    const plugin = new GaussianSplatPlugin();
    v.use(plugin);
    plugin.onModelLoaded({} as Parameters<GaussianSplatPlugin['onModelLoaded']>[0], v);
    chooseN8AO(v);
    plugin['_disablePostProcessing']();
    await vi.waitFor(() => expect(post.n8aoPass?.enabled).toBe(false), { timeout: 10_000 });
    await afterReadback();
    expect(loadVisualSettings().aoMode).toBe('n8ao');
    plugin.onModelCleared();
    expect(post.n8aoPass!.enabled).toBe(true);
  }, 20_000);
});
