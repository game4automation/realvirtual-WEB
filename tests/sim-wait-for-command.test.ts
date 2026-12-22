// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * sim-wait-for-command.test.ts — plan-2337 Phase 2: `sim.waitFor` waits on a
 * signal condition, on the store's change events, at most 60 wall-clock seconds.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import {
  conditionHolds,
  createSimWaitCommandDescriptors,
  SIM_WAIT_FOR_COMMAND,
  WAIT_MAX_SEC,
  type SimWaitForResult,
} from '../src/core/hmi/sim-wait-command';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

class Events {
  private readonly map = new Map<string, Set<() => void>>();
  on(event: string, cb: () => void): () => void {
    const set = this.map.get(event) ?? new Set();
    set.add(cb); this.map.set(event, set);
    return () => { set.delete(cb); };
  }
  emit(event: string): void { for (const cb of [...(this.map.get(event) ?? [])]) cb(); }
}

function setup() {
  const store = new SignalStore();
  store.register('SIM_AutoRelease', 'Signals/SIM_AutoRelease', false, 'PLCOutputBool');
  store.register('Speed', 'Signals/Speed', 0, 'PLCOutputFloat');
  const events = new Events();
  const viewer = { signalStore: store, simTime: 12.5, modes: { activeMode: 'hmi' }, on: (e: string, cb: () => void) => events.on(e, cb) };
  const registry = new CommandRegistry();
  for (const d of createSimWaitCommandDescriptors()) registry.register(d);
  const wait = async (args: Record<string, unknown>) => {
    const r = await registry.execute<SimWaitForResult>(SIM_WAIT_FOR_COMMAND, args, { origin: 'mcp', viewer: viewer as never });
    if (!r.ok) throw new Error(r.reason);
    return r.value;
  };
  return { store, events, viewer, registry, wait };
}

afterEach(() => { vi.useRealTimers(); });

describe('plan-2337 sim.waitFor', () => {
  it('is met immediately when the condition already holds', async () => {
    const { wait } = setup();
    const r = await wait({ signal: 'SIM_AutoRelease', value: false });
    expect(r).toMatchObject({ met: true, reason: 'met', value: false, simTime: 12.5 });
  });

  it('is met after the value changes (event driven, no polling)', async () => {
    const { store, wait } = setup();
    const p = wait({ signal: 'SIM_AutoRelease', op: '==', value: true, timeoutSec: 5 });
    setTimeout(() => store.set('SIM_AutoRelease', true), 20);
    const r = await p;
    expect(r).toMatchObject({ met: true, reason: 'met', value: true });
    expect(r.waitedMs).toBeGreaterThanOrEqual(15);
    expect(store.listenerCount('SIM_AutoRelease')).toBe(0);
  });

  it('compares numbers with a tolerance and every operator — each with a counter-case at its tolerance edge', () => {
    // [actual, op, expected, holds] — the tolerance is 1e-6; values sit at 0.5e-6 and 2e-6 off the edge.
    const cases: [number | boolean, '==' | '!=' | '>' | '>=' | '<' | '<=', number | boolean, boolean][] = [
      [1 + 0.5e-6, '==', 1, true], [1 + 2e-6, '==', 1, false], [1 - 2e-6, '==', 1, false],
      [1 + 2e-6, '!=', 1, true], [1 + 0.5e-6, '!=', 1, false], [1, '!=', 1, false],
      [1 + 2e-6, '>', 1, true], [1 + 0.5e-6, '>', 1, false], [0, '>', 1, false],
      [1 - 0.5e-6, '>=', 1, true], [1 - 2e-6, '>=', 1, false], [2, '>=', 1, true],
      [1 - 2e-6, '<', 1, true], [1 - 0.5e-6, '<', 1, false], [2, '<', 1, false],
      [1 + 0.5e-6, '<=', 1, true], [1 + 2e-6, '<=', 1, false], [0, '<=', 1, true],
      [true, '==', 1, true], [false, '==', true, false], [true, '!=', false, true], [true, '!=', true, false],
    ];
    for (const [actual, op, expected, holds] of cases) {
      expect(conditionHolds(actual, op, expected), `${actual} ${op} ${expected}`).toBe(holds);
    }
  });

  it('times out after the default 20 s of wall clock when no timeoutSec is given', async () => {
    vi.useFakeTimers();
    const { wait } = setup();
    let settled = false;
    const p = wait({ signal: 'Speed', op: '>', value: 10 }).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toMatchObject({ met: false, reason: 'timeout', timeoutSec: 20 });
  });

  it('a reset that writes the awaited value ends with sim-reset, never met — whatever the listener order', async () => {
    const { store, events, viewer, wait } = setup();
    const v = viewer as unknown as { simulationResetInProgress: boolean; simulationResetSeq: number };
    v.simulationResetInProgress = false;
    v.simulationResetSeq = 0;
    // A reset listener registered BEFORE the wait restores a start value that happens to be the awaited one.
    events.on('simulation-reset', () => store.set('SIM_AutoRelease', true));
    const p = wait({ signal: 'SIM_AutoRelease', value: true, timeoutSec: 5 });
    await Promise.resolve();
    v.simulationResetSeq++;
    v.simulationResetInProgress = true;
    events.emit('simulation-reset');
    v.simulationResetInProgress = false;
    expect(await p).toMatchObject({ met: false, reason: 'sim-reset', value: true });
  });

  it('times out on the wall clock', async () => {
    const { wait } = setup();
    const t0 = Date.now();
    const r = await wait({ signal: 'Speed', op: '>', value: 10, timeoutSec: 0.05 });
    expect(r).toMatchObject({ met: false, reason: 'timeout', value: 0 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
  });

  it('caps the timeout at 60 s', async () => {
    vi.useFakeTimers();
    const { wait } = setup();
    const p = wait({ signal: 'Speed', op: '>', value: 10, timeoutSec: 3600 });
    await vi.advanceTimersByTimeAsync(WAIT_MAX_SEC * 1000);
    const r = await p;
    expect(r).toMatchObject({ reason: 'timeout', timeoutSec: 60 });
  });

  it('ends with model-changed, sim-reset and signal-missing', async () => {
    const a = setup();
    const p1 = a.wait({ signal: 'Speed', op: '>', value: 10 });
    a.events.emit('model-cleared');
    expect(await p1).toMatchObject({ met: false, reason: 'model-changed' });
    const p2 = a.wait({ signal: 'Speed', op: '>', value: 10 });
    a.events.emit('simulation-reset');
    expect(await p2).toMatchObject({ met: false, reason: 'sim-reset' });
    expect(await a.wait({ signal: 'Nope', value: true })).toMatchObject({ met: false, reason: 'signal-missing', value: null });
  });

  it('two waiters run side by side and block nothing', async () => {
    const { store, wait } = setup();
    const p1 = wait({ signal: 'Speed', op: '>=', value: 5, timeoutSec: 5 });
    const p2 = wait({ signal: 'SIM_AutoRelease', value: 'true', timeoutSec: 5 });
    store.set('SIM_AutoRelease', true);
    expect(await p2).toMatchObject({ met: true });
    store.set('Speed', 5);
    expect(await p1).toMatchObject({ met: true, value: 5 });
  });

  it('refuses bad arguments with a reason', async () => {
    const { registry, viewer } = setup();
    for (const args of [{}, { signal: 'Speed', value: 'x' }, { signal: 'Speed', value: 1, op: '=>' }]) {
      const r = await registry.execute(SIM_WAIT_FOR_COMMAND, args, { origin: 'mcp', viewer: viewer as never });
      expect(r.ok).toBe(false);
    }
  });

  it('is a read: web_query runs it (class read, no history, no macro)', async () => {
    const [d] = createSimWaitCommandDescriptors();
    expect(d.readOnly).toBe(true);
    expect(commandClassOf(d)).toBe('read');
    expect(d.undoLabel).toBeUndefined();
    expect(d.macro).toBeUndefined();
    const { store } = setup();
    const { commandRegistry } = await import('../src/core/hmi/rv-command-registry');
    const { ensureSimWaitCommandRegistered } = await import('../src/core/hmi/sim-wait-command');
    ensureSimWaitCommandRegistered(commandRegistry);
    const viewer = { signalStore: store, simTime: 0, modes: { activeMode: 'hmi' }, on: () => () => {} };
    const out = JSON.parse(await new McpCommandTools(() => viewer as never).webQuery(SIM_WAIT_FOR_COMMAND, JSON.stringify({ signal: 'Speed', value: 0 })));
    expect(out).toMatchObject({ ok: true, recorded: false, value: { met: true, reason: 'met' } });
  });
});
