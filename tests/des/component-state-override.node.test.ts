// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-971 — component state slice: vocabulary table, extra states per definition,
 * state override with precedence (override > reported > derived) in DES and
 * continuous, Problems entry for an unknown state.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { DESComponent } from '../../src/plugins/des/rv-des-component';
import { StateStatistics } from '../../src/core/material-flow/rv-state-statistics';
import { COMPONENT_STATES, freeStateNames, resolveComponentState, type ExtraStateDecl } from '../../src/core/material-flow/rv-component-state';
import { StateOverrides, STATE_UNKNOWN_CODE } from '../../src/core/material-flow/rv-state-override';
import { clearAllProblems, getProblems } from '../../src/core/hmi/problems-store';
import { reportWorkState } from '../../src/core/material-flow/work-state';

const CLEANING: ExtraStateDecl = { name: 'Cleaning', color: '#26c6da', free: false, core: 'Setup' };

/** A DES component on a hand-driven clock (the real manager is not needed for statistics). */
class Probe extends DESComponent {
  operative(): number { return this.state; }
  reported(): string { return (this as unknown as { reportedStateName: string }).reportedStateName; }
  /** the base-class paths that book on their own (Empty / Blocked / Failure) */
  book(name: string): void { this.setState(name); }
}
function probe(extras: readonly ExtraStateDecl[] = []): { c: Probe; clock: { t: number }; node: Object3D; ov: StateOverrides } {
  const node = new Object3D(); node.name = 'Station1';
  const clock = { t: 0 };
  const c = new Probe(node);
  (c as unknown as { manager: unknown }).manager = { currentTime: 0 };
  Object.defineProperty((c as unknown as { manager: object }).manager, 'currentTime', { get: () => clock.t });
  (c as unknown as { extraStates: readonly ExtraStateDecl[] }).extraStates = extras;
  (c as unknown as { resetStatistics(): void }).resetStatistics();
  const ov = new StateOverrides(null);
  ov.register(node, c as unknown as Parameters<StateOverrides['register']>[1]);
  return { c, clock, node, ov };
}

beforeEach(() => clearAllProblems());
afterEach(() => clearAllProblems());

describe('vocabulary table', () => {
  it('has every core state with a colour and a free flag; free names feed the DES default', () => {
    for (const n of ['Working', 'Blocked', 'Empty', 'Idle', 'Failure', 'Setup', 'Paused', 'Transport', 'Slowed', 'Stopped', 'Charging']) {
      const s = COMPONENT_STATES.find((x) => x.name === n);
      expect(s, n).toBeTruthy();
      expect(s!.color).toMatch(/^#/);
    }
    expect(freeStateNames()).toEqual(['Empty', 'Idle', 'Stopped']);
    expect(resolveComponentState('working')!.name).toBe('Working');
  });
});

describe('S1 extra states per definition', () => {
  it('RED 2: Cleaning declared as core Setup — the comparison view shows Setup, the detail shows Cleaning', () => {
    const { c, clock, ov, node } = probe([CLEANING]);
    clock.t = 10;
    expect(ov.set(node, 'Cleaning', 'test')).toEqual({ ok: true });
    clock.t = 30;
    ov.clear(node, 'test');
    clock.t = 40;
    const st = c.getStatistics();
    expect(st.states['Cleaning'].duration).toBeCloseTo(20);   // detail
    expect(st.setupPercent).toBeCloseTo(50);                  // aggregated onto the core state (20 of 40 s)
    expect(st.emptyPercent).toBeCloseTo(50);
  });

  it('an extra state free flag decides utilisation', () => {
    const idle: ExtraStateDecl = { name: 'Standby', color: '#999999', free: true, core: 'Idle' };
    const { c, clock, ov, node } = probe([idle]);
    ov.set(node, 'Working', 't'); clock.t = 10;
    ov.set(node, 'Standby', 't'); clock.t = 20;
    expect(c.getStatistics().utilization).toBeCloseTo(50);
  });
});

describe('S1/S2 unknown state', () => {
  it('RED 3: an unknown name reports component-state-unknown and books nothing', () => {
    const { c, clock, ov, node } = probe([CLEANING]);
    clock.t = 5;
    const r = ov.set(node, 'Polishing', 'test');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Polishing');
    clock.t = 15;
    const st = c.getStatistics();
    expect(Object.keys(st.states)).toEqual(['Empty']);
    expect(st.emptyPercent).toBeCloseTo(100);
    expect(getProblems().filter((p) => p.code === STATE_UNKNOWN_CODE)).toHaveLength(1);
  });

  it('a later valid set withdraws the problem', () => {
    const { ov, node } = probe();
    ov.set(node, 'Nonsense', 't');
    expect(getProblems().some((p) => p.code === STATE_UNKNOWN_CODE)).toBe(true);
    ov.set(node, 'Failure', 't');
    expect(getProblems().some((p) => p.code === STATE_UNKNOWN_CODE)).toBe(false);
  });
});

describe('precedence: override > reported > derived (all DES booking paths)', () => {
  it('the base class Empty/Blocked/Failure bookings do not overwrite an override; statistics only, operative state follows the base', () => {
    const { c, clock, ov, node } = probe();
    ov.set(node, 'Setup', 't');
    clock.t = 10;
    c.book('Blocked');                 // base-class path
    expect(c.operative()).toBe(2);     // operative enum = Blocked
    clock.t = 20;
    c.book('Failure');                 // MTBF path
    clock.t = 30;
    c.book('Empty');                   // repair/release path
    clock.t = 40;
    const st = c.getStatistics();
    expect(st.states['Setup'].duration).toBeCloseTo(40);
    expect(st.states['Blocked']).toBeUndefined();
    expect(st.states['Failure']).toBeUndefined();
    expect(c.operative()).toBe(0);     // Empty
  });

  it('clear falls back to the LAST reported state, not the one at set time', () => {
    const { c, clock, ov, node } = probe();
    ov.set(node, 'Failure', 't');
    clock.t = 10; c.book('Working');
    clock.t = 20; ov.clear(node, 't');
    clock.t = 30;
    const st = c.getStatistics();
    expect(st.states['Failure'].duration).toBeCloseTo(20);
    expect(st.states['Working'].duration).toBeCloseTo(10);
  });

  it('4 -> 0 -> 4 at the same DES time books zero duration for the intermediate state and the right end state', () => {
    const { c, clock, ov, node } = probe();
    ov.set(node, 'Working', 't');
    clock.t = 10;
    ov.set(node, 'Failure', 't');   // 4
    ov.clear(node, 't');            // 0
    ov.set(node, 'Failure', 't');   // 4 again at the same time
    clock.t = 25;
    const st = c.getStatistics();
    expect(st.currentState).toBe('Failure');
    expect(st.states['Working'].duration).toBeCloseTo(10);
    expect(st.states['Failure'].duration).toBeCloseTo(15);
    expect(st.states['Empty']?.duration ?? 0).toBeCloseTo(0);
  });

  it('a reported Blocked without an MU does not arm the progress watchdog while overridden', () => {
    const { c, ov, node } = probe();
    ov.set(node, 'Failure', 't');
    expect(c.progressArmed).toBe(false);
  });

  it('snapshot round trip keeps the override and the last reported state', () => {
    const { c, clock, ov, node } = probe();
    clock.t = 5; c.book('Working');
    clock.t = 10; ov.set(node, 'Failure', 't');
    const snap = c.toSnapshot();
    const { c: d, clock: clock2 } = probe();
    clock2.t = 10;
    d.fromSnapshot(snap, 10);
    clock2.t = 20;
    expect(d.getStatistics().currentState).toBe('Failure');
    expect(d.reported()).toBe('Working');
    expect((d as unknown as { stateOverrideName: string | null }).stateOverrideName).toBe('Failure');
    // releasing after restore returns to the reported state
    d.applyStateOverride(null, 'x');
    expect(d.getStatistics().currentState).toBe('Working');
  });
});

describe('ST scan repetition', () => {
  it('100x set(Failure) books one entry; 100x unknown files exactly one problem', () => {
    const { c, clock, ov, node } = probe();
    clock.t = 1;
    for (let i = 0; i < 100; i++) ov.set(node, 'Failure', 'plc:P');
    clock.t = 11;
    expect(c.getStatistics().states['Failure'].entries).toBe(1);
    expect(c.getStatistics().states['Failure'].duration).toBeCloseTo(10);
    clearAllProblems();
    for (let i = 0; i < 100; i++) ov.set(node, 'Nope', 'plc:P');
    expect(getProblems().filter((p) => p.code === STATE_UNKNOWN_CODE)).toHaveLength(1);
  });
});

describe('Reset clears an override (plan-971 decision b)', () => {
  it('ST case: an override set by a program is gone after a reset; statistics book the reported/derived state again', () => {
    const { c, clock, ov, node } = probe();
    c.book('Working');
    clock.t = 5; ov.set(node, 'Failure', 'plc:P');
    clock.t = 15;
    c.clearMUState();                 // DES reset: a clean run
    clock.t = 25;
    const st = c.getStatistics();
    expect(c.stateOverride).toBeNull();
    expect(st.currentState).toBe('Empty');
    expect(st.states['Failure']).toBeUndefined();
    // the program has not set it again: a repeated clear stays a no-op, no Failure ever appears
    ov.clear(node, 'plc:P');
    expect(c.getStatistics().states['Failure']).toBeUndefined();
  });

  it('signal case: the replayed level applies again from the start of the new run (same level is NOT swallowed as a repeat)', () => {
    const { c, clock, ov, node } = probe();
    ov.set(node, 'Failure', 'signal:S');
    clock.t = 10;
    c.clearMUState();
    expect(c.stateOverride).toBeNull();
    ov.set(node, 'Failure', 'signal:S');   // reapply registry replays the slot level
    clock.t = 20;
    const st = c.getStatistics();
    expect(c.stateOverride).toBe('Failure');
    expect(st.currentState).toBe('Failure');
  });
});

describe('continuous StateStatistics', () => {
  it('override > reported: books the override, clear falls back to the reported state', () => {
    let t = 0;
    const s = new StateStatistics(() => t);
    s.setState('Working'); t = 10;
    s.setOverride('Failure'); t = 20;
    s.setState('Empty'); t = 30;           // reported keeps changing underneath
    s.setOverride(null); t = 40;
    const snap = s.getSnapshot();
    expect(snap.states['Working'].duration).toBeCloseTo(10);
    expect(snap.states['Failure'].duration).toBeCloseTo(20);
    expect(snap.states['Empty'].duration).toBeCloseTo(10);
  });
});

describe('S4 reportWorkState', () => {
  it('books Empty / Working / Blocked from the held parts', () => {
    const booked: string[] = [];
    const self = { mus: [] as Array<{ isBlocked?: boolean }>, statState: (n: string) => { booked.push(n); } };
    reportWorkState(self as never);
    self.mus.push({ isBlocked: false }); reportWorkState(self as never);
    self.mus[0].isBlocked = true; reportWorkState(self as never);
    expect(booked).toEqual(['Empty', 'Working', 'Blocked']);
  });
});
