// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2319 §9.5 — lockout (F6, R4, SOL #4/#5, R2 #1) and the Done pulse (F7,
 * SOL #6, R2 #4).
 *
 * The edge/lockout cases run on the narrow rig (real store, re-apply registry,
 * command registry and runtime; its `resetSimulation()` mirrors RVViewer's event
 * order). The structural transaction, the refused command and the paused default
 * clock run on a real viewer. The event-driven Done pulse runs on a real
 * `DESRunner` facade (Animated, FastForward across the deadline, Step).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireRunLease, type RunLease } from '../src/core/hmi/rv-run-lease';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { slotFeedbackSource } from '../src/core/engine/rv-slot-io';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { SIMULATION_RESET_PARTICIPANT, SIMULATION_RESET_SNAPSHOT_PENDING_CODE } from '../src/features/simulation-reset-runtime';
import { clearProblemsOfCode, getProblems } from '../src/core/hmi/problems-store';
import { snapshotUserMessage } from '../src/core/sdk/rv-des-snapshot-messages';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { cycleRunnerFixture } from './des/cycle-runner-fixture';
import {
  DONE, REQUEST, countResets, flush, installTestRuntime, plcWriter, resetComponentsOf, resetFixtureGlb, resetRig, runtimeOf,
  type ResetRig,
} from './helpers/simulation-reset-fixture';

let handle: TestViewerHandle | null = null;
let lease: RunLease | null = null;
const rigs: ResetRig[] = [];
afterEach(() => {
  lease?.release(); lease = null;
  for (const r of rigs.splice(0)) r.dispose();
  handle?.dispose(); handle = null;
  vi.restoreAllMocks();
});

function rig(): ResetRig {
  const r = resetRig();
  rigs.push(r);
  return r;
}

/** Writes false then true (one genuine rising edge) and lets the job run. */
async function edge(r: ResetRig): Promise<void> {
  r.plc.set(REQUEST, false);
  r.plc.set(REQUEST, true);
  await flush();
}

describe('lockout after a reset (§9.5, F6/R4)', () => {
  it('a request that stays or comes back true without a low in between never resets twice', async () => {
    const r = rig(); r.add('Reset');
    await edge(r);
    expect(r.viewer.resetCalls).toBe(1);
    r.plc.set(REQUEST, true); // ST writes TRUE again right after the cold start
    await flush();
    r.reapply.reapplyAll();
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
  });

  for (const minInterval of [0, 1]) {
    it(`a low during the reset phase (PLC start value) does not arm, also with MinInterval = ${minInterval}`, async () => {
      const r = rig(); r.add('Reset', { minInterval });
      // The cold start writes the start value FALSE inside the reset handlers.
      r.viewer.on('simulation-reset', () => { r.plc.set(REQUEST, false); });
      r.plc.set(REQUEST, true);
      await flush();
      expect(r.viewer.resetCalls).toBe(1);
      expect(r.store.get(REQUEST)).toBe(false);
      r.clock.wall += 5000; // well past MinInterval
      r.plc.set(REQUEST, true); // the program sets it again at once
      await flush();
      expect(r.viewer.resetCalls).toBe(1);
      expect(r.runtime.isArmed(r.runtime.instances[0])).toBe(false);
    });
  }

  it('a low after the reset arms; a rise after MinInterval resets again, a rise before it does not', async () => {
    const r = rig(); const c = r.add('Reset', { minInterval: 1 });
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
    r.plc.set(REQUEST, false);
    expect(r.runtime.isArmed(c)).toBe(true);
    r.clock.wall += 500;
    r.plc.set(REQUEST, true); // too early: ignored, stays armed
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
    r.clock.wall += 600;
    await edge(r);
    expect(r.viewer.resetCalls).toBe(2);
  });

  it('a Panel/MCP reset while the request is held true disarms: no follow-up reset', async () => {
    const r = rig(); const c = r.add('Reset');
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
    ensureSimCommandsRegistered();
    await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer: r.viewer });
    await commandRegistry.execute('sim.reset', {}, { origin: 'mcp', viewer: r.viewer });
    await flush();
    expect(r.viewer.resetCalls).toBe(3);
    expect(r.runtime.isArmed(c)).toBe(false);
  });

  for (const minInterval of [0, 1]) {
    it(`rearm rule (a): low throughout a Panel reset stays armed, the next rise after MinInterval resets (MinInterval = ${minInterval})`, async () => {
      // Festo acceptance order: Panel reset first, then the forced request signal.
      const r = rig(); const c = r.add('Reset', { minInterval });
      expect(r.runtime.isArmed(c)).toBe(true); // low at the initial read
      ensureSimCommandsRegistered();
      await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer: r.viewer });
      expect(r.viewer.resetCalls).toBe(1);
      expect(r.runtime.isArmed(c)).toBe(true); // the edge-driven store delivers no further low
      r.clock.wall += minInterval * 1000 + 1;
      r.plc.set(REQUEST, true); // the genuine rising edge, no low written before it
      await flush();
      expect(r.viewer.resetCalls).toBe(2);
      expect(r.store.get(DONE)).toBe(true);
    });

    it(`rearm rule (b): held true into a Panel reset, start value low inside it, true again → no reset (R2-1 loop, MinInterval = ${minInterval})`, async () => {
      const r = rig(); const c = r.add('Reset', { minInterval });
      r.plc.set(REQUEST, true);
      await flush();
      expect(r.viewer.resetCalls).toBe(1); // the signal reset itself
      r.clock.wall += 5000;
      r.plc.set(REQUEST, true); // held
      const off = r.viewer.on('simulation-reset', () => { r.plc.set(REQUEST, false); });
      ensureSimCommandsRegistered();
      await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer: r.viewer });
      off();
      expect(r.viewer.resetCalls).toBe(2);
      expect(r.store.get(REQUEST)).toBe(false);
      expect(r.runtime.isArmed(c)).toBe(false);
      r.clock.wall += 5000;
      r.plc.set(REQUEST, true); // the program sets it again at once
      await flush();
      expect(r.viewer.resetCalls).toBe(2);
    });
  }

  /** A rig whose PLC-like cold reset writes the request start value low in a `simulation-reset` listener registered BEFORE the runtime. */
  function plcFirstRig(): ResetRig {
    const r = resetRig({ beforeRuntime: (viewer, plc) => { viewer.on('simulation-reset', () => { plc.set(REQUEST, false); }); } });
    rigs.push(r);
    return r;
  }

  for (const minInterval of [0, 1]) {
    it(`listener order: a start-value low written before the runtime's listener does not rearm a held request (MinInterval = ${minInterval})`, async () => {
      const r = plcFirstRig(); const c = r.add('Reset', { minInterval });
      r.plc.set(REQUEST, true); // held true by the program
      await flush();
      expect(r.viewer.resetCalls).toBe(1);
      expect(r.store.get(REQUEST)).toBe(false); // the cold start wrote the start value
      expect(r.runtime.isArmed(c)).toBe(false);
      r.clock.wall += 5000;
      r.plc.set(REQUEST, true); // the program sets it again right after complete
      await flush();
      expect(r.viewer.resetCalls).toBe(1);
      // The same through a Panel reset with the request held true.
      ensureSimCommandsRegistered();
      await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer: r.viewer });
      expect(r.viewer.resetCalls).toBe(2);
      r.clock.wall += 5000;
      r.plc.set(REQUEST, true);
      await flush();
      expect(r.viewer.resetCalls).toBe(2);
    });
  }

  it('listener order: the early start-value low leaves a request that was low before the reset armed', async () => {
    const r = plcFirstRig(); const c = r.add('Reset');
    ensureSimCommandsRegistered();
    await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer: r.viewer });
    expect(r.viewer.resetCalls).toBe(1);
    expect(r.runtime.isArmed(c)).toBe(true);
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(2);
  });

  it('rearm rule (c): low at the start but a true during the reset → not armed until a later low', async () => {
    const r = rig(); const c = r.add('Reset');
    const off = r.viewer.on('simulation-reset', () => { r.plc.set(REQUEST, true); r.plc.set(REQUEST, false); });
    ensureSimCommandsRegistered();
    await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer: r.viewer });
    off();
    expect(r.viewer.resetCalls).toBe(1);
    expect(r.store.get(REQUEST)).toBe(false);
    expect(r.runtime.isArmed(c)).toBe(false);
    r.plc.set(REQUEST, true); // a rise without a low after the reset
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
    await edge(r); // low, then rise
    expect(r.viewer.resetCalls).toBe(2);
  });

  it('two instances on one edge: one reset, both pulse Done', async () => {
    const r = rig(); const a = r.add('A'); const b = r.add('B');
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
    expect(r.runtime.isPulsing(a)).toBe(true);
    expect(r.runtime.isPulsing(b)).toBe(true);
    expect(r.store.get(DONE)).toBe(true);
  });

  it.each(['signal', 'ui', 'mcp'] as const)('an empty SignalResetDone writes nothing after an origin %s reset', async (origin) => {
    const r = rig(); const c = r.add('Reset', { done: false });
    const writes: string[] = [];
    r.store.observeWrites((batch) => { for (const name of batch.keys()) writes.push(name); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    if (origin === 'signal') {
      r.plc.set(REQUEST, true);
      await flush();
    } else {
      ensureSimCommandsRegistered();
      expect((await commandRegistry.execute('sim.reset', {}, { origin, viewer: r.viewer })).ok).toBe(true);
    }
    expect(r.viewer.resetCalls).toBe(1);
    expect(r.runtime.isPulsing(c)).toBe(true);
    r.clock.tick(1);
    expect(r.runtime.isPulsing(c)).toBe(false);
    expect(writes).not.toContain(DONE);
    expect(r.store.get(DONE)).toBe(false);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('Done pulse on the continuous tick (§9.5, F7)', () => {
  it('a directly bound Done slot pulses after a reset with no request slot', () => {
    const r = rig(); const c = r.add('Reset', { wired: false, done: false, donePulseTime: 0.2 });
    const feedback = slotFeedbackSource(c, 'SignalResetDone')!;
    const levels: unknown[] = [];
    const changed = () => { levels.push(feedback.readFeedbackSlot('SignalResetDone')); };
    feedback.addFeedbackListener(changed);
    try {
      expect(c.resetActive).toBe(false);
      r.viewer.resetSimulation();
      expect(feedback.readFeedbackSlot('SignalResetDone')).toBe(true);
      r.clock.tick(0.2);
      expect(feedback.readFeedbackSlot('SignalResetDone')).toBe(false);
      expect(levels).toEqual([true, false]);
      expect(r.store.get(DONE)).toBe(false); // direct feedback creates no model signal write
    } finally { feedback.removeFeedbackListener(changed); }
  });

  it('a new signal reset during a running pulse restarts it', async () => {
    const r = rig(); const c = r.add('Reset', { donePulseTime: 0.2 });
    r.plc.set(REQUEST, true);
    await flush();
    r.clock.tick(0.15);
    expect(r.store.get(DONE)).toBe(true);
    await edge(r);
    expect(r.viewer.resetCalls).toBe(2);
    r.clock.tick(0.1);
    expect(r.store.get(DONE)).toBe(true); // 0.25 s after the first start, 0.1 s into the restart
    r.clock.tick(0.1);
    expect(r.store.get(DONE)).toBe(false);
    expect(r.runtime.isPulsing(c)).toBe(false);
  });

  it('a Panel/MCP reset during a running pulse restarts it (not only a signal reset)', async () => {
    const r = rig(); const c = r.add('Reset', { donePulseTime: 0.2 });
    r.plc.set(REQUEST, true);
    await flush();
    r.clock.tick(0.15);
    expect(r.store.get(DONE)).toBe(true);
    ensureSimCommandsRegistered();
    expect((await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer: r.viewer })).ok).toBe(true);
    expect(r.viewer.resetCalls).toBe(2);
    r.clock.tick(0.06);
    expect(r.store.get(DONE)).toBe(true); // 0.21 s after the first start, 0.06 s into the restart
    r.clock.tick(0.13);
    expect(r.store.get(DONE)).toBe(true);
    r.clock.tick(0.02);
    expect(r.store.get(DONE)).toBe(false); // 0.2 s after the second reset
    expect(r.runtime.isPulsing(c)).toBe(false);
  });

  it('disposing the component during an open pulse writes Done back to false (store kept alive)', async () => {
    const r = rig(); const c = r.add('Reset', { donePulseTime: 0.2 });
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.store.get(DONE)).toBe(true);
    c.dispose();
    expect(r.runtime.isPulsing(c)).toBe(false);
    expect(r.store.get(DONE)).toBe(false);
  });

  it('a pulse makes no progress while nothing ticks (pause)', async () => {
    const r = rig(); r.add('Reset', { donePulseTime: 0.2 });
    r.plc.set(REQUEST, true);
    await flush();
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    expect(r.store.get(DONE)).toBe(true);
  });
});

describe('Done pulse on the event clock (§9.5, SOL #6 / R2 #4)', () => {
  function desRig(donePulseTime = 0.2) {
    const r = rig(); const c = r.add('Reset', { donePulseTime });
    const w = cycleRunnerFixture({ core: false });
    w.start();
    r.clock.event = w.runner.simEvents;
    const fallAt: number[] = [];
    r.store.subscribe(DONE, (value) => { if (value === false) fallAt.push(w.manager.currentTime); });
    return { r, c, w, fallAt };
  }

  it('Animated: the pulse falls at its deadline, not before', async () => {
    const { r, c, w, fallAt } = desRig();
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.store.get(DONE)).toBe(true);
    expect(r.clock.tickCallbacks).toBe(1);
    w.manager.processAnimated(0.1);
    expect(r.store.get(DONE)).toBe(true);
    r.clock.tick(5); // the frame tick never counts down on the event clock
    expect(r.store.get(DONE)).toBe(true);
    w.manager.processAnimated(0.2);
    expect(r.store.get(DONE)).toBe(false);
    expect(fallAt).toHaveLength(1);
    expect(fallAt[0]).toBeCloseTo(0.2, 9);
    expect(r.runtime.isPulsing(c)).toBe(false);
  });

  it('a Panel/MCP reset during a running pulse restarts it on the event clock', async () => {
    const { r, c, w, fallAt } = desRig();
    r.plc.set(REQUEST, true);
    await flush();
    w.manager.processAnimated(0.15);
    expect(r.store.get(DONE)).toBe(true);
    ensureSimCommandsRegistered();
    expect((await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer: r.viewer })).ok).toBe(true);
    expect(r.viewer.resetCalls).toBe(2);
    w.manager.processAnimated(0.06);
    expect(r.store.get(DONE)).toBe(true); // 0.06 s into the restart
    w.manager.processAnimated(0.2);
    expect(r.store.get(DONE)).toBe(false);
    expect(fallAt).toHaveLength(1);
    expect(fallAt[0]).toBeCloseTo(0.35, 9); // 0.2 s after the second reset at t = 0.15
    expect(r.runtime.isPulsing(c)).toBe(false);
  });

  it('FastForward across the deadline ends the pulse exactly at it', async () => {
    const { r, w, fallAt } = desRig();
    r.plc.set(REQUEST, true);
    await flush();
    expect(await w.runner.fastForwardUntil(5)).toBe(true);
    // The drain processed the due event; with no model events the clock rests at the last event.
    expect(w.manager.currentTime).toBeGreaterThanOrEqual(0.2);
    expect(r.store.get(DONE)).toBe(false);
    expect(fallAt).toHaveLength(1);
    expect(fallAt[0]).toBeCloseTo(0.2, 9);
  });

  it('Step: the release is its own event at the deadline', async () => {
    const { r, w, fallAt } = desRig();
    r.plc.set(REQUEST, true);
    await flush();
    for (let i = 0; i < 10 && r.store.get(DONE) === true; i++) w.runner.step();
    expect(r.store.get(DONE)).toBe(false);
    expect(fallAt[0]).toBeCloseTo(0.2, 9);
    expect(w.manager.currentTime).toBeCloseTo(0.2, 9);
  });

  it('a mode switch re-terminates the open pulse on the new clock, both ways', async () => {
    // Continuous → event clock: 0.05 s spent, 0.15 s remain from the switch time.
    {
      const r = rig(); r.add('Reset', { donePulseTime: 0.2 });
      const w = cycleRunnerFixture({ core: false });
      w.start();
      w.manager.processAnimated(1); // the event clock is at t = 1 when we switch
      r.plc.set(REQUEST, true);
      await flush();
      r.clock.tick(0.05);
      const fallAt: number[] = [];
      r.store.subscribe(DONE, (value) => { if (value === false) fallAt.push(w.manager.currentTime); });
      r.clock.event = w.runner.simEvents;
      r.viewer.emit('simulation-mode-changed', { mode: 'des' });
      w.manager.processAnimated(0.1);
      expect(r.store.get(DONE)).toBe(true);
      w.manager.processAnimated(0.1);
      expect(r.store.get(DONE)).toBe(false);
      expect(fallAt[0]).toBeCloseTo(1.15, 9);
    }
    // Event clock → continuous: 0.1 s spent on the event clock, 0.1 s remain on the tick.
    {
      const { r, w } = desRig();
      r.plc.set(REQUEST, true);
      await flush();
      w.manager.processAnimated(0.1);
      r.clock.event = null;
      r.viewer.emit('simulation-mode-changed', { mode: 'continuous' });
      r.clock.tick(0.05);
      expect(r.store.get(DONE)).toBe(true);
      r.clock.tick(0.06);
      expect(r.store.get(DONE)).toBe(false);
    }
  });

  it('an open Done pulse refuses snapshots through a gate until it ends; model-cleared settles the gate', async () => {
    const CODE = SIMULATION_RESET_SNAPSHOT_PENDING_CODE;
    try {
      const { r, w } = desRig();
      const register = vi.spyOn(w.runner.simEvents, 'registerSnapshotGate');
      r.plc.set(REQUEST, true);
      await flush();
      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0][0]).toBe(SIMULATION_RESET_PARTICIPANT);
      expect(() => w.runner.fullSnapshot()).toThrow(CODE);
      expect(getProblems().find((p) => p.code === CODE)?.title).toBe(snapshotUserMessage(CODE).title);
      let ready = false;
      const waiting = w.runner.whenCycleOwnersReady().then(() => { ready = true; });
      await flush();
      expect(ready).toBe(false);
      w.manager.processAnimated(0.2); // the pulse ends at its deadline
      await waiting;
      expect(ready).toBe(true);
      await flush();
      expect(getProblems().some((p) => p.code === CODE)).toBe(false); // retired once the gate cleared
      let error: unknown;
      try { w.runner.fullSnapshot(); } catch (e) { error = e; }
      expect(String(error ?? '')).not.toContain(CODE);
      // A second pulse, then the model goes: whenClear settles, the gate is gone.
      r.clock.wall += 5000;
      await edge(r);
      const gate = register.mock.calls[1][1];
      expect(gate.check()?.code).toBe(CODE);
      const cleared = gate.whenClear();
      r.viewer.emit('model-cleared');
      await cleared;
      expect(gate.check()).toBeNull();
      expect(() => w.runner.simEvents.registerSnapshotGate!(SIMULATION_RESET_PARTICIPANT, gate)()).not.toThrow();
    } finally { clearProblemsOfCode(CODE); }
  });

  it.each(['ui', 'mcp'] as const)('origin %s schedules Done on the event clock and holds the snapshot gate with the request low', async (origin) => {
    const { r, c, w, fallAt } = desRig();
    const register = vi.spyOn(w.runner.simEvents, 'registerEventParticipant');
    const gates = vi.spyOn(w.runner.simEvents, 'registerSnapshotGate');
    ensureSimCommandsRegistered();
    expect((await commandRegistry.execute('sim.reset', {}, { origin, viewer: r.viewer })).ok).toBe(true);
    expect(r.store.get(REQUEST)).toBe(false);
    expect(r.store.get(DONE)).toBe(true);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0][2].dueTime(w.manager.currentTime)).toBeCloseTo(0.2, 9);
    const gate = gates.mock.calls[0][1];
    expect(gate.check()?.code).toBe(SIMULATION_RESET_SNAPSHOT_PENDING_CODE);
    let ready = false;
    const waiting = gate.whenClear().then(() => { ready = true; });
    await flush();
    expect(ready).toBe(false);
    w.manager.processAnimated(0.19);
    expect(r.store.get(DONE)).toBe(true);
    expect(gate.check()).not.toBeNull();
    w.manager.processAnimated(0.02);
    await waiting;
    expect(ready).toBe(true);
    expect(gate.check()).toBeNull();
    expect(r.store.get(DONE)).toBe(false);
    expect(r.runtime.isPulsing(c)).toBe(false);
    expect(fallAt).toHaveLength(1);
    expect(fallAt[0]).toBeCloseTo(0.2, 9);
    expect(r.store.get(REQUEST)).toBe(false);
  });

  it('registers on the facade with the first open pulse and leaves with the last', async () => {
    const { r, w } = desRig();
    const register = vi.spyOn(w.runner.simEvents, 'registerEventParticipant');
    r.plc.set(REQUEST, true);
    await flush();
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0][0]).toBe(SIMULATION_RESET_PARTICIPANT);
    expect(register.mock.calls[0][1]).toBeGreaterThan(10); // after core.logic
    expect(() => w.runner.simEvents.registerEventParticipant(SIMULATION_RESET_PARTICIPANT, 0,
      { readSet: () => [], settle: () => false, dueTime: () => null })).toThrow(/duplicate/);
    await w.runner.fastForwardUntil(1);
    await flush();
    expect(r.runtime.hasClockRegistration).toBe(false);
    const off = w.runner.simEvents.registerEventParticipant(SIMULATION_RESET_PARTICIPANT, 0,
      { readSet: () => [], settle: () => false, dueTime: () => null });
    off();
  });
});

describe('real viewer: deferred reset, refused command, paused clock (§9.5, SOL #5)', () => {
  async function loaded(extras: Record<string, unknown> = {}, runtime: 'test' | 'default' = 'test', second?: Record<string, unknown>) {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    const installed = runtime === 'test' ? installTestRuntime(viewer) : null;
    await viewer.loadModel('reset-lockout.glb', { data: await resetFixtureGlb({ extras: { MinInterval: 0, ...extras }, second }) });
    const resets = countResets(viewer);
    return { viewer, store: viewer.signalStore!, plc: plcWriter(viewer.signalStore!), resets, clock: installed?.clock };
  }

  it('inside a structural transaction: no reset and no Done until the reset really runs', async () => {
    const { viewer, store, plc, resets } = await loaded({}, 'test', { SignalReset: null });
    const components = resetComponentsOf(viewer);
    expect(components).toHaveLength(2);
    await viewer.structuralEdit(async () => {
      plc.set(REQUEST, true);
      await flush();
      expect(viewer.structuralEditStats.heldResets).toBe(1);
      expect(resets.count).toBe(0);
      expect(store.get(DONE)).toBe(false);
      for (const c of components) expect(runtimeOf(viewer)!.isPulsing(c)).toBe(false);
    });
    expect(resets.count).toBe(1);
    expect(store.get(DONE)).toBe(true);
    for (const c of components) expect(runtimeOf(viewer)!.isPulsing(c)).toBe(true);
    resets.off();
  });

  it('a refused sim.reset (experiment running) clears the request: no reset, no Done, a warning', async () => {
    const { viewer, store, plc, resets } = await loaded();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    lease = acquireRunLease('reset-lockout', 'test');
    expect(lease).not.toBeNull();
    plc.set(REQUEST, true);
    await flush();
    expect(resets.count).toBe(0);
    expect(store.get(DONE)).toBe(false);
    expect(warn.mock.calls.some((args) => String(args[0]).includes('[SimulationReset]'))).toBe(true);
    expect(runtimeOf(viewer)!.hasPendingJob).toBe(false);
    // A later successful Panel reset pulses Done independently of the refused request.
    lease!.release(); lease = null;
    ensureSimCommandsRegistered();
    await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer });
    expect(resets.count).toBe(1);
    expect(store.get(DONE)).toBe(true);
    resets.off();
  });

  it.each(['ui', 'mcp'] as const)('a refused origin %s reset with the request low produces no Done', async (origin) => {
    const { viewer, store, resets } = await loaded();
    const [c] = resetComponentsOf(viewer);
    lease = acquireRunLease('reset-lockout', 'test');
    expect(lease).not.toBeNull();
    ensureSimCommandsRegistered();
    expect((await commandRegistry.execute('sim.reset', {}, { origin, viewer })).ok).toBe(false);
    expect(resets.count).toBe(0);
    expect(store.get(REQUEST)).toBe(false);
    expect(store.get(DONE)).toBe(false);
    expect(runtimeOf(viewer)!.isPulsing(c)).toBe(false);
    resets.off();
  });

  it('the default clock: a paused simulation holds the pulse, resuming ends it', async () => {
    const { viewer, store, plc } = await loaded({ DonePulseTime: 0.2 }, 'default');
    viewer.setSimulationPaused('test', true);
    plc.set(REQUEST, true);
    await flush();
    expect(store.get(DONE)).toBe(true);
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    expect(store.get(DONE)).toBe(true);
    viewer.setSimulationPaused('test', false);
    const step = (viewer as unknown as { fixedUpdate(dt: number): void }).fixedUpdate.bind(viewer);
    step(0.1);
    expect(store.get(DONE)).toBe(true);
    step(0.15);
    expect(store.get(DONE)).toBe(false);
  });
});
