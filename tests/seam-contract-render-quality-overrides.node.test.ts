// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { contract, createSeamHost, runSeamMatrix, SEAM_CASES, type SeamCells, type SeamHost, type SeamProfile } from './helpers/seam-harness';
import type { PluginRenderQualityFacade } from '../src/core/rv-plugin-facades';
import { VisualSettingsController } from '../src/core/viewer/rv-viewer-visual-settings';
import { createFrameStats } from '../src/core/engine/rv-frame-stats';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';

function setup(host: SeamHost) {
  Object.assign(host.internals, {
    loop: new SimulationLoop({ setAnimationLoop() {} }),
    _visualSettingsController: new VisualSettingsController(host.viewer),
    _visualSettings: { lightingMode: 'default' },
    _postProcessing: { aoMode: 'gtao', aoAvailable: true, applyAo: vi.fn() },
  });
  host.viewer.reflectionEnabled = true;
  let reader!: PluginRenderQualityFacade;
  host.install('quality-reader', (_, ctx) => { reader = ctx.renderQuality; });
  return reader;
}

function contribute(owner: PluginRenderQualityFacade, key: string) {
  owner.set(key === 'a' ? { reflection: false, frameIntervalS: 0.1 } : { ao: false, frameIntervalS: 0.2 });
}

const profile: SeamProfile<{ reader: PluginRenderQualityFacade; core: VisualSettingsController }> = {
  seam: 'render-quality-overrides',
  setup(host) { return { reader: setup(host), core: host.viewer['_visualSettingsController'] }; },
  register(_, { context, self }, key) {
    const activate = () => contribute(context.renderQuality, key);
    activate();
    self.onActivate = activate;
  },
  // D12 queues contributions until installation. Later writes apply synchronously.
  // D13 requires queueMicrotask for strategy and capture changes in either listener.
  async callPoint({ core }) { await core.loading; },
  async deferredImport(host, { reader }) {
    const changed = vi.fn();
    const core = host.viewer['_visualSettingsController'];
    host.install('pending', (_, ctx) => {
      ctx.renderQuality.set({ ao: false });
      ctx.renderQuality.reportMirror(true);
      ctx.renderQuality.onEffectiveChange(changed);
      ctx.renderQuality.state.onChange(changed);
    });
    contract(reader.effectiveWithoutMe().ao, 'queued write changed the user value before installation');
    contract(reader.state.current().mirror === 'none', 'queued mirror became visible before installation');
    contract(!changed.mock.calls.length, 'queued subscription ran before installation');
    host.remove('pending');
    contract(core.pendingQuality.size === 0, 'removed owner retained queued calls');
    await core.loading;
    contract(!!core.quality, 'first write did not load the module');
    contract(reader.effectiveWithoutMe().ao, 'removed owner returned after import');
    contract(reader.state.current().mirror === 'none', 'stale mirror returned');
    reader.reportMirror(true);
    contract(!changed.mock.calls.length, 'stale subscription returned');
  },
  held({ reader }) {
    const value = reader.effectiveWithoutMe();
    return [...(value.reflection ? [] : ['a']), ...(value.ao ? [] : ['b'])];
  },
  late(context, key) {
    contract(profile.held(context).includes(key), 'late contribution is missing');
  },
};

const cells: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': 'check',
  'release-on-dispose': 'check',
  'release-on-model-clear': { na: 'Installation-wide. Model-dependent users release in onModelCleared.' },
  order: { na: 'Commutative reductions have no callback order. Both permutations are tested separately.' },
  'deferred-import': 'check',
};

describe('render quality seam', () => {
  let results: Awaited<ReturnType<typeof runSeamMatrix>>;
  beforeAll(async () => { results = await runSeamMatrix(profile, cells); }, 60_000);
  it.each(SEAM_CASES)('%s', name => {
    expect(results[name].status, results[name].detail).toBe(cells[name] === 'check' ? 'ok' : 'na');
  });

  it.each(['effective', 'state'])('requires deferred capture during %s delivery at installation', async kind => {
    const host = createSeamHost();
    try {
      const { reader, core } = profile.setup(host);
      let refusal: unknown;
      const edges: boolean[] = [];
      const listener = () => {
        off();
        try { core.capture(1); } catch (error) { refusal = error; }
        queueMicrotask(() => {
          core.capture(1);
          edges.push(reader.state.current().capture);
          core.capture(-1);
          edges.push(reader.state.current().capture);
        });
      };
      const off = kind === 'effective' ? reader.onEffectiveChange(listener) : reader.state.onChange(listener);
      host.install('writer', (_, ctx) => ctx.renderQuality.set({ ao: false }));
      await core.loading;
      expect(refusal).toBeInstanceOf(Error);
      expect(String(refusal)).toMatch(/queueMicrotask/);
      expect(edges).toEqual([true, false]);
      expect(core.captures).toBe(0);
    } finally { host.dispose(); }
  });

  it.each(['ab', 'ba'])('combines owners in order %s and after explicit reactivation', async order => {
    const host = createSeamHost();
    try {
      const reader = setup(host);
      for (const id of order) host.install(id, (_, ctx, self) => {
        const activate = () => contribute(ctx.renderQuality, id);
        activate();
        self.onActivate = activate;
      });
      await host.viewer['_visualSettingsController'].loading;
      const both = { reflection: false, ao: false, frameIntervalS: 0.2 };
      expect(reader.effectiveWithoutMe()).toEqual(both);
      await host.load();
      host.clearModel();
      expect(reader.effectiveWithoutMe()).toEqual(both);
      host.disable('b');
      expect(reader.effectiveWithoutMe()).toEqual({ reflection: false, ao: true, frameIntervalS: 0.1 });
      host.enable('b');
      expect(reader.effectiveWithoutMe()).toEqual(both);
    } finally { host.dispose(); }
  });

  it('validates queued writes synchronously and applies the last replacement on install', async () => {
    const host = createSeamHost();
    try {
      const reader = setup(host);
      let owner!: PluginRenderQualityFacade;
      host.install('queued', (_, ctx) => { owner = ctx.renderQuality; });
      expect(() => owner.set({ frameIntervalS: -1 })).toThrow(RangeError);
      expect(host.viewer['_visualSettingsController'].loading).toBeUndefined();
      owner.set({ ao: false, frameIntervalS: 1 });
      expect(() => owner.set({ frameIntervalS: NaN })).toThrow(RangeError);
      expect(reader.effectiveWithoutMe()).toEqual({ ao: true, reflection: true, frameIntervalS: 0 });
      owner.set({ reflection: false });
      await host.viewer['_visualSettingsController'].loading;
      expect(reader.effectiveWithoutMe()).toEqual({ ao: true, reflection: false, frameIntervalS: 0 });
      expect(owner.effectiveWithoutMe().reflection).toBe(true);
      owner.release();
      expect(reader.effectiveWithoutMe().reflection).toBe(true);
    } finally { host.dispose(); }
  });

  it('activates timing on read after installation and retains cursors across idle periods', async () => {
    const host = createSeamHost();
    try {
      const reader = setup(host);
      const { loop } = host.viewer;
      expect(reader.readSamples(0)).toEqual({ available: false });
      const core = host.viewer['_visualSettingsController'];
      expect(core.loading).toBeUndefined();
      reader.state.onChange(() => {});
      await core.loading;
      expect(loop.renderTiming).toBeNull();
      vi.useFakeTimers();
      try {
        expect(reader.readSamples(0)).toMatchObject({ available: true, samples: [], lastSeq: 0 });
        const timing = loop.renderTiming!;
        expect(timing.begin(null)).toBe(true);
        timing.end(10, 14, true, createFrameStats());
        expect(reader.readSamples(0)).toEqual({
          available: true, samples: [{ seq: 1, tMs: 14, cpuMs: 4, gpuMs: null }],
          lastSeq: 1, lastSampleMs: 14, overrun: false,
        });
        vi.advanceTimersByTime(9_000);
        expect(reader.readSamples(1)).toEqual({
          available: true, samples: [], lastSeq: 1, lastSampleMs: 14, overrun: false,
        });
        vi.advanceTimersByTime(9_999);
        expect(loop.renderTiming).toBe(timing);
        vi.advanceTimersByTime(1);
        expect(loop.renderTiming).toBeNull();
        expect(reader.readSamples(1)).toMatchObject({ available: true, samples: [], lastSeq: 1 });
        expect(loop.renderTiming).toBe(timing);
        loop.stop();
        host.internals._disposed = true;
        expect(reader.readSamples(1)).toEqual({ available: false });
        expect(loop.renderTiming).toBeNull();
      } finally {
        loop.stop();
        vi.useRealTimers();
      }
    } finally { host.dispose(); }
  });

  it.each(['capture', 'xr', 'strategy'] as const)('loads during %s and resumes on exit', async flag => {
    const host = createSeamHost();
    try {
      const reader = setup(host);
      const v = host.viewer, core = v['_visualSettingsController'];
      host.internals.renderer = { xr: { isPresenting: flag === 'xr' } };
      host.internals._renderStrategy = { active: true };
      if (flag === 'capture') core.capture(1);
      host.install('first', (_, ctx) => {
        ctx.renderQuality.set({ ao: false, frameIntervalS: 1 }, { suspendDuring: [flag] });
      });
      const sample = () => {
        expect(reader.state.current()[flag]).toBe(true);
        expect(reader.state.current().strategy).toBe(flag === 'strategy');
        expect(reader.effectiveWithoutMe().ao).toBe(true);
        expect(v.loop.effectiveFrameInterval).toBe(0);
        expect(v['_postProcessing'].applyAo).toHaveBeenLastCalledWith(true);
      };
      sample();
      await core.loading;
      expect(core.quality).toBeDefined();
      sample();
      if (flag === 'capture') core.capture(-1);
      if (flag === 'xr') v.emit('xr-session-end', undefined);
      if (flag === 'strategy') {
        host.internals._renderStrategy = null;
        core.syncStrategy();
      }
      expect(reader.state.current()[flag]).toBe(false);
      expect(reader.effectiveWithoutMe().ao).toBe(false);
      expect(v.loop.effectiveFrameInterval).toBe(1);
      expect(v['_postProcessing'].applyAo).toHaveBeenLastCalledWith(false);
    } finally { host.dispose(); }
  });

  it('parks listeners and rejects stale writes after reinstalling the same id', async () => {
    const host = createSeamHost();
    try {
      const reader = setup(host);
      const listener = vi.fn();
      const state = vi.fn();
      let old!: PluginRenderQualityFacade;
      host.install('owner', (_, ctx) => {
        old = ctx.renderQuality;
        old.set({ reflection: false });
        old.onEffectiveChange(listener);
        old.state.onChange(state);
      });
      await host.viewer['_visualSettingsController'].loading;
      listener.mockClear();
      state.mockClear();
      reader.reportMirror(true);
      expect(listener).toHaveBeenCalledOnce();
      expect(state).toHaveBeenCalledOnce();
      listener.mockClear();
      state.mockClear();
      host.disable('owner');
      expect(() => old.set({ ao: false })).toThrow();
      reader.reportMirror(false);
      host.enable('owner');
      old.set({ ao: false });
      host.remove('owner');
      host.install('owner', (_, ctx) => ctx.renderQuality.set({ reflection: false }));
      expect(() => old.set({})).toThrow(/released/);
      old.release();
      expect(reader.effectiveWithoutMe().reflection).toBe(false);
      expect(listener).not.toHaveBeenCalled();
      expect(state).not.toHaveBeenCalled();
    } finally { host.dispose(); }
  });
});
