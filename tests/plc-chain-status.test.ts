// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plc-chain-status.test.ts — plan-2337 Phase 4: `plc.chainStatus` reads the
 * `CASE <step> OF` chains of an ST program: active step, dwell time since the
 * step was ENTERED (recorded every scan, editor closed), and the transition
 * conditions with their current operand values. External PLC (G3): only coupled
 * signals have values, `sourceVerified` is false. Without the private PLC the
 * command answers "unavailable".
 *
 * Runs only in the private build (imports `@rv-private/plc/rv-plc-runner`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVPlcRunner } from '@rv-private/plc/rv-plc-runner';
import { registerPlcControl, registerPlcRuntime, type PlcRuntime } from '../src/core/plc-control';
import type { PlcChainProgramStatus } from '../src/core/plc-chain-types';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createPlcChainStatusCommandDescriptors } from '../src/core/hmi/plc-chain-status-command';
import { PLC_CHAIN_UNAVAILABLE } from '../src/core/hmi/plc-chain-status-impl';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

const DT = 1 / 60;

const CHAIN = `PROGRAM Main
VAR_EXTERNAL Start : BOOL; PartPresent : BOOL; Clamp : BOOL; END_VAR
VAR Step : INT; tWait : TON; END_VAR
tWait(IN := Step = 20, PT := T#2s);
CASE Step OF
  0: IF Start AND PartPresent THEN
       Step := 10;
     END_IF;
  10: Clamp := TRUE;
      Step := 20;
  20: IF tWait.Q THEN
        Step := 30;
      END_IF;
  30: Clamp := FALSE;
      IF NOT PartPresent THEN
        Step := 0;
      END_IF;
END_CASE;
END_PROGRAM`;

/** The step variable is a SIGNAL here — the form an external PLC can expose. */
const EXTERNAL_CHAIN = `PROGRAM Main
VAR_EXTERNAL Station_Step : INT; Start : BOOL; END_VAR
VAR tWait : TON; END_VAR
tWait(IN := Station_Step = 10, PT := T#1s);
CASE Station_Step OF
  0: IF Start THEN Station_Step := 10; END_IF;
  10: IF tWait.Q AND Start THEN Station_Step := 0; END_IF;
END_CASE;
END_PROGRAM`;

let store: SignalStore;
const runners: RVPlcRunner[] = [];

function makeRunner(): RVPlcRunner {
  const r = new RVPlcRunner(store, { scanDeadlineMs: 200 });
  runners.push(r);
  return r;
}

function runtimeOf(runner: RVPlcRunner): PlcRuntime {
  return {
    programs: () => [{ path: 'PLC/Main', name: 'Main', order: 0, selected: true, desBlocking: 0, state: runner.state, scanTimeMs: 0, lastError: null }],
    program: () => runner,
    conflicts: () => [],
  };
}

function ticks(runner: RVPlcRunner, n: number): void {
  for (let i = 0; i < n; i++) runner.tick(DT);
}

beforeEach(() => {
  store = new SignalStore();
  store.register('Start', 'Signals/Start', false, 'PLCInputBool');
  store.register('PartPresent', 'Signals/PartPresent', false, 'PLCInputBool');
});

afterEach(() => {
  vi.useRealTimers();
  for (const r of runners.splice(0)) r.dispose();
  registerPlcRuntime(null);
  registerPlcControl(null);
});

describe('plan-2337 plc.chainStatus — internal PLC', () => {
  it('reports step, dwell since entry and the waiting condition with values — editor closed', async () => {
    const runner = makeRunner();
    const diags = await runner.deploy(CHAIN);
    expect(diags.filter((d) => d.severity === 'error')).toEqual([]);
    await runner.run();
    ticks(runner, 3);
    let status = runner.chainStatus();
    expect(status.sourceVerified).toBe(true);
    expect(status.chains).toHaveLength(1);
    expect(status.chains[0]).toMatchObject({ stepVar: 'Step', step: 0, dwellSince: 'entry' });
    expect(status.chains[0].waitingFor).toEqual([expect.objectContaining({
      to: 10, condition: '(Start AND PartPresent)',
      operands: [{ name: 'Start', value: false }, { name: 'PartPresent', value: false }],
    })]);

    // The step changes BEFORE anyone asks: the dwell counts from the real entry.
    store.set('Start', true); store.set('PartPresent', true);
    ticks(runner, 3);          // 0 → 10 → 20 (two scans)
    ticks(runner, 60);         // one second in step 20
    status = runner.chainStatus();
    const chain = status.chains[0];
    expect(chain.step).toBe(20);
    expect(chain.dwellSec).toBeGreaterThan(0.9);
    expect(chain.dwellSec).toBeLessThan(1.1);
    expect(chain.waitingFor[0]).toMatchObject({ to: 30, condition: '(tWait.Q)', operands: [{ name: 'tWait.Q', value: false }] });
  });

  it('reads a chain whose step lives in program memory without the online view', async () => {
    const runner = makeRunner();
    await runner.deploy(CHAIN);
    runner.setOnlineView(false);
    await runner.run();
    store.set('Start', true); store.set('PartPresent', true);
    ticks(runner, 4);
    expect(runner.chainStatus().chains[0].step).toBe(20);
  });

  it('flags a stale source after a failed redeploy, with the deployed hash', async () => {
    const runner = makeRunner();
    await runner.deploy(CHAIN);
    const hash = runner.chainStatus().sourceHash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    await runner.deploy(`${CHAIN}\nTHIS IS NOT ST`);
    const status = runner.chainStatus();
    expect(status.staleSource).toBe(true);
    expect(status.sourceVerified).toBe(false);
  });

  it('first query AFTER the step change, online view off: step and dwell count from the real entry', async () => {
    const runner = makeRunner();
    await runner.deploy(CHAIN);
    runner.setOnlineView(false);
    await runner.run();
    store.set('Start', true); store.set('PartPresent', true);
    ticks(runner, 3);          // 0 → 10 → 20, nobody has asked yet
    ticks(runner, 60);         // one second in step 20
    const chain = runner.chainStatus().chains[0];   // the FIRST query
    expect(chain.step).toBe(20);
    expect(chain.dwellSince).toBe('entry');
    expect(chain.dwellSec).toBeGreaterThan(0.9);
    expect(chain.dwellSec).toBeLessThan(1.1);
  });

  it('carries the guards of an enclosing IF into the transitions (IF Enable THEN CASE …)', async () => {
    store.register('Enable', 'Signals/Enable', false, 'PLCInputBool');
    const runner = makeRunner();
    await runner.deploy(`PROGRAM Main
VAR_EXTERNAL Enable : BOOL; Start : BOOL; END_VAR
VAR Step : INT; END_VAR
IF Enable THEN
  CASE Step OF
    0: IF Start THEN Step := 10; END_IF;
    10: Step := 0;
  END_CASE;
END_IF;
END_PROGRAM`);
    await runner.run();
    ticks(runner, 2);
    const chain = runner.chainStatus().chains[0];
    expect(chain.step).toBe(0);
    expect(chain.waitingFor).toEqual([expect.objectContaining({
      to: 10, condition: '(Enable) AND (Start)',
      operands: [{ name: 'Enable', value: false }, { name: 'Start', value: false }],
    })]);
  });

  it('a RETURN that can end the scan before the chain → unsupported-chain-form, never an unconditional transition', async () => {
    const runner = makeRunner();
    await runner.deploy(`PROGRAM Main
VAR_EXTERNAL Start : BOOL; END_VAR
VAR Step : INT; END_VAR
IF NOT Start THEN
  RETURN;
END_IF;
CASE Step OF
  0: Step := 10;
  10: Step := 0;
END_CASE;
END_PROGRAM`);
    const status = runner.chainStatus();
    expect(status.chains).toEqual([]);
    expect(status.unsupported).toEqual([expect.objectContaining({ line: 7, reason: expect.stringMatching(/unsupported-chain-form.*RETURN at line 5/) })]);
  });

  it('a RETURN after the chain leaves it readable', async () => {
    const runner = makeRunner();
    await runner.deploy(`PROGRAM Main
VAR_EXTERNAL Start : BOOL; END_VAR
VAR Step : INT; END_VAR
CASE Step OF
  0: IF Start THEN Step := 10; END_IF;
  10: Step := 0;
END_CASE;
IF NOT Start THEN
  RETURN;
END_IF;
END_PROGRAM`);
    const status = runner.chainStatus();
    expect(status.unsupported).toEqual([]);
    expect(status.chains).toHaveLength(1);
  });

  it('a CASE inside a loop → unsupported-chain-form', async () => {
    const runner = makeRunner();
    await runner.deploy(`PROGRAM Main
VAR Step : INT; i : INT; END_VAR
FOR i := 1 TO 2 DO
  CASE Step OF
    0: Step := 10;
  END_CASE;
END_FOR;
END_PROGRAM`);
    const status = runner.chainStatus();
    expect(status.chains).toEqual([]);
    expect(status.unsupported).toEqual([expect.objectContaining({ line: 4, reason: expect.stringMatching(/unsupported-chain-form.*loop at line 3/) })]);
  });

  it('CASE … ELSE is the default arm: a step no label names waits on the ELSE transitions', async () => {
    store.register('ResetChain', 'Signals/ResetChain', false, 'PLCInputBool');
    const runner = makeRunner();
    await runner.deploy(`PROGRAM Main
VAR_EXTERNAL Start : BOOL; ResetChain : BOOL; END_VAR
VAR Step : INT := 7; END_VAR
CASE Step OF
  0: IF Start THEN Step := 10; END_IF;
  10: Step := 0;
ELSE
  IF ResetChain THEN Step := 0; END_IF;
END_CASE;
END_PROGRAM`);
    await runner.run();
    ticks(runner, 2);
    const chain = runner.chainStatus().chains[0];
    expect(chain.step).toBe(7);
    expect(chain.waitingFor).toEqual([expect.objectContaining({ to: 0, condition: '(ResetChain)', operands: [{ name: 'ResetChain', value: false }] })]);
  });

  it('resolves constants and labels case-insensitively, like ST', async () => {
    const runner = makeRunner();
    await runner.deploy(`PROGRAM Main
VAR_EXTERNAL Start : BOOL; END_VAR
VAR CONSTANT INIT : INT := 0; RUNNING : INT := 10; END_VAR
VAR Step : INT; END_VAR
CASE Step OF
  init: IF Start THEN Step := running; END_IF;
  Running: Step := Init;
END_CASE;
END_PROGRAM`);
    await runner.run();
    ticks(runner, 2);
    const status = runner.chainStatus();
    expect(status.unsupported).toEqual([]);
    expect(status.chains[0].step).toBe(0);
    expect(status.chains[0].waitingFor).toEqual([expect.objectContaining({ to: 10, condition: '(Start)' })]);
  });

  it('reports unsupported chain forms with their line', async () => {
    const runner = makeRunner();
    await runner.deploy(`PROGRAM Main
VAR s : INT; x : INT; END_VAR
CASE s + 1 OF
  1: x := 1;
END_CASE;
CASE x OF
  1: s := 2;
END_CASE;
END_PROGRAM`);
    const status = runner.chainStatus();
    expect(status.chains).toEqual([]);
    expect(status.unsupported).toEqual([
      expect.objectContaining({ line: 3, reason: expect.stringContaining('unsupported-chain-form') }),
      expect.objectContaining({ line: 6, reason: expect.stringContaining('never assigns x') }),
    ]);
  });
});

describe('plan-2337 plc.chainStatus — external PLC (G3)', () => {
  it('coupled step variable → step; uncoupled timer → unknown; never verified', async () => {
    store.register('Station_Step', 'Signals/Station_Step', 0, 'PLCOutputInt');
    const runner = makeRunner();
    await runner.deploy(EXTERNAL_CHAIN);
    store.set('Station_Step', 10);
    store.set('Start', true);
    const coupled = new Set(['Station_Step', 'Start']);
    const status: PlcChainProgramStatus = runner.chainStatus({
      external: { read: (s) => store.get(s), coupled: (s) => coupled.has(s) },
    });
    expect(status.sourceVerified).toBe(false);
    expect(status.chains[0]).toMatchObject({ stepVar: 'Station_Step', step: 10, dwellSince: 'observation' });
    expect(status.chains[0].waitingFor[0].operands).toEqual([
      { name: 'tWait.Q', value: 'unknown', reason: 'not-coupled' },
      { name: 'Start', value: true },
    ]);
  });

  it('an uncoupled step variable → step unknown, step-variable-not-coupled', async () => {
    const runner = makeRunner();
    await runner.deploy(CHAIN);
    const status = runner.chainStatus({ external: { read: () => 1, coupled: () => false } });
    expect(status.chains[0]).toMatchObject({ step: 'unknown', stepReason: 'step-variable-not-coupled', dwellSec: null, waitingFor: [] });
  });
});

describe('plan-2337 plc.chainStatus — the command', () => {
  const registry = new CommandRegistry();
  for (const d of createPlcChainStatusCommandDescriptors()) registry.register(d);

  it('is a read', () => {
    expect(commandClassOf(registry.get('plc.chainStatus')!)).toBe('read');
  });

  it('keeps its descriptor open and its body lazy (startup graph)', () => {
    expect(registry.get('plc.chainStatus')).toMatchObject({
      label: 'PLC chain status', argsSchema: { program: 'string' }, readOnly: true, scope: 'none', available: true,
    });
    expect(registry.get('plc.chainStatus')!.eagerImpl).toBeUndefined();
  });

  it('answers "unavailable" without the private PLC — never unknown, never a crash', async () => {
    registerPlcRuntime(null);
    const r = await registry.execute('plc.chainStatus', {}, { origin: 'mcp', viewer: { modes: { activeMode: 'hmi' } } as never });
    expect(r).toMatchObject({ ok: false, kind: 'unavailable', reason: PLC_CHAIN_UNAVAILABLE });
    const noImpl = { programs: () => [{ path: 'P', name: 'P', order: 0, selected: true, desBlocking: 0, state: 'stopped', scanTimeMs: 0, lastError: null }], program: () => ({}), conflicts: () => [] };
    registerPlcRuntime(noImpl as unknown as PlcRuntime);
    const r2 = await registry.execute('plc.chainStatus', {}, { origin: 'mcp', viewer: { modes: { activeMode: 'hmi' } } as never });
    expect(r2).toMatchObject({ ok: false, kind: 'unavailable' });
  });

  /** An external PLC behind a provider (what an interface registers), driving the command path. */
  function externalViewer() {
    store.register('Station_Step', 'Signals/Station_Step', 0, 'PLCOutputInt');
    const viewer = {
      modes: { activeMode: 'hmi' }, signalStore: store, documentOpenId: 1, currentModelRoot: {}, simulationResetSeq: 0,
      connectionMode: { state: { mode: 'PLC', source: 'interface', takeover: true } },
    };
    const couple = (interfaceId: string, connected = true, synchronized = true) => {
      for (const signal of ['Station_Step', 'Start']) store.registerSignalProvider({ interfaceId, signal }, connected);
      store.setInterfaceSynchronized(interfaceId, synchronized);
    };
    return { viewer, couple };
  }
  type ChainAnswer = { plc: string; programs: { sourceVerified: boolean; chains: { step: unknown; stepReason?: string; dwellSec: number | null; dwellSince: string; waitingFor: { operands: unknown[] }[] }[] }[] };
  const chainOf = async (viewer: unknown) => {
    const r = await registry.execute<ChainAnswer>('plc.chainStatus', {}, { origin: 'mcp', viewer: viewer as never });
    if (!r.ok) throw new Error(r.reason);
    return r.value.programs[0].chains[0];
  };

  it('external, coupled through a registered provider: step, uncoupled timer unknown, dwell grows and restarts on a step change', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T08:00:00Z'));
    const { viewer, couple } = externalViewer();
    const runner = makeRunner();
    await runner.deploy(EXTERNAL_CHAIN);
    registerPlcRuntime(runtimeOf(runner));
    couple('plc-1');
    store.set('Station_Step', 10); store.set('Start', true);   // values the PLC sent
    let chain = await chainOf(viewer);
    expect(chain).toMatchObject({ step: 10, dwellSince: 'observation', dwellSec: 0 });
    expect(chain.waitingFor[0].operands).toEqual([
      { name: 'tWait.Q', value: 'unknown', reason: 'not-coupled' },
      { name: 'Start', value: true },
    ]);
    vi.setSystemTime(new Date('2026-11-12T08:00:01.500Z'));
    expect((await chainOf(viewer)).dwellSec).toBe(1.5);
    store.set('Station_Step', 0);
    chain = await chainOf(viewer);
    expect(chain).toMatchObject({ step: 0, dwellSec: 0 });
    vi.setSystemTime(new Date('2026-11-12T08:00:02Z'));
    expect((await chainOf(viewer)).dwellSec).toBe(0.5);
  });

  it('external: a disconnected or unsynchronised provider couples nothing; a value never received is not-observed (G3)', async () => {
    const { viewer, couple } = externalViewer();
    const runner = makeRunner();
    await runner.deploy(EXTERNAL_CHAIN);
    registerPlcRuntime(runtimeOf(runner));
    couple('plc-off', false, true);                               // registered, not connected
    expect(await chainOf(viewer)).toMatchObject({ step: 'unknown', stepReason: 'step-variable-not-coupled' });
    store.unregisterSignalProvider({ interfaceId: 'plc-off' });
    couple('plc-unsynced', true, false);                          // connected, not synchronised
    expect(await chainOf(viewer)).toMatchObject({ step: 'unknown', stepReason: 'step-variable-not-coupled' });
    store.unregisterSignalProvider({ interfaceId: 'plc-unsynced' });
    couple('plc-silent');                                         // active, but nothing received yet
    expect(await chainOf(viewer)).toMatchObject({ step: 'unknown', stepReason: 'not-observed' });
  });

  it('external: the observation starts afresh on a model change, a simulation reset and another external source', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T08:00:00Z'));
    const { viewer, couple } = externalViewer();
    const runner = makeRunner();
    await runner.deploy(EXTERNAL_CHAIN);
    registerPlcRuntime(runtimeOf(runner));
    couple('plc-1');
    store.set('Station_Step', 10); store.set('Start', true);
    const later = async (sec: number) => { vi.setSystemTime(Date.now() + sec * 1000); return chainOf(viewer); };
    await chainOf(viewer);
    expect((await later(60)).dwellSec).toBe(60);
    viewer.documentOpenId = 2; viewer.currentModelRoot = {};      // a new model, same program path and step
    expect((await chainOf(viewer)).dwellSec).toBe(0);
    expect((await later(30)).dwellSec).toBe(30);
    viewer.simulationResetSeq = 1;                                // a simulation reset
    expect((await chainOf(viewer)).dwellSec).toBe(0);
    expect((await later(10)).dwellSec).toBe(10);
    store.unregisterSignalProvider({ interfaceId: 'plc-1' });     // another interface takes over
    couple('plc-2');
    expect((await chainOf(viewer)).dwellSec).toBe(0);
  });

  it('internal: program list with chains; external (interface took over): sourceVerified false, dwell since observation', async () => {
    const runner = makeRunner();
    await runner.deploy(CHAIN);
    await runner.run();
    ticks(runner, 2);
    registerPlcRuntime(runtimeOf(runner));
    const viewer = { modes: { activeMode: 'hmi' }, signalStore: store, connectionMode: { state: { mode: 'Simulation', source: 'auto', takeover: false } } };
    const r = await registry.execute<{ plc: string; programs: { chains: { step: unknown }[]; sourceVerified: boolean }[] }>('plc.chainStatus', {}, { origin: 'mcp', viewer: viewer as never });
    expect(r.ok && r.value).toMatchObject({ plc: 'internal', programs: [{ program: 'Main', sourceVerified: true, chains: [{ step: 0 }] }] });

    viewer.connectionMode.state = { mode: 'PLC', source: 'interface', takeover: true };
    const ext = await registry.execute<{ plc: string; programs: { chains: { stepReason?: string; dwellSince: string }[]; sourceVerified: boolean }[] }>('plc.chainStatus', { program: 'main' }, { origin: 'mcp', viewer: viewer as never });
    expect(ext.ok && ext.value).toMatchObject({ plc: 'external', programs: [{ sourceVerified: false, chains: [{ stepReason: 'step-variable-not-coupled', dwellSince: 'observation' }] }] });

    const bad = await registry.execute('plc.chainStatus', { program: 'Nope' }, { origin: 'mcp', viewer: viewer as never });
    expect(bad.ok).toBe(false);
  });
});

describe('array conditions in a chain', () => {
  it('reports unsupported-chain-form for an indexed condition', async () => {
    const runner = makeRunner();
    const diagnostics = await runner.deploy(`PROGRAM Main
VAR step : INT; ready : ARRAY[0..1] OF BOOL; i : INT; END_VAR
CASE step OF
0: IF ready[i] THEN step := 20; END_IF;
20: step := 0;
END_CASE;
END_PROGRAM`);
    expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    await runner.run(); runner.tick(DT);
    expect(runner.chainStatus().chains).toEqual([]);
    expect(runner.chainStatus().unsupported).toContainEqual(expect.objectContaining({ reason: expect.stringContaining('unsupported-chain-form') }));
  });
});
