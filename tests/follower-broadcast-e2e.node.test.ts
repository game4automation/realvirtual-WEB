// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { resetSlotAuthority as resetFollowerAuthority } from '../src/core/engine/rv-slot-authority';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Vector3 } from 'three';
import { RVSource } from '../src/core/engine/rv-source';
import { muSessionHost } from './helpers/mu-session-host';
import { muBroadcastLeader } from './helpers/mu-broadcast-leader';
import { exerciseSessionReplay } from './helpers/mu-session-replay';

beforeEach(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://localhost/?muRole=follower') }));
  _resetFollowerBootForTests(true); setFollowerNavigator(() => {});
});
afterEach(() => { _resetFollowerBootForTests(null); setFollowerNavigator(); resetFollowerAuthority(); vi.unstubAllGlobals(); });

describe('BroadcastChannel follower session without a renderer', () => {
  it('does not replay a new host epoch twice when its discovery present is rendered after its snapshot', async () => {
    const f = muSessionHost(), room = crypto.randomUUID();
    const leader = await muBroadcastLeader(room);
    const replay = vi.fn(), off = f.host.signalReapply.register('#reload', replay);
    const wait = (assertion: () => void) => vi.waitFor(() => { f.frame(); assertion(); });
    try {
      f.plugin.joinSession('', 'Follower', '#123456', 'follower', room, { transport: 'same-machine' });
      await wait(() => expect(replay).toHaveBeenCalledTimes(1));
      leader.control({ type: 'host_state', state: 'reconnecting' });
      await wait(() => expect(f.plugin.snapshot.statusMessage).toBe('Leader reconnecting...'));
      leader.sender.nextEpoch(); await leader.broadcastSnapshot();
      await wait(() => expect(replay).toHaveBeenCalledTimes(2));
      leader.control({ type: 'host_state', state: 'present', hostEpoch: 'rejoined-host' });
      await wait(() => expect(f.plugin.snapshot.statusMessage).toBe(''));
      // Reliable data after present is a receive/render barrier for any resync
      // response that present might have requested from the host.
      f.store.register('Barrier', 'Test/Barrier', false, 'PLCOutputBool');
      await leader.publish(leader.sender.signalDelta([{ name: 'Barrier', value: true }]));
      await wait(() => expect(f.store.get('Barrier')).toBe(true));
      expect(replay).toHaveBeenCalledTimes(2); expect(leader.requests).toHaveLength(1);
      expect(leader.errors).toEqual([]);
    } finally { off(); f.dispose(); leader.dispose(); }
  });

  it('keeps a targeted reconnect visible across room heartbeats until that follower recovers', async () => {
    const f = muSessionHost(), room = crypto.randomUUID();
    const leader = await muBroadcastLeader(room);
    const replay = vi.fn(), off = f.host.signalReapply.register('#recovery', replay);
    const wait = (assertion: () => void) => vi.waitFor(() => { f.frame(); assertion(); });
    try {
      f.plugin.joinSession('', 'Follower', '#123456', 'follower', room, { transport: 'same-machine' });
      await wait(() => expect(replay).toHaveBeenCalledTimes(1));
      const target = leader.requests[0];
      expect(typeof target).toBe('string');
      // A slow render can admit both controls before the next frame. The room
      // heartbeat proves host liveness, not recovery of this targeted follower.
      leader.control({ type: 'host_state', state: 'reconnecting', target });
      leader.control({ type: 'host_state', state: 'present' });
      await wait(() => expect(f.plugin.snapshot.statusMessage).toBe('Leader reconnecting...'));
      expect(replay).toHaveBeenCalledTimes(1); expect(leader.requests).toHaveLength(1);
      leader.control({ type: 'host_state', state: 'present', target });
      await wait(() => expect(replay).toHaveBeenCalledTimes(2));
      expect(f.plugin.snapshot.statusMessage).toBe(''); expect(leader.requests).toHaveLength(2);
      // An untargeted reconnect still recovers on the room's next heartbeat.
      leader.control({ type: 'host_state', state: 'reconnecting' });
      await wait(() => expect(f.plugin.snapshot.statusMessage).toBe('Leader reconnecting...'));
      leader.control({ type: 'host_state', state: 'present' });
      await wait(() => expect(replay).toHaveBeenCalledTimes(3));
      expect(f.plugin.snapshot.statusMessage).toBe(''); expect(leader.errors).toEqual([]);
    } finally { off(); f.dispose(); leader.dispose(); }
  });

  it('keeps two real sessions synchronised through late join, recovery and leader epoch changes', async () => {
    const a = muSessionHost(), b = muSessionHost();
    try {
      await exerciseSessionReplay(
        { ...a, reapply: a.host.signalReapply, driveAddress: '#drive', position: () => a.drive.currentPosition },
        { ...b, reapply: b.host.signalReapply, driveAddress: '#drive', position: () => b.drive.currentPosition },
      );
    } finally { a.dispose(); b.dispose(); }
  });

  it('joins with a relay id, receives its targeted snapshot, then signal and MU deltas', async () => {
    const f = muSessionHost(), room = crypto.randomUUID();
    const sourceNode = new Object3D(); f.root.add(sourceNode);
    const source = new RVSource(sourceNode);
    const geometry = new BoxGeometry(.1, .1, .1), material = new MeshBasicMaterial();
    source.muTemplate = new Mesh(geometry, material); source.spawnParent = f.root;
    f.tm.sources.push(source); f.addresses.set('#source', sourceNode);
    f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
    const mu = { k: 1, src: '#source', pos: [1, 2, 3] as [number, number, number], rot: [0, 0, 0, 1] as [number, number, number, number] };
    const leader = await muBroadcastLeader(room, { signals: [{ name: 'Run', value: true }], mus: [mu] });
    const replay = vi.fn(); const off = f.host.signalReapply.register('#probe', replay);
    try {
      // Uses the default dynamically loaded BC factory, no injected selfId or arming.
      f.plugin.joinSession('', 'Follower', '#123456', 'follower', room, { transport: 'same-machine', sessionKey: leader.sender.key });
      await vi.waitFor(() => {
        f.frame(); expect(f.store.get('Run')).toBe(true); expect(f.tm.mus).toHaveLength(1);
      });
      expect(leader.requests).toHaveLength(1);
      // The relay-assigned id is the follower's identity; Phase 1 keeps the local participant out of its own list.
      const selfId = f.plugin['selfId'];
      expect(selfId).toBe(leader.requests[0]);
      expect(f.plugin.getConnectedUsers().map(p => p.id)).not.toContain(selfId);
      expect(replay).toHaveBeenCalledExactlyOnceWith({ replay: true });
      expect(f.tm.mus[0].getWorldPosition(new Vector3()).toArray()).toEqual([1, 2, 3]);
      await leader.publish(leader.sender.signalDelta([{ name: 'Run', value: false }]));
      await leader.publish(leader.sender.muSync({ mus: [{ ...mu, pos: [4, 5, 6] }] }));
      await vi.waitFor(() => {
        f.frame(); expect(f.store.get('Run')).toBe(false);
        expect(f.tm.mus[0].getWorldPosition(new Vector3()).toArray()).toEqual([4, 5, 6]);
      });
      expect(replay).toHaveBeenCalledTimes(1);
      expect(f.mode.active).toBe(true); expect(f.drive.isOwner).toBe(false);
      expect(f.store.getWriterInventory().filter(w => w.signal === 'Run').map(w => w.writerId)).toEqual(['replication:multiuser']);
      expect(leader.errors).toEqual([]);
      f.plugin.leaveSession(); expect(f.tm.mus).toHaveLength(0); expect(f.mode.active).toBe(true);
    } finally { off(); f.dispose(); leader.dispose(); geometry.dispose(); material.dispose(); }
  });
});
