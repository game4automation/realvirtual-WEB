// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2676 9.7 (F6, D8): the leader publishes the REACHED speed factor (`RunState.reachedSpeed`)
 * next to the requested one - also without a speed command (overload) - for a change of more than
 * 5 % and at most twice per second. The codec round-trips the optional field and still accepts a
 * run state without it (older leader). A follower only receives it: its own loop factor never moves.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeInner, encodeInner, MuAddressBook } from '../src/core/multiuser/rv-mu-codec';
import type { MuInner, RunState } from '../src/core/multiuser/rv-mu-protocol';
import type { MuSealHead } from '../src/core/multiuser/rv-mu-crypto';
import { getDriveSpeedOverride, setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { muLeaderFixture } from './helpers/mu-leader-fixture';
import { muApplierFixture } from './helpers/mu-applier-fixture';

const fixtures: ReturnType<typeof muLeaderFixture>[] = [];
afterEach(() => { fixtures.splice(0).forEach(f => f.dispose()); setDriveSpeedOverride(1); vi.restoreAllMocks(); });

function leader() {
  const f = muLeaderFixture(); fixtures.push(f);
  let now = 1000; // the fixture's sender clock starts at 1000 ms
  const host = f.host as typeof f.host & { simLoad?: { active: boolean; sampleAtMs: number; loopPace: number } };
  return {
    f,
    /** Advance the sender clock and stamp a fresh load sample with `pace`. */
    at(ms: number, pace: number) { now += ms; f.advance(ms); host.simLoad = { active: true, sampleAtMs: now, loopPace: pace }; },
    /** Advance the sender clock without a new sample. */
    wait(ms: number) { now += ms; f.advance(ms); },
    states: () => f.packets.filter((m): m is Extract<MuInner, { type: 'sim_state' }> & typeof m => m.type === 'sim_state').map(m => m.run),
  };
}

describe('leader publishes reachedSpeed (F6)', () => {
  it('on overload without a speed command: > 5 % change, at most every 500 ms', async () => {
    const { f, at, states } = leader();
    setDriveSpeedOverride(20);
    const p = f.start(); await p.settled();
    expect(f.packets.find(m => m.type === 'state_snapshot')).toMatchObject({ run: { speed: 20 } });
    at(500, 7.3); f.send(); await p.settled();
    expect(states().at(-1)).toMatchObject({ speed: 20, reachedSpeed: 7.3 });
    const count = states().length;
    at(100, 12); f.send(); await p.settled(); // > 5 % but only 100 ms after the last one
    expect(states()).toHaveLength(count);
    at(400, 12); f.send(); await p.settled();
    expect(states()).toHaveLength(count + 1);
    expect(states().at(-1)).toMatchObject({ speed: 20, reachedSpeed: 12 });
    at(600, 12.3); f.send(); await p.settled(); // +2.5 %: no message
    expect(states()).toHaveLength(count + 1);
    expect(f.errors).toEqual([]);
  });

  it('a stale sample is not published; a speed command carries the fresh reached value', async () => {
    const { f, at, wait, states } = leader();
    const p = f.start(); await p.settled();
    at(2000, 1);
    wait(1500); f.send(); await p.settled(); // sample now 1.5 s old
    expect(states().every(r => r.reachedSpeed === undefined)).toBe(true);
    at(0, 3.9);
    setDriveSpeedOverride(4); await p.settled();
    expect(states().at(-1)).toMatchObject({ speed: 4, reachedSpeed: 3.9 });
  });
});

describe('codec and follower (F6, D8)', () => {
  it('round-trips reachedSpeed and still accepts a run state without it', () => {
    const tx = new MuAddressBook(), rx = new MuAddressBook();
    const withReached: MuInner = { v: 2, simTime: 1, type: 'sim_state', run: { running: true, paused: false, speed: 20, resetCount: 0, reachedSpeed: 7.3 } };
    const without: MuInner = { v: 2, simTime: 1, type: 'sim_state', run: { running: true, paused: false, speed: 2, resetCount: 0 } };
    expect(decodeInner(encodeInner(withReached, tx), rx)).toEqual(withReached);
    expect(decodeInner(encodeInner(without, tx), rx)).toEqual(without);
  });

  it('the follower hands the run state to the display and never changes its own factor', async () => {
    const seen: RunState[] = [];
    const { f, at } = leader();
    const a = muApplierFixture({ options: { onRunState: run => { seen.push(run); } } });
    let offset = 0;
    const deliver = async () => {
      for (const packet of f.packets.slice(offset)) {
        const { epoch, epochNo, seq, cls, stream, target, ...inner } = packet;
        await a.applier.ingestPlain({ type: inner.type, epoch, epochNo, seq, cls, stream, target } as MuSealHead, inner as MuInner);
      }
      offset = f.packets.length;
      a.frame();
    };
    try {
      a.mode.enter(); a.applier.adoptSelfId('a'); a.applier.expectSnapshot();
      setDriveSpeedOverride(10); // the leader's request (one process: restored below for the follower check)
      const p = f.start(); await p.settled(); await deliver();
      at(500, 9.1); f.send(); await p.settled(); await deliver();
      expect(seen.at(-1)).toMatchObject({ speed: 10, reachedSpeed: 9.1 });
      setDriveSpeedOverride(1);
      const before = seen.length;
      at(500, 4); f.send(); await p.settled(); await deliver();
      expect(seen.length).toBeGreaterThan(before);
      // Receiving the leader's run state never writes the follower's own loop factor.
      expect(getDriveSpeedOverride()).toBe(1);
    } finally { a.dispose(); }
  });
});
