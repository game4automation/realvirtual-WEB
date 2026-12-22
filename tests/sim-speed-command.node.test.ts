// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2676 9.4 (F3, D3, T1, T3) — the speed command `sim.speedOverride`:
 *  - one span [0.25, 20] for every origin (ui / mcp, commands-mcp 1), old values mapped (T3:
 *    0 = pause and the factor stays, < 0.25 -> 0.25, > 20 -> 20), negative values refused;
 *  - the live warning (T1) is in the RESULT while a real controller drives the model;
 *  - `sim.clock.get` reports requested (`targetFactor`) and reached (`reachedFactor`);
 *  - the toolbar readout `requested → reached` (pure part of F4);
 *  - the AI help paragraph that replaced the toolbar PLC hint.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SIMULATION_RAW from '../src/plugins/mcp-bridge/help/simulation.md?raw';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { getDriveSpeedOverride, setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { USER_PAUSE_REASON } from '../src/core/engine/rv-constants';
import {
  ensureSimCommandsRegistered, speedLiveControlled, speedRequest, SPEED_LIVE_WARNING, SPEED_MAX, SPEED_MIN,
} from '../src/plugins/sim-controller/sim-commands';
import { simClockGet, type SimClockReading } from '../src/plugins/sim-controller/sim-clock-get';
import { speedReadout } from '../src/plugins/sim-controller/sim-load-format';
import type { ConnectionModeState } from '../src/core/engine/rv-connection-mode';

vi.mock('../src/core/hmi/rv-command-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});

type Live = Partial<ConnectionModeState> | null;

function fakeViewer(live: Live = null) {
  const reasons = new Set<string>();
  return {
    modes: { activeMode: 'hmi' },
    followerMode: { active: false },
    get isSimulationPaused() { return reasons.size > 0; },
    get simulationPauseReasons() { return [...reasons]; },
    setSimulationPaused(reason: string, paused: boolean) { if (paused) reasons.add(reason); else reasons.delete(reason); },
    simTime: 3, fixedStepCount: 180,
    simulationKernel: { desControl: () => null },
    connectionMode: live ? { state: { mode: 'Simulation', takeover: false, held: false, interfaceConnected: false, ...live } } : undefined,
  } as unknown as RVViewer & { simLoad?: unknown };
}

async function speed(viewer: RVViewer, factor: unknown, origin: 'ui' | 'mcp' = 'mcp') {
  return commandRegistry.execute<Record<string, unknown>>('sim.speedOverride', { factor }, { origin, viewer });
}

beforeEach(() => { setDriveSpeedOverride(1); ensureSimCommandsRegistered(commandRegistry); });
afterEach(() => { setDriveSpeedOverride(1); });

describe('sim.speedOverride — span and old values (T3, D3)', () => {
  it('maps every value into [0.25, 20], 0 = pause', () => {
    expect([SPEED_MIN, SPEED_MAX]).toEqual([0.25, 20]);
    expect(speedRequest(0)).toBeNull();
    expect(speedRequest(0.1)).toBe(0.25);
    expect(speedRequest(4)).toBe(4);
    expect(speedRequest(20)).toBe(20);
    expect(speedRequest(100)).toBe(20);
  });

  for (const origin of ['ui', 'mcp'] as const) {
    it(`the same rule for origin ${origin}`, async () => {
      const v = fakeViewer();
      expect(await speed(v, 50, origin)).toEqual({ ok: true, value: { factor: 20, requested: 50 } });
      expect(getDriveSpeedOverride()).toBe(20);
      expect(await speed(v, 0.1, origin)).toEqual({ ok: true, value: { factor: 0.25, requested: 0.1 } });
      expect(await speed(v, 4, origin)).toEqual({ ok: true, value: { factor: 4 } });
      const refused = await speed(v, -1, origin);
      expect(refused.ok).toBe(false);
      expect(getDriveSpeedOverride()).toBe(4);
    });
  }

  it('0 pauses through the user pause reason and keeps the factor', async () => {
    const v = fakeViewer();
    await speed(v, 5);
    expect(await speed(v, 0)).toEqual({ ok: true, value: { factor: 5, paused: true } });
    expect(v.simulationPauseReasons).toContain(USER_PAUSE_REASON);
    expect(getDriveSpeedOverride()).toBe(5);
  });
});

describe('sim.speedOverride — live warning in the result (T1)', () => {
  it('a taken-over or connected PLC interface is live; held Simulation is not', () => {
    expect(speedLiveControlled(fakeViewer())).toBe(false);
    expect(speedLiveControlled(fakeViewer({ takeover: true, mode: 'PLC' }))).toBe(true);
    expect(speedLiveControlled(fakeViewer({ interfaceConnected: true, mode: 'PLC' }))).toBe(true);
    expect(speedLiveControlled(fakeViewer({ interfaceConnected: true, mode: 'PLC', held: true }))).toBe(false);
    expect(speedLiveControlled(fakeViewer({ interfaceConnected: true, mode: 'Simulation' }))).toBe(false);
  });

  it('allowed with a warning above and below x1, none at x1 or without a controller', async () => {
    const live = fakeViewer({ takeover: true, mode: 'PLC' });
    expect(await speed(live, 4)).toEqual({ ok: true, value: { factor: 4, warning: SPEED_LIVE_WARNING } });
    expect(await speed(live, 0.5)).toEqual({ ok: true, value: { factor: 0.5, warning: SPEED_LIVE_WARNING } });
    expect(await speed(live, 1)).toEqual({ ok: true, value: { factor: 1 } });
    expect(await speed(fakeViewer(), 4)).toEqual({ ok: true, value: { factor: 4 } });
  });
});

describe('sim.clock.get — requested and reached (F3)', () => {
  const read = (v: RVViewer): SimClockReading => simClockGet.run({ viewer: v } as never, {} as never) as SimClockReading;

  it('reached is the fresh loop pace; null without a fresh measurement or while paused', () => {
    setDriveSpeedOverride(20);
    const v = fakeViewer();
    expect(read(v)).toMatchObject({ factor: 20, targetFactor: 20, reachedFactor: null });
    (v as { simLoad?: unknown }).simLoad = { active: true, sampleAtMs: performance.now(), loopPace: 7.3456 };
    expect(read(v)).toMatchObject({ targetFactor: 20, reachedFactor: 7.346 });
    (v as { simLoad?: unknown }).simLoad = { active: true, sampleAtMs: performance.now() - 5000, loopPace: 7 };
    expect(read(v).reachedFactor).toBeNull();
    (v as { simLoad?: unknown }).simLoad = { active: true, sampleAtMs: performance.now(), loopPace: 7 };
    v.setSimulationPaused('x', true);
    expect(read(v).reachedFactor).toBeNull();
  });
});

describe('toolbar readout requested → reached (F4, T4)', () => {
  it('x1 without overload shows only the factor; otherwise requested → reached', () => {
    expect(speedReadout(1, null).label).toBe('1×');
    expect(speedReadout(1, 1.0, 1)).toMatchObject({ label: '1×', slow: false });
    expect(speedReadout(4, 3.98, 0.995)).toMatchObject({ label: '4× → 4.0×', slow: false });
    expect(speedReadout(20, 7.3, 0.365)).toMatchObject({ label: '20× → 7.3×', slow: true, requested: 20, reached: 7.3 });
    expect(speedReadout(1, 0.6, 0.6)).toMatchObject({ label: '1× → 0.6×', slow: true });
    expect(speedReadout(0.25, null)).toMatchObject({ label: '0.25×', slow: false, reached: null });
  });
});

describe('AI help (the toolbar PLC hint is gone, plan-2676 P2)', () => {
  it('web_help("simulation") carries the time-scale paragraph with span, old values and live warning', () => {
    const help = SIMULATION_RAW.replace(/\r\n/g, '\n');
    const start = help.indexOf('## Simulation speed (time scale');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = help.slice(start, help.indexOf('\n## Drive not moving', start));
    expect(body).toContain('60 PLC scans');
    expect(body).toContain('sim.speedOverride');
    expect(body).toContain('0.25');
    expect(body).toContain('20');
    expect(body).toContain('warning');
    expect(body).toContain('reachedFactor');
  });
});
