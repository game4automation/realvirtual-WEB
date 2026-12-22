// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { setImmediate as admissionCheckpoint } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { createBroadcastTransport } from '../src/core/multiuser/rv-mu-broadcast-transport';
import { FollowerApplier } from '../src/core/multiuser/rv-mu-follower-applier';
import { muBroadcastLeader } from './helpers/mu-broadcast-leader';
import { muSessionHost } from './helpers/mu-session-host';
import { muTestHost } from './helpers/mu-test-host';
import { deliverMu, MuTestSender, type MuTestPacket } from './helpers/mu-test-sender';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function follower() {
  const f = muTestHost();
  const applier = new FollowerApplier(f.host, 'self', { plaintext: true, ...f.callbacks });
  f.host.followerMode.enter();
  // The receiver joins before receiving any leader state.
  applier.expectSnapshot();
  cleanup.push(() => { applier.dispose(); f.host.followerMode.dispose(); });
  return {
    ...f, applier,
    async render(packet: Promise<MuTestPacket>) {
      expect(await deliverMu(await packet, applier)).toEqual([true]);
      f.frame(); // A separate render for EVERY delivery; never coalesce snapshots.
    },
  };
}

const state = (value: boolean, position: number) => ({
  signals: [{ name: 'S', value }], drives: [{ a: '#drive', p: position, s: 0 }],
});

/** Keep real relay negotiation, but delay targeted delivery until explicitly released. */
function discoveryGate(f: ReturnType<typeof muSessionHost>) {
  type Message = Record<string, unknown>;
  const waiting = new Set<{ matches(message: Message): boolean; resolve(): void }>();
  const held: Array<() => void> = [];
  f.plugin.transportFactory = url => {
    const transport = createBroadcastTransport(url);
    return {
      get state() { return transport.state; },
      open: () => transport.open(), close: reason => transport.close(reason),
      send: raw => transport.send(raw), onStateChange: cb => transport.onStateChange(cb),
      onMessage: cb => transport.onMessage(raw => {
        const message = JSON.parse(raw) as Message;
        if (message.type === 'state_snapshot' && message.target !== undefined) held.push(() => cb(raw));
        else cb(raw);
        for (const pending of waiting) if (pending.matches(message)) {
          waiting.delete(pending); pending.resolve();
        }
      }),
    };
  };
  return {
    next(matches: (message: Message) => boolean) {
      return new Promise<void>(resolve => { waiting.add({ matches, resolve }); });
    },
    async release() {
      expect(held.length).toBeGreaterThan(0);
      for (const deliver of held.splice(0)) deliver();
      // A task boundary drains admission microtasks; no timer window or frame polling.
      await admissionCheckpoint();
    },
  };
}

describe('signals 7: replay once per receiver synchronisation', () => {
  it('real BroadcastChannel join before leader startup renders broadcast and discovery in separate frames', async () => {
    vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://localhost/?muRole=follower') }));
    _resetFollowerBootForTests(true); setFollowerNavigator(() => {});
    cleanup.push(() => {
      _resetFollowerBootForTests(null); setFollowerNavigator(); resetSlotAuthority(); vi.unstubAllGlobals();
    });
    const f = muSessionHost(), gate = discoveryGate(f), room = crypto.randomUUID();
    cleanup.push(() => f.dispose());
    f.store.register('S', 'Test/S', false, 'PLCOutputBool');
    const replay = vi.fn();
    cleanup.push(f.host.signalReapply.register('#probe', replay));
    const acknowledged = gate.next(message => message.type === 'room_state' && typeof message.selfId === 'string');
    f.plugin.joinSession('', 'Follower', '#123456', 'follower', room, { transport: 'same-machine' });
    await acknowledged; await admissionCheckpoint(); f.frame();
    expect(replay).not.toHaveBeenCalled();

    const broadcast = gate.next(message => message.type === 'state_snapshot' && message.target === undefined);
    const discovery = gate.next(message => message.type === 'state_snapshot' && message.target !== undefined);
    const leader = await muBroadcastLeader(room, state(true, 10));
    cleanup.push(() => leader.dispose());
    await broadcast; await admissionCheckpoint(); f.frame();
    expect(replay).toHaveBeenCalledExactlyOnceWith({ replay: true });
    expect(f.store.get('S')).toBe(true);

    await discovery; await gate.release(); f.frame();
    expect(replay).toHaveBeenCalledTimes(1);
    expect(f.drive.currentPosition).toBe(10);
    expect(leader.errors).toEqual([]);
  });

  it('joins before the leader: broadcast, render, targeted discovery, render replays once and applies newer data', async () => {
    const f = follower(), leader = new MuTestSender({ plaintext: true });
    await f.render(leader.snapshot(state(true, 10)));
    expect(f.replay).toHaveBeenCalledExactlyOnceWith({ replay: true });
    expect(f.order).toEqual(['change:true', 'replay:true']);

    await f.render(leader.snapshot(state(false, 20), 'self'));
    expect(f.replay).toHaveBeenCalledTimes(1);
    expect(f.store.get('S')).toBe(false);
    expect(f.drive.applySyncData).toHaveBeenLastCalledWith(20, 0);
    expect(f.edges).toHaveBeenCalledTimes(2);
  });

  it('joins after the leader: targeted snapshot alone replays once, then a new epoch replays once more', async () => {
    const leader = new MuTestSender({ plaintext: true });
    await leader.snapshot(state(true, 10)); // Published before this receiver joins.
    const f = follower();
    await f.render(leader.snapshot(state(true, 10), 'self'));
    expect(f.replay).toHaveBeenCalledExactlyOnceWith({ replay: true });
    await f.render(leader.snapshot(state(true, 15)));
    expect(f.replay).toHaveBeenCalledTimes(1);

    leader.nextEpoch();
    await f.render(leader.snapshot(state(true, 20)));
    expect(f.replay).toHaveBeenCalledTimes(2);
    await f.render(leader.snapshot(state(true, 25)));
    expect(f.replay).toHaveBeenCalledTimes(2);
    expect(f.edges).toHaveBeenCalledTimes(1);
    expect(f.drive.applySyncData).toHaveBeenLastCalledWith(25, 0);
  });

  it('reload resync of an existing follower replays the new epoch only once', async () => {
    const leader = new MuTestSender({ plaintext: true });
    await leader.snapshot(state(true, 10));
    const f = follower();
    await f.render(leader.snapshot(state(true, 10), 'self'));
    f.applier.expectResync('host-reload');
    leader.nextEpoch();
    await f.render(leader.snapshot(state(true, 20)));
    expect(f.replay).toHaveBeenCalledTimes(2);
    await f.render(leader.snapshot(state(false, 30), 'self'));
    expect(f.replay).toHaveBeenCalledTimes(2);
    expect(f.store.get('S')).toBe(false);
    expect(f.drive.applySyncData).toHaveBeenLastCalledWith(30, 0);
  });

  for (const broadcastFirst of [false, true]) {
    it(`explicit resync in the same epoch replays exactly once more (${broadcastFirst ? 'broadcast' : 'targeted'} first)`, async () => {
      const f = follower(), leader = new MuTestSender({ plaintext: true });
      await f.render(leader.snapshot(state(true, 10)));
      f.applier.expectResync('host-reconnected');
      if (broadcastFirst) {
        await f.render(leader.snapshot(state(true, 20)));
        expect(f.replay).toHaveBeenCalledTimes(2);
      }
      await f.render(leader.snapshot(state(true, 30), 'self'));
      expect(f.replay).toHaveBeenCalledTimes(2);
      await f.render(leader.snapshot(state(true, 40)));
      expect(f.replay).toHaveBeenCalledTimes(2);
      expect(f.edges).toHaveBeenCalledTimes(1);
      expect(f.drive.applySyncData).toHaveBeenLastCalledWith(40, 0);
    });
  }
});
