// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { install } from '../src/core/viewer/rv-render-quality-overrides';
import { VisualSettingsController } from '../src/core/viewer/rv-viewer-visual-settings';
import type { PluginRenderQualityFacade } from '../src/core/rv-plugin-facades';
import { createSeamHost } from './helpers/seam-harness';
import { getLastLogs } from '../src/core/engine/rv-debug';

function setup() {
  const host = createSeamHost();
  const core = new VisualSettingsController(host.viewer);
  const post = { aoMode: 'gtao', aoAvailable: true };
  const loop = { baseFrameInterval: 0, isPaused: false, clockStatus: { fresh: false, renderBound: false } };
  Object.assign(host.internals, {
    loop, _visualSettingsController: core, _visualSettings: { lightingMode: 'default' }, _postProcessing: post,
  });
  const apply = vi.spyOn(core, 'applyQuality').mockImplementation(() => {});
  host.viewer.reflectionEnabled = true;
  install(host.viewer);
  const quality = core.quality!;
  apply.mockClear();
  const owner = (id: string) => {
    let facade!: PluginRenderQualityFacade;
    host.install(id, (_, ctx) => { facade = ctx.renderQuality; });
    return facade;
  };
  return { host, core, post, loop, quality, apply, owner, a: owner('a'), b: owner('b'), reader: owner('reader') };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('installation-scoped render quality', () => {
  it('reads a fresh render-bound clock sample and follows its expiry', () => {
    const { loop, reader } = setup();
    loop.clockStatus = { fresh: true, renderBound: true };
    expect(reader.renderBound()).toBe(true);
    loop.clockStatus = { fresh: false, renderBound: false };
    expect(reader.renderBound()).toBe(false);
  });

  it('delivers both capture edges exactly once inside a settings batch', () => {
    const { core, reader } = setup();
    const seen: boolean[] = [];
    reader.state.onChange(() => seen.push(reader.state.current().capture));
    core.batch(() => {
      core.capture(1);
      core.capture(-1);
    });
    expect(seen).toEqual([true, false]);
  });

  it('bounds alternating reflection feedback, logs it and still applies later changes', () => {
    const { a, b, core, reader, apply } = setup();
    let rounds = 0;
    const off = a.state.onChange(() => {
      // Fuse keeps this test finite even on the unbounded implementation.
      if (++rounds >= 100) return;
      if (a.state.current().mirror === 'environment') a.set({ reflection: false });
      else a.release();
    });
    const mesh = { visible: true };
    core.syncMirror = () => {
      mesh.visible = b.effectiveWithoutMe().reflection;
      b.reportMirror(mesh.visible);
    };
    const stop = b.onEffectiveChange(core.syncMirror);
    b.reportMirror(true);
    expect(rounds).toBeGreaterThan(1);
    expect(rounds).toBeLessThan(100);
    expect(getLastLogs(1)[0].message).toMatch(/render-quality.*converge/i);
    expect(apply).toHaveBeenLastCalledWith(reader.effectiveWithoutMe().reflection, true);
    expect(mesh.visible).toBe(reader.effectiveWithoutMe().reflection);
    expect(reader.state.current().mirror).toBe(mesh.visible ? 'environment' : 'none');
    off();
    stop();
    a.release();
    b.set({ ao: false });
    expect(apply).toHaveBeenLastCalledWith(true, false);
  });

  it('replaces values and options, excludes the caller and never persists a contribution', () => {
    const { a, b, reader, apply } = setup();
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem });
    a.set({ reflection: false, frameIntervalS: 0.1 }, { suspendDuring: ['xr'] });
    b.set({ ao: false, frameIntervalS: 0.2 });
    expect(reader.effectiveWithoutMe()).toEqual({ reflection: false, ao: false, frameIntervalS: 0.2 });
    expect(b.effectiveWithoutMe()).toEqual({ reflection: false, ao: true, frameIntervalS: 0.1 });
    b.set({ ao: false, frameIntervalS: 0.2 });
    expect(apply).toHaveBeenCalledTimes(2);
    a.set({ ao: false });
    expect(reader.effectiveWithoutMe().reflection).toBe(true);
    b.set({});
    expect(reader.effectiveWithoutMe()).toEqual({ reflection: true, ao: false, frameIntervalS: 0 });
    a.release();
    a.release();
    a.set({ reflection: false });
    expect(apply).toHaveBeenLastCalledWith(false, true);
    expect(setItem).not.toHaveBeenCalled();
  });

  it.each([NaN, Infinity, -Infinity, -0.1])('rejects %s atomically and accepts zero', value => {
    const { a, reader } = setup();
    a.set({ frameIntervalS: 1 });
    expect(() => a.set({ reflection: false, frameIntervalS: value })).toThrow(RangeError);
    expect(reader.effectiveWithoutMe()).toEqual({ reflection: true, ao: true, frameIntervalS: 1 });
    a.set({ frameIntervalS: 0 });
    expect(reader.effectiveWithoutMe().frameIntervalS).toBe(0);
  });

  it.each(['xr', 'strategy', 'capture'] as const)('reads suspension live for %s', flag => {
    const { quality, host, core, a, reader } = setup();
    a.set({ ao: false, frameIntervalS: 1 }, { suspendDuring: [flag] });
    if (flag === 'xr') core.xr = true;
    if (flag === 'strategy') host.internals._renderStrategy = { active: true };
    if (flag === 'capture') core.captures++;
    expect(quality.interval()).toBe(0);
    expect(reader.effectiveWithoutMe()).toMatchObject({ ao: true, frameIntervalS: 0 });
    a.set({ ao: false, frameIntervalS: 1 });
    expect(reader.effectiveWithoutMe()).toMatchObject({ ao: false, frameIntervalS: 1 });
  });

  it('delivers after application, once per batch, without own echo or nested dispatch', () => {
    const { quality, a, b, apply, post } = setup();
    const seen: string[] = [];
    a.onEffectiveChange(() => seen.push('a'));
    b.onEffectiveChange(() => {
      expect(apply).toHaveBeenCalled();
      seen.push('start');
      b.set({ ao: false });
      seen.push('end');
    });
    quality.batch(() => {
      a.set({ frameIntervalS: 1 });
      a.set({ reflection: false });
      expect(apply).not.toHaveBeenCalled();
    });
    expect(seen).toEqual(['start', 'end', 'a']);
    post.aoAvailable = false;
    quality.refresh();
    expect(b.effectiveWithoutMe().ao).toBe(false);
    expect(seen.slice(3)).toEqual(['a', 'start', 'end']);
  });

  it('tracks mirror presence independently of permission and cleans up old installations', () => {
    const { quality, host, owner, loop, reader } = setup();
    const old = owner('mirror');
    const changed = vi.fn();
    old.state.onChange(changed);
    expect(reader.effectiveWithoutMe().reflection).toBe(true);
    old.reportMirror(true);
    old.reportMirror(true);
    expect(reader.state.current().mirror).toBe('environment');
    old.set({ ao: false });
    host.remove('mirror');
    const fresh = owner('mirror');
    fresh.set({ reflection: false });
    expect(() => old.set({})).toThrow(/released/);
    old.release();
    loop.isPaused = true;
    quality.refresh();
    expect(changed).toHaveBeenCalledOnce();
    expect(reader.state.current()).toMatchObject({ mirror: 'none', running: false });
    expect(reader.effectiveWithoutMe()).toMatchObject({ reflection: false, ao: true });
    expect(reader.readSamples(1)).toEqual({ available: false });
    expect(reader.renderBound()).toBe(false);
  });
});
