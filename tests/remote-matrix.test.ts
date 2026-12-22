// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { Object3D } from 'three';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { isRemoteOwnershipActive, resetSlotAuthority, setAuthorityRanking, setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { scopeSignalName } from '../src/core/engine/rv-instance-scope';
import { muApplierFixture } from './helpers/mu-applier-fixture';
import { muSessionHost } from './helpers/mu-session-host';
import { muBroadcastLeader } from './helpers/mu-broadcast-leader';

beforeEach(() => { _resetFollowerBootForTests(false); setFollowerNavigator(() => {}); });
const fixtures: ReturnType<typeof muApplierFixture>[] = [];
function fixture() {
  const f = muApplierFixture(); fixtures.push(f);
  for (const name of ['A', 'B', 'C']) f.store.register(name, `Cell/${name}`, false, 'PLCOutputBool');
  return f;
}
afterEach(() => {
  for (const f of fixtures.splice(0)) f.dispose();
  _resetFollowerBootForTests(null); setFollowerNavigator();
  setAuthorityRanking('strict'); resetSlotAuthority(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('remote matrix and races through the follower applier (9.6 / 9.12)', () => {
  it('9.6a establishes authority before the first signal dispatch', async () => {
    const f = fixture(), observed: boolean[][] = [];
    const apply = vi.spyOn(f.drive, 'applySyncData');
    f.store.subscribe('A', () => observed.push([isRemoteOwnershipActive(), f.drive.isOwner]));
    expect(isRemoteOwnershipActive()).toBe(false);
    f.mode.enter();
    await f.apply(f.sender.snapshot({ signals: [{ name: 'A', value: true }], drives: [{ a: '#drive', p: 42, s: 0 }] }));
    expect(observed).toEqual([[true, false]]);
    expect(apply).toHaveBeenCalledWith(42, 0);
  });

  it('9.6b preserves legacy force ranking and strict remote write-through of an existing pin', async () => {
    const f = fixture();
    f.store.forceSignal('B', false);
    setRemoteOwnershipActive(true);
    const remote = f.store.createWriter('replication:multiuser', 'remote');
    setAuthorityRanking('legacy');
    remote.set('B', true);
    expect(f.store.get('B')).toBe(false);
    expect(f.store.getForcedValue('B')).toBe(false);
    setAuthorityRanking('strict');
    remote.set('B', true);
    expect(f.store.get('B')).toBe(true);
    expect(f.store.isForced('B')).toBe(true);
    expect(f.store.getForcedValue('B')).toBe(true);
    // Follower mode additionally excludes all local force writers, independently
    // of the standalone authority-ranking compatibility flag.
    f.store.forceSignal('B', false); f.mode.enter();
    await f.apply(f.sender.snapshot({ signals: [{ name: 'B', value: true }] }));
    expect(f.store.get('B')).toBe(true);
  });
  it('9.6c unit: owner-only feedback checks both instance and drive ownership', () => {
    const store = new SignalStore();
    const registry = new NodeRegistry();
    const root = new Object3D();
    root.name = 'Conv';
    root.userData.realvirtual = { LayoutObject: { Label: 'Conv' }, Conveyor: {} };
    registry.registerNode('Conv', root);
    const target = scopeSignalName('Conv', 'Flow.Run');
    store.register(target, 'Conv/Flow.Run', false, 'PLCInputBool');
    store.register('Src.Run', '__iface__/Src.Run', false, 'PLCOutputBool');
    const manager = new SignalBindingManager(store, registry);
    manager.bind('Conv', root, {
      slot: 'Flow.Run', signal: 'Src.Run', direction: 'plcInput', enabled: true,
    });
    manager.tick(1 / 60);

    // Owner (default): the standalone legacy write-back reaches the source.
    expect(manager.writeToSource('Conv', 'Flow.Run', true)).toBe(true);
    expect(store.get('Src.Run')).toBe(true);

    // Isolated binding-owner predicate unit test, independent of session entry.
    // Separate branches cover instance-only and drive-only ownership; the
    // recovery test below covers production session authority across resync.
    const elements = (manager as unknown as {
      _elements: Map<string, { bindings: Map<string, {
        instance: { isOwner?: boolean } | null;
        drive: { isOwner?: boolean } | null;
      }> }>;
    })._elements;
    const binding = [...elements.get('Conv')!.bindings.values()][0];

    // Non-owner COMPONENT INSTANCE → no feedback write.
    binding.instance = { isOwner: false };
    expect(manager.writeToSource('Conv', 'Flow.Run', false)).toBe(false);
    expect(store.get('Src.Run')).toBe(true);

    // Non-owner DRIVE → no feedback write either.
    binding.instance = null;
    binding.drive = { isOwner: false };
    expect(manager.writeToSource('Conv', 'Flow.Run', false)).toBe(false);
    expect(store.get('Src.Run')).toBe(true);

    // Ownership restored → feedback flows again.
    binding.drive = { isOwner: true };
    expect(manager.writeToSource('Conv', 'Flow.Run', false)).toBe(true);
    expect(store.get('Src.Run')).toBe(false);
  });


  it('9.12a disconnect and resync retain authority until document navigation', async () => {
    _resetFollowerBootForTests(true);
    const f = muSessionHost(), room = crypto.randomUUID();
    const leader = await muBroadcastLeader(room, { drives: [{ a: '#drive', p: 0, s: 0 }] });
    const replay = vi.fn(); const off = f.host.signalReapply.register('#probe', replay);
    try {
      f.plugin.joinSession('', 'Follower', '#123456', 'follower', room, { transport: 'same-machine', sessionKey: leader.sender.key });
      await vi.waitFor(() => { f.frame(); expect(replay).toHaveBeenCalledTimes(1); });
      leader.control({ type: 'host_state', state: 'reconnecting' });
      await vi.waitFor(() => { f.frame(); expect(f.plugin.snapshot.statusMessage).toBe('Leader reconnecting...'); });
      // Phase 2+ follower boots keep remote authority through a disconnect;
      // restoring local simulation requires navigation out of follower mode.
      expect(isRemoteOwnershipActive()).toBe(true); expect(f.drive.isOwner).toBe(false);
      leader.setState({ drives: [{ a: '#drive', p: 6, s: 0 }] });
      leader.control({ type: 'host_state', state: 'present' });
      await vi.waitFor(() => { f.frame(); expect(replay).toHaveBeenCalledTimes(2); expect(f.drive.currentPosition).toBe(6); });
      expect(isRemoteOwnershipActive()).toBe(true); expect(f.drive.isOwner).toBe(false);
      f.plugin.leaveSession();
      expect(isRemoteOwnershipActive()).toBe(true); expect(f.drive.isOwner).toBe(false);
    } finally { off(); f.dispose(); leader.dispose(); }
  });

  it('9.12b an interleaved HMI force cannot displace the leader or create a local pin', async () => {
    const f = fixture();
    f.mode.enter();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let interleaved = false;
    f.store.subscribe('A', () => { interleaved = true; f.store.forceSignal('C', false); });
    await f.apply(f.sender.snapshot({ signals: [{ name: 'A', value: true }, { name: 'C', value: true }] }));
    expect(interleaved).toBe(true);
    expect(f.store.get('C')).toBe(true); expect(f.store.isForced('C')).toBe(false);
    expect(f.store.getForcedValue('C')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
