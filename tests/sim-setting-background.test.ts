// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 F7 — *Keep simulating in background* (default on). Off = today's
 * behaviour: the clock source is stopped and a stalled page does not simulate.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import type { SimClockSource } from '../src/core/engine/rv-sim-clock';
import {
  getSimBackgroundSettings,
  parseStoredSimBackgroundSettings,
  setKeepSimulatingInBackground,
  subscribeSimBackgroundSettings,
} from '../src/core/sim-background-settings-store';
import viewerSourceFacade from '../src/core/rv-viewer.ts?raw';
import embedSource from '../src/embed/rv-embed-viewer.ts?raw';
import simulationTabSource from '../src/core/hmi/settings/SimulationTab.tsx?raw';

const viewerSource = [viewerSourceFacade, ...Object.values(import.meta.glob<string>(['../src/core/viewer/*.ts', '../src/core/rv-viewer-features.ts'], { query: '?raw', import: 'default', eager: true }))].join('\n');

class FakeClock implements SimClockSource {
  running = false;
  start(): void { this.running = true; }
  stop(): void { this.running = false; }
  dispose(): void { this.running = false; }
}

function stalledLoop() {
  let wall = 50;
  let steps = 0;
  const loop = new SimulationLoop({ setAnimationLoop: () => {} });
  loop.wallClock = () => wall;
  loop.onFixedUpdate = () => { steps++; };
  const clock = new FakeClock();
  loop.setClockSource(clock);
  return {
    loop, clock,
    get steps() { return steps; },
    tick(seconds: number) { wall += seconds; loop.tickFromClock(); },
  };
}

afterEach(() => {
  setKeepSimulatingInBackground(true);
});

describe('Keep simulating in background — preference', () => {
  it('defaults to on and survives malformed storage', () => {
    expect(parseStoredSimBackgroundSettings(null)).toEqual({ keepSimulatingInBackground: true });
    expect(parseStoredSimBackgroundSettings('{oops')).toEqual({ keepSimulatingInBackground: true });
    expect(parseStoredSimBackgroundSettings('{"keepSimulatingInBackground":"no"}'))
      .toEqual({ keepSimulatingInBackground: true });
    expect(parseStoredSimBackgroundSettings('{"keepSimulatingInBackground":false}'))
      .toEqual({ keepSimulatingInBackground: false });
  });

  it('persists and notifies once per change', () => {
    let calls = 0;
    const off = subscribeSimBackgroundSettings(() => calls++);
    setKeepSimulatingInBackground(false);
    setKeepSimulatingInBackground(false);
    expect(calls).toBe(1);
    expect(getSimBackgroundSettings().keepSimulatingInBackground).toBe(false);
    expect(JSON.parse(localStorage.getItem('rv-sim-background-settings') ?? 'null'))
      .toEqual({ keepSimulatingInBackground: false });
    off();
  });
});

describe('Keep simulating in background — loop behaviour', () => {
  it('off: a stalled page does not simulate and the clock source is stopped', () => {
    const h = stalledLoop();
    h.loop.backgroundClockEnabled = false;
    h.loop.start();
    expect(h.clock.running).toBe(false);
    for (let i = 0; i < 30; i++) h.tick(0.05);
    expect(h.steps).toBe(0);
    expect(h.loop.clockTicks).toBe(0);
  });

  it('on (default): the same stalled page simulates', () => {
    const h = stalledLoop();
    expect(h.loop.backgroundClockEnabled).toBe(true);
    h.loop.start();
    expect(h.clock.running).toBe(true);
    for (let i = 0; i < 30; i++) h.tick(0.05);
    expect(h.steps).toBeGreaterThan(60);
  });

  it('switching while running starts and stops the clock immediately', () => {
    const h = stalledLoop();
    h.loop.start();
    h.loop.backgroundClockEnabled = false;
    expect(h.clock.running).toBe(false);
    expect(h.loop.clockDriving).toBe(false);
    h.loop.backgroundClockEnabled = true;
    expect(h.clock.running).toBe(true);
    h.loop.stop();
    h.loop.backgroundClockEnabled = false;
    h.loop.backgroundClockEnabled = true;
    expect(h.clock.running).toBe(false); // a stopped loop never starts its clock
  });

  it('viewer, embed and the Simulation tab are wired to the preference', () => {
    for (const src of [viewerSource, embedSource]) {
      expect(src).toContain('getSimBackgroundSettings().keepSimulatingInBackground');
      expect(src).toContain('subscribeSimBackgroundSettings(');
      expect(src).toContain('setClockSource(');
    }
    expect(simulationTabSource).toContain('Keep simulating in background');
    // The switch is a view of the registered command (commands-mcp 4), not a direct store write.
    expect(simulationTabSource).toContain("commandRegistry.execute('sim.backgroundSimulation.set'");
    expect(simulationTabSource).not.toContain('setKeepSimulatingInBackground(');
  });
});
