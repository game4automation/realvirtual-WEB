// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { setImmediate as admissionCheckpoint } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { createBroadcastTransport } from '../src/core/multiuser/rv-mu-broadcast-transport';
import { muBroadcastLeader } from './helpers/mu-broadcast-leader';
import { muFakeClock } from './helpers/mu-fake-clock';
import { muSessionHost } from './helpers/mu-session-host';

const RECONNECTING = 'Leader reconnecting...';
const GONE = 'Leader disconnected. Ask the host for a new link.';

beforeEach(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://localhost/?muRole=follower') }));
  _resetFollowerBootForTests(true); setFollowerNavigator(() => {});
});
afterEach(() => { _resetFollowerBootForTests(null); setFollowerNavigator(); resetSlotAuthority(); vi.unstubAllGlobals(); });

/** Follower whose BroadcastChannel transport runs on a stepped clock. */
async function session() {
  const f = muSessionHost(), clock = muFakeClock(), room = crypto.randomUUID();
  f.plugin.transportFactory = url => createBroadcastTransport(url, clock);
  // The leader runs on the SAME stepped clock, so its 5 s heartbeat is part of the deterministic timeline.
  const leader = await muBroadcastLeader(room, { signals: [{ name: 'Run', value: true }], drives: [{ a: '#drive', p: 20, s: 0 }] }, '', { clock });
  const replay = vi.fn(), off = f.host.signalReapply.register('#gone', replay);
  f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
  let now = performance.now();
  const wait = (assertion: () => void) => vi.waitFor(() => { f.frame(now); assertion(); });
  f.plugin.joinSession('', 'Follower', '#123456', 'follower', room, { transport: 'same-machine' });
  await wait(() => { expect(replay).toHaveBeenCalledTimes(1); expect(f.drive.currentPosition).toBe(20); });
  return {
    f, clock, room, leader, replay, wait,
    frameAt(ms: number) { now += ms; f.frame(now); },
    status: () => f.plugin.snapshot.statusMessage,
    dispose() { off(); f.dispose(); leader.dispose(); },
  };
}

describe('Phase 4B: a gone leader is final for an open follower', () => {
  it('shows reconnecting, then after 30 s the final message; follower stays frozen and the scene is unchanged', async () => {
    const s = await session();
    try {
      const nodes = s.f.root.children.length;
      // Buffered-state freezing is proven on a directly controlled applier (follower-applier-gone.node.test.ts).
      s.leader.transport.close('pagehide');
      await s.wait(() => expect(s.status()).toBe(RECONNECTING));
      s.clock.advance(29_000);
      s.frameAt(1);
      expect(s.status()).toBe(RECONNECTING);
      s.clock.advance(1_000);
      await s.wait(() => expect(s.status()).toBe(GONE));
      const frozenAt = s.f.drive.currentPosition;
      for (let i = 0; i < 5; i++) { s.frameAt(10_000); await admissionCheckpoint(); }
      expect(s.f.drive.currentPosition).toBe(frozenAt);
      expect(s.f.root.children.length).toBe(nodes);
      expect(s.f.mode.active).toBe(true);
      expect(s.status()).toBe(GONE);
    } finally { s.dispose(); }
  });

  it('does not attach the returning leader after gone: no replay, no state applied, banner stays', async () => {
    const s = await session();
    try {
      s.leader.transport.close('pagehide');
      await s.wait(() => expect(s.status()).toBe(RECONNECTING));
      s.clock.advance(30_000);
      await s.wait(() => expect(s.status()).toBe(GONE));
      const position = s.f.drive.currentPosition;
      s.leader.sender.nextEpoch();
      const returning = await muBroadcastLeader(s.room, { signals: [{ name: 'Run', value: false }], drives: [{ a: '#drive', p: 99, s: 0 }] },
        '', { sender: s.leader.sender });
      try {
        await returning.publish(returning.sender.driveSync([{ a: '#drive', p: 99, s: 0 }]));
        returning.control({ type: 'host_state', state: 'present', hostEpoch: 'returned' });
        for (let i = 0; i < 5; i++) { s.frameAt(10); await admissionCheckpoint(); }
        expect(returning.requests).toEqual([]);
        expect(s.replay).toHaveBeenCalledTimes(1);
        expect(s.f.drive.currentPosition).toBe(position);
        expect(s.f.store.get('Run')).toBe(true);
        expect(s.status()).toBe(GONE);
      } finally { returning.dispose(); }
    } finally { s.dispose(); }
  });

  it('resumes with exactly one replay when the leader reloads within the window', async () => {
    const s = await session();
    try {
      s.leader.transport.close('pagehide');
      await s.wait(() => expect(s.status()).toBe(RECONNECTING));
      s.clock.advance(10_000);
      s.leader.sender.nextEpoch();
      const reloaded = await muBroadcastLeader(s.room, { signals: [{ name: 'Run', value: false }], drives: [{ a: '#drive', p: 55, s: 0 }] },
        '', { sender: s.leader.sender, clock: s.clock });
      try {
        await s.wait(() => { expect(s.status()).toBe(''); expect(s.replay).toHaveBeenCalledTimes(2); expect(s.f.drive.currentPosition).toBe(55); });
        // Continued liveness: the reloaded leader's heartbeats (stepped clock) keep the watchdog silent for a minute.
        for (let i = 0; i < 12; i++) { s.clock.advance(5_000); await admissionCheckpoint(); s.frameAt(10); expect(s.status()).toBe(''); }
        expect(s.replay).toHaveBeenCalledTimes(2);
        expect(s.f.store.get('Run')).toBe(false);
      } finally { reloaded.dispose(); }
    } finally { s.dispose(); }
  });

  it('a reused transport can join again after gone -> close -> open and receives a new host', async () => {
    const url = crypto.randomUUID(), room = crypto.randomUUID(), clock = muFakeClock();
    const host = createBroadcastTransport(url), follower = createBroadcastTransport(url, clock);
    const states: string[] = [], acks: unknown[] = [];
    follower.onMessage(raw => {
      const m = JSON.parse(raw);
      if (m.type === 'host_state') states.push(m.state + (m.hostEpoch ? ':' + m.hostEpoch : ''));
      if (m.type === 'room_state') acks.push(m.selfId);
    });
    let second: ReturnType<typeof createBroadcastTransport> | undefined;
    try {
      await host.open(); await follower.open();
      host.send(JSON.stringify({ type: 'room_join', role: 'host', joinCode: room }));
      follower.send(JSON.stringify({ type: 'room_join', role: 'follower', joinCode: room }));
      await vi.waitFor(() => expect(states.some(s => s.startsWith('present'))).toBe(true));
      host.close('pagehide');
      await vi.waitFor(() => expect(states).toContain('reconnecting'));
      clock.advance(30_000);
      await vi.waitFor(() => expect(states).toContain('gone'));
      // Explicit leave and a fresh join on the SAME instance must work again.
      follower.close();
      const before = acks.length;
      await follower.open();
      follower.send(JSON.stringify({ type: 'room_join', role: 'follower', joinCode: room }));
      await vi.waitFor(() => expect(acks.length).toBeGreaterThan(before));
      second = createBroadcastTransport(url);
      await second.open();
      second.send(JSON.stringify({ type: 'room_join', role: 'host', joinCode: room }));
      await vi.waitFor(() => expect(states.filter(s => s.startsWith('present')).length).toBeGreaterThan(1));
      expect(states.at(-1)).toMatch(/^present:/);
    } finally { host.close(); follower.close(); second?.close(); }
  });

  it('control: a healthy leader keeps the follower live and the watchdog silent', async () => {
    const s = await session();
    try {
      for (let i = 0; i < 12; i++) { s.clock.advance(5_000); await admissionCheckpoint(); s.frameAt(1); expect(s.status()).toBe(''); }
      await s.leader.publish(s.leader.sender.driveSync([{ a: '#drive', p: 60, s: 0 }]));
      await s.wait(() => expect(s.f.drive.currentPosition).toBe(60));
    } finally { s.dispose(); }
  });
});
