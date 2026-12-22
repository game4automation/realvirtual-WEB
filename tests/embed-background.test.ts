// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 finding 13 / audit C1 — the embed viewer gets the same hybrid
 * clock, but KEEPS its `document-hidden` pause: in a hidden tab a decorative
 * vignette stays paused and a clock tick only drains the accumulator. Without
 * that pause (a covered window the browser reports as visible) the clock
 * simulates. The clock follows the loop instance and is released on dispose.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import { getSharedSimClockHub } from '../src/core/engine/rv-sim-clock';
import embedElementSource from '../src/embed/rv-embed-element.ts?raw';

const viewers: RVEmbedViewer[] = [];
afterEach(() => { for (const v of viewers.splice(0)) v.dispose(); });

/** Drive the embed loop by its clock path with a controlled wall clock. No awaits
 *  between calls, so no real animation frame can interleave. */
function controlled(viewer: RVEmbedViewer) {
  let wall = 10_000;
  viewer.loop.wallClock = () => wall;
  return {
    stall(seconds: number) { wall += seconds; viewer.loop.tickFromClock(); },
  };
}

describe('embed background clock', () => {
  it('installs a clock source that follows the loop', () => {
    const viewer = new RVEmbedViewer({ width: 200, height: 120 });
    viewers.push(viewer);
    expect(viewer.loop.clockSource).not.toBeNull();
  });

  it('document-hidden keeps the vignette paused; clock ticks do nothing', () => {
    const viewer = new RVEmbedViewer({ width: 200, height: 120 });
    viewers.push(viewer);
    viewer.play();
    viewer.setPaused('document-hidden', true);
    const c = controlled(viewer);
    viewer.loop.start(); // re-baseline on the controlled wall clock (start is idempotent for the loop)
    const before = viewer.fixedTickCount;
    c.stall(0.5);
    for (let i = 0; i < 30; i++) c.stall(0.016);
    expect(viewer.fixedTickCount).toBe(before);
    expect(viewer.loop.pausedSeconds).toBeGreaterThan(0);
  });

  it('a covered but visible window: the clock simulates the vignette', () => {
    const viewer = new RVEmbedViewer({ width: 200, height: 120 });
    viewers.push(viewer);
    viewer.play();
    const c = controlled(viewer);
    viewer.loop.start();
    const before = viewer.fixedTickCount;
    c.stall(0.5);
    for (let i = 0; i < 30; i++) c.stall(0.016);
    expect(viewer.fixedTickCount - before).toBeGreaterThan(30);
  });

  it('releases its clock on dispose', () => {
    const hub = getSharedSimClockHub();
    const listenersBefore = hub.listenerCount;
    const viewer = new RVEmbedViewer({ width: 200, height: 120 });
    viewer.play();
    if (hub.failure === null) expect(hub.listenerCount).toBe(listenersBefore + 1);
    viewer.dispose();
    expect(viewer.loop.clockSource).toBeNull();
    expect(hub.listenerCount).toBe(listenersBefore);
  });

  it('the element still pauses on a hidden document (kept on purpose)', () => {
    expect(embedElementSource).toContain("setPaused('document-hidden', document.hidden)");
  });
});
