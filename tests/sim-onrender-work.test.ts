// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 audit A1 — business work leaves the render path. A clock-driven
 * block never renders, so the fleet's business frame (`FleetJobRunner.frame()`)
 * and the DES path-trace measurement (`renderDes`) must run on the fixed step.
 * Presentation (the binder's labels) stays in `onRender`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLEET_FRAME_INTERVAL_S, FleetPlugin, type FleetSceneBinder } from '../src/plugins/fleet-plugin';
import { PLANT_PLUGIN_API_VERSION } from '../src/core/fleet/define-plant-plugin';
import type { FleetJobRunner } from '../src/core/fleet/exec/job-runner';
import { PathTracePlugin } from '../src/plugins/path-trace-plugin';

function fleet(paused = false) {
  const binder = { onFrame: vi.fn() } as unknown as FleetSceneBinder & { onFrame: ReturnType<typeof vi.fn> };
  const plugin = new FleetPlugin({ apiVersion: PLANT_PLUGIN_API_VERSION, id: 'onrender-work' }, binder);
  const frame = vi.fn();
  plugin.runtime = { frame } as unknown as FleetJobRunner;
  (plugin as unknown as { simLoop: { isPaused(): boolean } }).simLoop = { isPaused: () => paused };
  return { plugin, frame, binder };
}

const plugins: { dispose(): void }[] = [];
afterEach(() => {
  for (const p of plugins.splice(0)) {
    (p as unknown as { runtime: unknown }).runtime = null;
    p.dispose();
  }
});

describe('fleet business frame without render frames', () => {
  it('runs once per 60 Hz fixed step with no onRender at all', () => {
    const { plugin, frame } = fleet();
    plugins.push(plugin);
    for (let i = 0; i < 120; i++) plugin.onFixedUpdatePost(1 / 60);
    expect(frame).toHaveBeenCalledTimes(120);
  });

  it('is throttled to ~60 Hz of sim time at a higher step rate, without catch-up', () => {
    const { plugin, frame } = fleet();
    plugins.push(plugin);
    for (let i = 0; i < 1000; i++) plugin.onFixedUpdatePost(1 / 1000); // 1 s at 1000 Hz
    expect(frame.mock.calls.length).toBeGreaterThanOrEqual(58);
    expect(frame.mock.calls.length).toBeLessThanOrEqual(1 / FLEET_FRAME_INTERVAL_S);
    frame.mockClear();
    plugin.onFixedUpdatePost(0.5); // one long step: one frame, not 30
    expect(frame).toHaveBeenCalledTimes(1);
  });

  it('render keeps the labels and does not double the business frame while the sim advances', () => {
    const { plugin, frame, binder } = fleet();
    plugins.push(plugin);
    for (let i = 0; i < 60; i++) {
      plugin.onFixedUpdatePost(1 / 60);
      plugin.onRender(); // 144 Hz display: ~2.4 renders per step
      plugin.onRender();
    }
    expect(frame).toHaveBeenCalledTimes(60);
    expect(binder.onFrame).toHaveBeenCalledTimes(120);
  });

  it('while paused, render runs the business frame as before', () => {
    const { plugin, frame } = fleet(true);
    plugins.push(plugin);
    plugin.onRender();
    plugin.onRender();
    expect(frame).toHaveBeenCalledTimes(2);
  });

  it('without a bound run nothing happens', () => {
    const { plugin, frame } = fleet();
    plugins.push(plugin);
    plugin.runtime = null;
    plugin.onFixedUpdatePost(1 / 60);
    plugin.onRender();
    expect(frame).not.toHaveBeenCalled();
  });
});

describe('DES path-trace measurement without render frames', () => {
  it('samples on the fixed step when attached to a DES kernel', () => {
    const plugin = new PathTracePlugin();
    const renderDes = vi.spyOn(plugin.driver, 'renderDes').mockImplementation(() => {});
    const tickFixed = vi.spyOn(plugin.driver, 'tickFixed').mockImplementation(() => {});
    const internals = plugin as unknown as { attachedKind: 'continuous' | 'des' | null; attachedDes: unknown };
    const des = { simTime: 1, renderClock: 1, nextEventTime: 2 };
    internals.attachedKind = 'des';
    internals.attachedDes = des;
    for (let i = 0; i < 10; i++) plugin.onFixedUpdatePost(1 / 60);
    expect(renderDes).toHaveBeenCalledTimes(10);
    expect(renderDes).toHaveBeenLastCalledWith(des);
    expect(tickFixed).not.toHaveBeenCalled();
    internals.attachedKind = 'continuous';
    plugin.onFixedUpdatePost(1 / 60);
    expect(tickFixed).toHaveBeenCalledTimes(1);
    expect(renderDes).toHaveBeenCalledTimes(10);
    internals.attachedKind = null;
    internals.attachedDes = null;
  });
});
