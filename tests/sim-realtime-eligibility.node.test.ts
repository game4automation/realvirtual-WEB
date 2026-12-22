// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import type { SimClockSource } from '../src/core/engine/rv-sim-clock';
import { SimClockHub } from '../src/core/engine/rv-sim-clock';
import { ConnectClockTickChannel, setConnectClockTickCapability } from '../src/interfaces/connect-clock-tick';
import { wireSimRealtime, readSimRealtimeClockStatus, REALTIME_BLOCK_OBSERVE_MS as REALTIME_MONITOR_MS, SIM_REALTIME_CADENCE_CODE } from '../src/core/engine/rv-sim-realtime';
import { applyConnectPerformanceFromHealth, resetConnectPerformance } from '../src/core/hmi/connect-performance';
import {
  adoptConnectDocumentLease, blockConnectDocumentValues, configureDocumentLease,
  connectModelValuesAllowed, resetConnectDocumentLease, setConnectWebDocument,
} from '../src/core/hmi/connect-document-lease';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';

const gateway = vi.hoisted(() => ({ state: 'connected', gatewayUnreachable: false, serverUrl: 'http://localhost:5100' }));
vi.mock('../src/core/hmi/connect-store', () => ({
  getConnectSnapshot: () => gateway,
  subscribeConnectStore: () => () => {},
}));

function harness(modelHz = 60, clockStream: () => ConnectClockTickChannel | null = () => null, hub?: SimClockHub) {
  let frame: ((time: number) => void) | null = null;
  const loop = new SimulationLoop({ setAnimationLoop(cb) { frame = cb; } });
  const clock: SimClockSource & { failed: boolean; running: boolean } = {
    running: false, failed: false,
    get state() { return this.failed ? 'failed' : this.running ? 'running' : 'stopped'; },
    start() { this.running = !this.failed; }, stop() { this.running = false; },
    dispose() { this.stop(); }, setIntervalMs: vi.fn(), setConnectTickEnabled: vi.fn(),
  };
  loop.setFixedTimeStepHz(modelHz);
  loop.wallClock = () => performance.now() / 1000;
  loop.setClockSource(clock);
  loop.start();
  frame!(0);
  let connected = true;
  const listeners = new Map<string, Set<() => void>>();
  const host = {
    loop, currentModelRoot: {} as object | null,
    on(event: string, cb: () => void) {
      let list = listeners.get(event);
      if (!list) listeners.set(event, list = new Set());
      list.add(cb);
      return () => { list.delete(cb); };
    },
  };
  const matrixAdvance = vi.fn();
  loop.onClockAdvance = matrixAdvance;
  const binding = wireSimRealtime(host, () => connected, clockStream, hub);
  const emit = (event: string) => { for (const cb of listeners.get(event) ?? []) cb(); };
  return {
    host, loop, clock, binding, emit, matrixAdvance,
    advance(ms: number) { vi.advanceTimersByTime(ms); loop.onClockAdvance?.(1); },
    setConnected(value: boolean) { connected = value; emit(value ? 'interface-connected' : 'interface-disconnected'); },
    dispose() { binding.dispose(); loop.stop(); },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  resetConnectPerformance(); resetConnectDocumentLease(); resetProblemsForTests();
  gateway.state = 'connected'; gateway.gatewayUnreachable = false;
  setConnectClockTickCapability(gateway.serverUrl, false);
});
afterEach(() => {
  resetConnectPerformance(); resetConnectDocumentLease(); resetProblemsForTests();
  vi.restoreAllMocks(); vi.useRealTimers();
});

describe('Realtime eligibility and viewer lifecycle', () => {
  it('requests ticks only with health capability, Realtime and ownership; retires each socket channel', () => {
    const send = vi.fn();
    let channel = new ConnectClockTickChannel(send);
    const hub = new SimClockHub(() => null, 16, () => {});
    const h = harness(60, () => channel, hub);
    try {
      applyConnectPerformanceFromHealth('Realtime');
      expect(send).not.toHaveBeenCalled(); // old gateway
      setConnectClockTickCapability(gateway.serverUrl, true);
      h.advance(100);
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 4 });
      expect(h.clock.setConnectTickEnabled).toHaveBeenLastCalledWith(true);
      configureDocumentLease(true);
      setConnectWebDocument({ projectId: 'p', documentId: 'other' });
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 0 });
      const doc = { projectId: 'p', documentId: 'ours' };
      adoptConnectDocumentLease('our-lease', doc, doc);
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 4 });
      applyConnectPerformanceFromHealth('High');
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 0 });
      applyConnectPerformanceFromHealth('Realtime');
      const old = channel;
      channel = new ConnectClockTickChannel(send);
      const disable = vi.spyOn(old, 'disable');
      h.advance(100);
      expect(disable).toHaveBeenCalledOnce();
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 4 });
      h.setConnected(false);
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 0 });
      h.setConnected(true);
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 4 });
      h.host.currentModelRoot = null; h.emit('model-cleared');
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 0 });
      expect(h.clock.setConnectTickEnabled).toHaveBeenLastCalledWith(false);
    } finally { h.dispose(); hub.dispose(); }
  });

  it('stops the gateway clock on hard fallback and retries only after a new selection', () => {
    setConnectClockTickCapability(gateway.serverUrl, true);
    applyConnectPerformanceFromHealth('Realtime');
    const send = vi.fn();
    const channel = new ConnectClockTickChannel(send);
    const hub = new SimClockHub(() => null, 16, () => {});
    const h = harness(500, () => channel, hub);
    try {
      const sample = h.loop.loadMeter.read();
      for (let i = 0; i < 25 && h.loop.clockPrimary; i++) {
        sample.active = true; sample.paceRatio = 0.7; sample.sampleAtMs = performance.now() + 250;
        h.advance(250);
      }
      expect(h.loop.clockPrimaryRequested).toBe(false);
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 0 });
      h.setConnected(false); h.setConnected(true);
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 0 });
      applyConnectPerformanceFromHealth('High'); applyConnectPerformanceFromHealth('Realtime');
      expect(send).toHaveBeenLastCalledWith({ type: 'clock', intervalMs: 4 });
    } finally { h.dispose(); hub.dispose(); }
  });

  it('reports level, target, effective rate and overload rung without changing simulation state', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness();
    const sample = h.loop.loadMeter.read();
    const read = () => readSimRealtimeClockStatus(h.loop);
    try {
      expect(read()).toMatchObject({ level: 'Realtime', targetHz: 250, effectiveHz: 250, ladderIndex: 0, downgradeReason: null });
      for (let i = 0; i < 80; i++) {
        sample.active = true; sample.paceRatio = 0.9; sample.sampleAtMs = performance.now() + REALTIME_MONITOR_MS;
        h.advance(REALTIME_MONITOR_MS);
      }
      const remainder = h.loop.accumulatorSeconds;
      expect(read()).toMatchObject({ targetHz: 250, effectiveHz: 60, ladderIndex: 2, downgradeReason: 'overload' });
      expect(h.loop.accumulatorSeconds).toBe(remainder);
      h.setConnected(false);
      expect(read()).toMatchObject({ effectiveHz: 60, ladderIndex: 2, downgradeReason: null });
      h.setConnected(true);
      expect(read().downgradeReason).toBe('overload');
      h.clock.failed = true; h.clock.running = false; h.loop.clockPrimaryController!.refresh();
      expect(read()).toMatchObject({ targetHz: 250, effectiveHz: 60, downgradeReason: 'worker-unavailable' });
      applyConnectPerformanceFromHealth('High');
      expect(read()).toMatchObject({ level: 'High', targetHz: 60, effectiveHz: 60, ladderIndex: 0, downgradeReason: null });
    } finally { h.dispose(); }
  });

  it('reports a 500 Hz model target and keeps its floor on worker failure', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness(500);
    try {
      expect(readSimRealtimeClockStatus(h.loop)).toMatchObject({ targetHz: 500, effectiveHz: 500, ladderIndex: 0 });
      h.clock.failed = true; h.clock.running = false; h.loop.clockPrimaryController!.refresh();
      expect(readSimRealtimeClockStatus(h.loop)).toMatchObject({ targetHz: 500, effectiveHz: 500, downgradeReason: 'worker-unavailable' });
    } finally { h.dispose(); }
  });

  it('warns once about a measured slow 4 ms clock without lowering the step rate and retires on load', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness();
    let held: boolean | null = null;
    h.clock.wakeCadence = () => ({ intervalMs: 4, achievedHz: held === null ? null : 64, held });
    try {
      h.advance(REALTIME_MONITOR_MS);
      expect(getProblems()).toEqual([]); // warming up is not a failure
      held = false;
      h.loop.setPaused('test', true);
      h.advance(REALTIME_MONITOR_MS);
      expect(getProblems()).toEqual([]);
      h.loop.setPaused('test', false);
      h.advance(REALTIME_MONITOR_MS);
      expect(getProblems()).toHaveLength(1);
      expect(getProblems()[0]).toMatchObject({ code: SIM_REALTIME_CADENCE_CODE, severity: 'warning' });
      expect(getProblems()[0].title).toMatch(/4 ms.*64 wakes\/s/);
      expect(getProblems()[0].detail).toContain('The tab is not visible or the window is minimized; the gateway tick signal is unavailable.');
      expect(h.loop.fixedTimeStepHz).toBe(250);
      const first = getProblems()[0];
      h.advance(1000);
      expect(getProblems()[0]).toBe(first);
      h.emit('model-loaded');
      expect(getProblems()).toEqual([]);
      held = true;
      h.advance(REALTIME_MONITOR_MS);
      expect(getProblems()).toEqual([]);
      held = false;
      h.advance(REALTIME_MONITOR_MS);
      expect(getProblems()).toHaveLength(1);
      applyConnectPerformanceFromHealth('High');
      expect(getProblems()).toEqual([]);
    } finally { h.dispose(); }
  });

  it.each(['host without document', 'projectScoped', 'older gateway'])('allows %s without a lease id', mode => {
    configureDocumentLease(mode !== 'older gateway', mode === 'projectScoped');
    expect(connectModelValuesAllowed()).toBe(true);
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness();
    try { expect(h.loop.fixedTimeStepHz).toBe(250); expect(h.loop.clockPrimary).toBe(true); }
    finally { h.dispose(); }
  });

  it('denies another document or tab and reacts to permission changes on the current connection', () => {
    configureDocumentLease(true);
    setConnectWebDocument({ projectId: 'project', documentId: 'other' });
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness();
    try {
      expect(h.loop.fixedTimeStepHz).toBe(60);
      const document = { projectId: 'project', documentId: 'model' };
      adoptConnectDocumentLease('ours', document, document);
      expect(h.loop.fixedTimeStepHz).toBe(250);
      blockConnectDocumentValues();
      expect(h.loop.fixedTimeStepHz).toBe(60);
      expect(h.loop.clockPrimaryRequested).toBe(false);
    } finally { h.dispose(); }
  });

  it('overlays only a connected model stream and returns to its authored rate', () => {
    const h = harness(100);
    try {
      applyConnectPerformanceFromHealth('Realtime');
      expect(h.loop.fixedTimeStepHz).toBe(250);
      h.setConnected(false);
      expect(h.loop.fixedTimeStepHz).toBe(100);
      h.setConnected(true);
      expect(h.loop.fixedTimeStepHz).toBe(250);
      gateway.gatewayUnreachable = true;
      h.advance(REALTIME_MONITOR_MS);
      expect(h.loop.fixedTimeStepHz).toBe(100);
      gateway.gatewayUnreachable = false;
      h.advance(REALTIME_MONITOR_MS);
      expect(h.loop.fixedTimeStepHz).toBe(250);
      applyConnectPerformanceFromHealth('High');
      expect(h.loop.fixedTimeStepHz).toBe(100);
      expect(h.loop.clockPrimaryRequested).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { h.dispose(); }
  });

  it('keeps the model floor and remainder when the worker fails or the model rate changes', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness(500);
    try {
      h.loop.wallClock = () => 0.001;
      h.loop.tickFromClock();
      const remainder = h.loop.accumulatorSeconds;
      expect(remainder).toBeGreaterThan(0);
      h.clock.failed = true; h.clock.running = false;
      h.loop.clockPrimaryController!.refresh();
      expect(h.loop.fixedTimeStepHz).toBe(500);
      expect(h.loop.accumulatorSeconds).toBe(remainder);
      h.binding.applyModelHz(1000);
      expect(h.loop.fixedTimeStepHz).toBe(1000);
      expect(h.loop.accumulatorSeconds).toBe(remainder);
    } finally { h.dispose(); }
  });

  it('keeps a downgrade across reconnect and recovery, and resets it only on a new level or model', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness();
    const sample = h.loop.loadMeter.read();
    const observeFor = (ms: number, pace: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += REALTIME_MONITOR_MS) {
        sample.active = true; sample.paceRatio = pace; sample.sampleAtMs = performance.now() + REALTIME_MONITOR_MS;
        h.advance(REALTIME_MONITOR_MS);
      }
    };
    try {
      h.loop.wallClock = () => 0.001;
      h.loop.tickFromClock();
      const remainder = h.loop.accumulatorSeconds;
      h.loop.wallClock = () => performance.now() / 1000;
      observeFor(4000, 0.9);
      expect(h.loop.fixedTimeStepHz).toBe(100);
      expect(h.loop.accumulatorSeconds).toBe(remainder);
      expect(getProblems()[0]).toMatchObject({ code: 'sim-realtime-downgraded', title: 'Simulation step reduced to 100 Hz.' });
      observeFor(5000, 1);
      expect(h.loop.fixedTimeStepHz).toBe(100);
      h.binding.applyModelHz(60); // a simulation reset is not a new model
      expect(h.loop.fixedTimeStepHz).toBe(100);
      h.setConnected(false); expect(h.loop.fixedTimeStepHz).toBe(60);
      h.setConnected(true); expect(h.loop.fixedTimeStepHz).toBe(100);
      applyConnectPerformanceFromHealth('High');
      expect(getProblems()).toEqual([]);
      applyConnectPerformanceFromHealth('Realtime');
      expect(h.loop.fixedTimeStepHz).toBe(250);
      observeFor(4000, 0.9);
      expect(h.loop.fixedTimeStepHz).toBe(100);
      h.emit('model-loaded');
      expect(h.loop.fixedTimeStepHz).toBe(250);
      expect(getProblems()).toEqual([]);
    } finally { h.dispose(); }
  });

  it('breaks the overload hold while paused or hidden with background simulation disabled', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness();
    const sample = h.loop.loadMeter.read();
    const observeFor = (ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += REALTIME_MONITOR_MS) {
        sample.active = true; sample.paceRatio = 0.9; sample.sampleAtMs = performance.now() + REALTIME_MONITOR_MS;
        h.advance(REALTIME_MONITOR_MS);
      }
    };
    try {
      observeFor(3000);
      h.loop.setPaused('test', true); observeFor(5000);
      expect(h.loop.fixedTimeStepHz).toBe(250);
      h.loop.setPaused('test', false); observeFor(3000);
      expect(h.loop.fixedTimeStepHz).toBe(250);
      h.loop.pageHidden = () => true; h.loop.backgroundClockEnabled = false;
      observeFor(5000);
      expect(h.loop.fixedTimeStepHz).toBe(250);
      h.loop.pageHidden = () => false;
      observeFor(3000);
      expect(h.loop.fixedTimeStepHz).toBe(250);
      observeFor(1000);
      expect(h.loop.fixedTimeStepHz).toBe(100);
    } finally { h.dispose(); }
  });

  it('reports overload at the model floor once and clears findings at the next load', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness(500);
    const sample = h.loop.loadMeter.read();
    try {
      for (let i = 0; i < 50; i++) {
        sample.active = true; sample.paceRatio = 0.9; sample.sampleAtMs = performance.now() + REALTIME_MONITOR_MS;
        h.advance(REALTIME_MONITOR_MS);
      }
      expect(h.loop.fixedTimeStepHz).toBe(500);
      expect(getProblems().map(p => p.code)).toEqual(['sim-realtime-model-overload']);
      expect(getProblems()[0].title).toContain('500 Hz');
      h.host.currentModelRoot = null; h.emit('model-cleared');
      expect(getProblems()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(h.loop.fixedTimeStepHz).toBe(60);
      h.host.currentModelRoot = {}; h.binding.applyModelHz(100); h.emit('model-loaded');
      expect(h.loop.fixedTimeStepHz).toBe(250);
    } finally { h.dispose(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never makes an overload decision from the eligibility timer', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness();
    try {
      const sample = h.loop.loadMeter.read();
      for (let i = 0; i < 100; i++) {
        sample.active = true; sample.paceRatio = 0.1; sample.sampleAtMs = performance.now() + 250;
        vi.advanceTimersByTime(250); // no clock blocks
      }
      expect(h.loop.fixedTimeStepHz).toBe(250);
      expect(getProblems()).toEqual([]);
    } finally { h.dispose(); }
  });

  it.each(['ticks', 'budget'])('downgrades from real clock blocks under %s overload with every timer removed', cause => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness();
    vi.clearAllTimers();
    let cpu = 0;
    h.clock.staleTickRatio = () => cause === 'ticks' ? 0.5 : 0;
    h.loop.stepClock = () => cpu;
    h.loop.onFixedUpdate = () => {
      if (cause === 'budget') { cpu += 5; vi.advanceTimersByTime(5); }
    };
    try {
      for (let i = 0; i < 2000 && h.loop.fixedTimeStepHz === 250; i++) {
        vi.advanceTimersByTime(cause === 'budget' ? 100 : 4);
        h.loop.tickFromClock();
      }
      expect(h.loop.fixedTimeStepHz).toBe(100);
      expect(h.matrixAdvance).toHaveBeenCalled();
      expect(getProblems().find(p => p.code === 'sim-realtime-downgraded')?.detail)
        .toContain(cause === 'ticks' ? 'Ticks discarded' : 'Step budget reached');
      expect(vi.getTimerCount()).toBe(0);
      h.binding.dispose();
      expect(h.loop.onClockAdvance).toBe(h.matrixAdvance);
    } finally { h.dispose(); }
  });

  it.each([30, 60, 500])('falls back from real overloaded blocks at max(60, %i) Hz and never automatically retries', modelHz => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness(modelHz);
    vi.clearAllTimers();
    let cpu = 0;
    h.loop.stepClock = () => cpu;
    h.loop.onFixedUpdate = () => { cpu += 25; vi.advanceTimersByTime(25); };
    try {
      let beforeRemainder = -1;
      const switchRate = h.loop.switchFixedTimeStepHz.bind(h.loop);
      vi.spyOn(h.loop, 'switchFixedTimeStepHz').mockImplementation(hz => {
        beforeRemainder = h.loop.accumulatorSeconds;
        return switchRate(hz);
      });
      for (let i = 0; i < 4000 && h.loop.clockPrimary; i++) {
        vi.advanceTimersByTime(4);
        h.loop.tickFromClock();
      }
      expect(h.loop.clockPrimaryRequested).toBe(false);
      expect(h.loop.clockPrimary).toBe(false);
      expect(h.loop.fixedTimeStepHz).toBe(Math.max(60, modelHz));
      if (beforeRemainder >= 0) expect(h.loop.accumulatorSeconds).toBe(beforeRemainder);
      expect(readSimRealtimeClockStatus(h.loop).downgradeReason).toBe('overload-fallback');
      expect(getProblems().find(p => p.code === 'sim-realtime-fallback')?.title).toContain('frame-driven');
      h.loop.onFixedUpdate = () => {};
      h.setConnected(false); h.setConnected(true);
      h.binding.applyModelHz(modelHz);
      expect(h.loop.clockPrimaryRequested).toBe(false);
      h.emit('model-loaded');
      expect(h.loop.clockPrimary).toBe(true);
      expect(getProblems()).toEqual([]);
    } finally { h.dispose(); }
  });

  it('keeps a nonzero remainder at hard fallback and preserves its warning through model-rate edits', () => {
    applyConnectPerformanceFromHealth('Realtime');
    const h = harness(500);
    try {
      vi.advanceTimersByTime(1);
      h.loop.tickFromClock(); // half of a 500 Hz step
      const remainder = h.loop.accumulatorSeconds;
      expect(remainder).toBeCloseTo(0.001, 9);
      const sample = h.loop.loadMeter.read();
      for (let i = 0; i < 25 && h.loop.clockPrimary; i++) {
        sample.active = true; sample.paceRatio = 0.7; sample.sampleAtMs = performance.now() + 250;
        h.advance(250);
      }
      expect(h.loop.clockPrimaryRequested).toBe(false);
      expect(h.loop.fixedTimeStepHz).toBe(500);
      expect(h.loop.accumulatorSeconds).toBe(remainder);
      h.binding.applyModelHz(1000);
      expect(h.loop.fixedTimeStepHz).toBe(1000);
      expect(h.loop.clockPrimaryRequested).toBe(false);
      expect(h.loop.accumulatorSeconds).toBe(remainder);
      expect(getProblems().some(p => p.code === 'sim-realtime-fallback')).toBe(true);
    } finally { h.dispose(); }
  });
});
