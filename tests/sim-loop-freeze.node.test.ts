// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { wireLoadMeterVisibility } from '../src/core/engine/rv-sim-load-visibility';
import { getProblems, clearAllProblems } from '../src/core/hmi/problems-store';

function harness() {
  let wall = 10;
  let frame: ((t: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop: cb => { frame = cb; } });
  loop.wallClock = () => wall;
  const doc = new EventTarget() as Document;
  const abort = new AbortController();
  wireLoadMeterVisibility(loop, doc, abort.signal);
  loop.start(); frame!(wall * 1000);
  return { loop, doc, abort, advance(dt: number) { wall += dt; }, tick(dt: number) { wall += dt; loop.tickFromClock(); } };
}

describe('browser suspension', () => {
  it.each([false, true])('drops a gap without a burst (freeze event: %s)', freeze => {
    clearAllProblems();
    const h = harness();
    const step = vi.fn(); h.loop.onFixedUpdate = step;
    try {
      h.tick(0.12); step.mockClear();
      if (freeze) h.doc.dispatchEvent(new Event('freeze'));
      h.tick(30);
      expect(step.mock.calls.length).toBeLessThanOrEqual(6);
      expect(h.loop.lostSimSeconds).toBeGreaterThan(29);
      if (freeze) expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({
        code: 'sim-browser-paused', title: 'Simulation paused by the browser',
        detail: expect.stringContaining('chrome://settings/performance'),
      })]));
      else expect(getProblems().some(p => p.code === 'sim-browser-paused')).toBe(false);
      step.mockClear(); h.tick(0);
      expect(step).not.toHaveBeenCalled();
      h.abort.abort();
      expect(h.loop.onBrowserPause).toBeNull();
    } finally { h.abort.abort(); h.loop.stop(); clearAllProblems(); }
  });
  it('hidden tab (visibilitychange + document.hidden) still raises the problem', () => {
    clearAllProblems();
    const h = harness();
    let isHidden = false;
    Object.defineProperty(h.doc, 'hidden', { configurable: true, get: () => isHidden });
    try {
      h.tick(0.12);
      isHidden = true; h.doc.dispatchEvent(new Event('visibilitychange'));
      h.tick(30);
      expect(getProblems().some(p => p.code === 'sim-browser-paused')).toBe(true);
    } finally { h.abort.abort(); h.loop.stop(); clearAllProblems(); }
  });
  it('hidden then visible again before the gap is booked still raises it', () => {
    clearAllProblems();
    const h = harness();
    let isHidden = false;
    Object.defineProperty(h.doc, 'hidden', { configurable: true, get: () => isHidden });
    try {
      h.tick(0.12);
      isHidden = true; h.doc.dispatchEvent(new Event('visibilitychange'));
      h.advance(5);
      isHidden = false; h.doc.dispatchEvent(new Event('visibilitychange'));
      h.tick(0);
      expect(getProblems().some(p => p.code === 'sim-browser-paused')).toBe(true);
    } finally { h.abort.abort(); h.loop.stop(); clearAllProblems(); }
  });
  it.each([false, true])('visible main-thread stall raises no problem (first clock tick: %s)', firstTick => {
    clearAllProblems();
    const h = harness();
    try {
      if (firstTick) h.loop.setClockSource({ running: true, start() {}, stop() {}, dispose() {} });
      if (!firstTick) h.tick(0.12);
      h.tick(firstTick ? 0.6 : 0.8);
      expect(h.loop.lostSimSeconds).toBeGreaterThan(firstTick ? 0.4 : 0.6);
      expect(getProblems().some(p => p.code === 'sim-browser-paused')).toBe(false);
    } finally { h.abort.abort(); h.loop.stop(); clearAllProblems(); }
  });
  it.each([false, true])('requires visibility evidence inside the gap window (recent: %s)', recent => {
    clearAllProblems();
    const h = harness();
    try {
      h.tick(0.12);
      h.doc.dispatchEvent(new Event('visibilitychange'));
      for (let i = 0; i < 24; i++) h.tick(0.05);
      if (recent) h.doc.dispatchEvent(new Event('visibilitychange'));
      h.tick(0.8);
      expect(h.loop.lostSimSeconds).toBeGreaterThan(0.6);
      expect(getProblems().some(p => p.code === 'sim-browser-paused')).toBe(recent);
    } finally { h.abort.abort(); h.loop.stop(); clearAllProblems(); }
  });
  it('reports discard at boot', () => {
    clearAllProblems();
    const doc = new EventTarget() as Document;
    Object.defineProperty(doc, 'wasDiscarded', { value: true });
    const abort = new AbortController();
    wireLoadMeterVisibility(new SimulationLoop(), doc, abort.signal);
    expect(getProblems().some(p => p.code === 'sim-browser-discarded')).toBe(true);
    abort.abort(); clearAllProblems();
  });
});
