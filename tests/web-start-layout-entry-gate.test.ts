// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { isUsageLocked, reserveUsageGate, settleUsageGate } from '../src/core/hmi/usage-gate';
import { getProblems } from '../src/core/hmi/problems-store';
import { applyFixture } from './helpers/start-layout-apply-fixture';
import { useDesktopViewport } from './helpers/compact-viewport';
useDesktopViewport();

const LAYOUT = {
  Panels: [{ Kind: 'problems', Open: true, X: 10, Y: 20, W: 300, H: 200 }],
  UseCamera: true, CameraPosition: { x: 1000, y: 2000, z: 3000 }, CameraTarget: { x: 0, y: 0, z: 0 },
  SimState: 'play',
};
const ids = (calls: { id: string }[]) => calls.map(c => c.id);
const setWebdriver = (value: boolean) => Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => value });
const originalUrl = location.href;

beforeEach(() => setWebdriver(false));
afterEach(() => { settleUsageGate(); history.replaceState(null, '', originalUrl); });

describe('start layout and URL arrival (plan-2299)', () => {
  it('an explicit ?view preset skips ONLY the camera and reports it', async () => {
    history.replaceState(null, '', `${location.pathname}?view=iso`);
    const f = applyFixture(LAYOUT);
    const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(ids(f.calls)).not.toContain('camera.setPose');
    expect(ids(f.calls)).toEqual(['workspace.setMode', 'ui.panel', 'ui.panel.open', 'group.isolate', 'sim.playPause']);
    expect(report.skipped).toEqual([{ what: 'camera', reason: 'URL view preset' }]);
    expect(getProblems().some(p => p.code === 'start-layout-skipped' && p.title.includes('camera') && p.title.includes('URL view preset'))).toBe(true);
  });
  it('without a view preset (or with an unknown one) the layout camera applies', async () => {
    history.replaceState(null, '', `${location.pathname}?view=nonsense`);
    const f = applyFixture(LAYOUT);
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(ids(f.calls)).toContain('camera.setPose');
  });
  it('a layout play next to the entry=usecase play is one idempotent play and never resets', async () => {
    history.replaceState(null, '', `${location.pathname}?entry=usecase`);
    const f = applyFixture(LAYOUT);
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    // The entry arrival issues the same explicit command (main.ts applyEntryArrival).
    await f.context.executeLayoutCommand('sim.playPause', { paused: false });
    const plays = f.calls.filter(c => c.id === 'sim.playPause');
    expect(plays.map(c => c.args)).toEqual([{ paused: false }, { paused: false }]);
    expect(ids(f.calls)).not.toContain('sim.reset');
  });
});

describe('start layout behind the terms gate (demo bundle mode)', () => {
  it('opens windows and camera behind the dialog, starts the simulation only after Accept', async () => {
    reserveUsageGate(); expect(isUsageLocked()).toBe(true);
    const f = applyFixture(LAYOUT);
    const pending = applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    await new Promise(r => setTimeout(r, 30));
    expect(ids(f.calls)).toEqual(['workspace.setMode', 'ui.panel', 'ui.panel.open', 'camera.setPose', 'group.isolate']);
    expect(ids(f.calls)).not.toContain('sim.playPause');
    settleUsageGate();
    await pending;
    expect(ids(f.calls).at(-1)).toBe('sim.playPause');
    expect(f.calls.at(-1)?.args).toEqual({ paused: false });
  });
  it('stops waiting when the document changes behind the dialog', async () => {
    reserveUsageGate();
    const f = applyFixture(LAYOUT);
    const pending = applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    await new Promise(r => setTimeout(r, 30));
    f.context.documentOpenId = 2;
    settleUsageGate();
    expect((await pending).aborted).toBe(true);
    expect(ids(f.calls)).not.toContain('sim.playPause');
  });
});
