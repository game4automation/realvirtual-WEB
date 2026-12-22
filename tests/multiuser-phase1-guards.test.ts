// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests, MULTIUSER_WRITER_ID } from '../src/core/engine/rv-follower-flag';
import { isRemoteOwnershipActive, resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { buildMultiuserShareUrl, setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import type { MuTransport, MuTransportState } from '../src/core/multiuser/rv-mu-transport';
import { muSessionHost } from './helpers/mu-session-host';
import { MuTestSender, type MuTestPacket } from './helpers/mu-test-sender';

vi.mock('../src/core/hmi/usage-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/hmi/usage-gate')>()),
  isUsageLocked: () => false,
  whenUsageGranted: () => Promise.resolve(),
  // deferred terms (fix/demo-onboarding-quiet): settled for these guards
  needsTermsForAction: () => false,
  requireTermsForAction: async () => true,
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  _resetFollowerBootForTests(null);
  setFollowerNavigator();
  resetSlotAuthority();
  vi.restoreAllMocks();
});

function player(id: string, role = 'follower') {
  return { id, name: 'Browser', color: '#2196F3', role, xrMode: 'none' };
}

async function setup(role = 'observer') {
  _resetFollowerBootForTests(true);
  setFollowerNavigator(() => {});
  const f = muSessionHost();
  const owners = [{ isOwner: true }, { isOwner: true }, { isOwner: true }];
  f.tm.sources.push(owners[0] as never);
  f.tm.sinks.push(owners[1] as never);
  f.tm.zones.add(owners[2] as never);
  cleanups.push(() => {
    f.tm.sources.length = f.tm.sinks.length = 0; f.tm.zones.clear();
    f.dispose();
  });
  f.store.register('Start', 'Cell/Signals/Start', false, 'PLCOutputBool');
  const sent: Record<string, unknown>[] = [];
  const sockets: Array<{
    transport: MuTransport;
    receive(message: object): void;
    change(state: MuTransportState): void;
  }> = [];
  f.plugin.transportFactory = () => {
    let state: MuTransportState = 'idle';
    const messages = new Set<(raw: string) => void>();
    const states = new Set<(state: MuTransportState) => void>();
    const change = (next: MuTransportState) => {
      state = next;
      for (const cb of [...states]) cb(next);
    };
    const transport: MuTransport = {
      get state() { return state; },
      async open() { change('open'); },
      close() { change('closed'); },
      send(raw) { sent.push(JSON.parse(raw)); },
      onMessage(cb) { messages.add(cb); return () => { messages.delete(cb); }; },
      onStateChange(cb) { states.add(cb); return () => { states.delete(cb); }; },
    };
    sockets.push({ transport, change, receive(message) {
      for (const cb of messages) cb(JSON.stringify(message));
    } });
    return transport;
  };
  const join = async (nextRole = role) => {
    f.plugin.joinSession('', 'Browser', '#2196F3', nextRole, 'ABC123', { transport: 'same-machine' });
    await vi.waitFor(() => expect(f.plugin.isConnected).toBe(true));
  };
  const receive = (message: object) => sockets.at(-1)!.receive(message);
  const publish = async (packet: Promise<MuTestPacket> | MuTestPacket): Promise<void> => {
    const ready = await packet;
    for (const before of ready.before ?? []) await publish(before);
    receive({ ...ready.inner, ...ready.head });
  };
  const sender = new MuTestSender({ plaintext: true });
  const sync = async (position = 0) => {
    await publish(sender.snapshot({ signals: [{ name: 'Start', value: true }],
      drives: [{ a: '#drive', p: position, s: 0 }] }));
    await vi.waitFor(() => {
      f.frame();
      expect(f.store.get('Start')).toBe(true);
      expect(f.drive.currentPosition).toBe(position);
    });
  };
  const expectFollowerOwnership = () => {
    expect(isRemoteOwnershipActive()).toBe(true);
    expect(f.drive.isOwner).toBe(false);
    for (const owner of owners) expect(owner.isOwner).toBe(false);
    expect(f.tm.stopperPushEnabled).toBe(false);
    expect(f.tm.preplacedActivationBlocked).toBe(true);
    expect(f.store.isWriteAllowed({ writerId: 'component:local', writerKind: 'component' })).toBe(false);
    expect(f.store.isWriteAllowed({ writerId: MULTIUSER_WRITER_ID, writerKind: 'remote' })).toBe(true);
  };
  await join();
  return { ...f, sent, sockets, join, receive, publish, sync, sender, expectFollowerOwnership };
}

describe('Phase 1 multiuser client guards on v2', () => {
  it.each(['observer', 'unknown'])('keeps %s read-only after the required follower reload, retaining presence', async role => {
    const f = await setup(role);
    expect(f.plugin.localRole).toBe('follower');
    expect(f.sent).toEqual([{ type: 'room_join', joinCode: 'ABC123', role: 'follower',
      name: 'Browser', color: '#2196F3' }]);
    f.sent.length = 0;
    // V2 removed every v1 write/presence forwarding API, including the annotation side channel.
    // Check each former path explicitly; local signal/drive authority is guarded independently.
    for (const method of ['writeSignal', 'jogDrive', 'stopDrive', 'sendLookAt', 'toggleSharedView',
      'sendCursorRay', 'isSharedViewOperator']) expect(f.plugin).not.toHaveProperty(method);
    await f.sync();
    f.expectFollowerOwnership();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    f.store.createWriter('component:local', 'component').set('Start', false);
    expect(f.store.get('Start')).toBe(true);
    expect(f.drive.isOwner).toBe(false);
    expect(f.sent).toEqual([]);
    warn.mockRestore();
    f.plugin.leaveSession();
    expect(f.sockets[0].transport.state).toBe('closed');
    expect(f.sent).toEqual([]);
    f.expectFollowerOwnership();
  });

  it('replaces the v1 operator write role with follower authority and rechecks it after rejoining', async () => {
    const f = await setup('operator');
    expect(f.plugin.localRole).toBe('follower');
    await f.sync();
    f.expectFollowerOwnership();
    await f.join('observer');
    expect(f.plugin.localRole).toBe('follower');
    expect(f.sockets[0].transport.state).toBe('closed');
    expect(f.sent.filter(message => message.type === 'room_join').map(message => message.role))
      .toEqual(['follower', 'follower']);
    await f.sync(6);
    f.expectFollowerOwnership();
    expect(f.drive.currentPosition).toBe(6);
  });

  it('filters only the assigned player ID, including after a reconnect assigns a new ID', async () => {
    const f = await setup();
    // P4 observers only download the model; they never appear as participants.
    const roster = [player('self'), player('other'), player('download', 'observer')];
    f.receive({ type: 'room_state', players: roster });
    // Before the targeted snapshot, no display name is treated as identity.
    // V2 assigns identity in room_state, independently of any model snapshot.
    await vi.waitFor(() => { f.frame(); expect(f.plugin.getConnectedUsers().map(p => p.id)).toEqual(['self', 'other']); });
    f.receive({ type: 'room_state', selfId: 'self', players: roster });
    await vi.waitFor(() => { f.frame(); expect(f.plugin.getConnectedUsers().map(p => p.id)).toEqual(['other']); });
    await f.join();
    f.receive({ type: 'room_state', selfId: 'new-self', players: [player('self'), player('new-self'), player('download', 'observer')] });
    await vi.waitFor(() => { f.frame(); expect(f.plugin.getConnectedUsers().map(p => p.id)).toEqual(['self']); });
  });

  it('retains follower ownership on transport close, drops stale delivery and resyncs after explicit rejoin', async () => {
    const f = await setup();
    await f.sync();
    f.expectFollowerOwnership();
    const apply = vi.spyOn(f.drive, 'applySyncData');
    // Queue an incoming v2 delta, then lose the transport before its render-frame drain.
    await f.publish(f.sender.driveSync([{ a: '#drive', p: 99, s: 0 }]));
    f.sockets[0].change('closed');
    f.expectFollowerOwnership();
    expect(f.plugin.snapshot.status).toBe('error');
    expect(f.sockets).toHaveLength(1);
    // V2 preserves the last replicated scene on loss; explicit rejoin disposes its pending frame.
    // Neither that buffered frame nor a late message from the old transport may enter the new session.
    await f.join();
    const stale = await f.sender.driveSync([{ a: '#drive', p: 100, s: 0 }]);
    f.sockets[0].receive({ ...stale.inner, ...stale.head });
    f.frame();
    expect(f.drive.currentPosition).toBe(0);
    expect(apply).not.toHaveBeenCalled();
    await f.sync(6);
    f.expectFollowerOwnership();
    expect(f.drive.currentPosition).toBe(6);
    f.plugin.leaveSession();
    f.expectFollowerOwnership();
  });

  it.each(['reconnecting', 'gone'] as const)('retains ownership when host_state reports the leader %s', async state => {
    const f = await setup();
    await f.sync();
    f.receive({ type: 'room_state', selfId: 'self', players: [player('host', 'host'), player('self'), player('peer')] });
    await vi.waitFor(() => { f.frame(); expect(f.plugin.getConnectedUsers()).toHaveLength(2); });
    // V2 room_state updates presence; host_state, rather than v1 room_leave, owns host liveness.
    f.receive({ type: 'room_state', selfId: 'self', players: [player('host', 'host'), player('self')] });
    await vi.waitFor(() => { f.frame(); expect(f.plugin.getConnectedUsers()).toHaveLength(1); });
    f.expectFollowerOwnership();
    f.receive({ type: 'host_state', state });
    await vi.waitFor(() => {
      f.frame();
      expect(f.plugin.snapshot.statusMessage).toBe(state === 'gone' ? 'Leader disconnected. Ask the host for a new link.' : 'Leader reconnecting...');
    });
    f.expectFollowerOwnership();
    f.sent.length = 0;
    f.receive({ type: 'host_state', state: 'present' });
    if (state === 'gone') {
      // plan-2383 Phase 4B: `gone` is final - the follower stays frozen and never resyncs.
      for (let i = 0; i < 5; i++) { f.frame(); await Promise.resolve(); }
      expect(f.sent).toEqual([]);
      expect(f.plugin.snapshot.statusMessage).toBe('Leader disconnected. Ask the host for a new link.');
      f.expectFollowerOwnership();
      return;
    }
    await vi.waitFor(() => { f.frame(); expect(f.sent).toEqual([{ type: 'resync' }]); });
    await f.sync(7);
    f.expectFollowerOwnership();
  });

  it('Phase 4B (plugin level, no real transport): gone is final, drops the leader from the roster and ignores a returning leader', async () => {
    const f = await setup();
    await f.sync(5);
    f.receive({ type: 'room_state', selfId: 'self', players: [player('host', 'host'), player('self')] });
    await vi.waitFor(() => { f.frame(); expect(f.plugin.snapshot.playerCount).toBe(1); });
    // The relay-style reduced roster, then gone, in one turn: the roster must still update.
    f.receive({ type: 'room_state', selfId: 'self', players: [player('self')] });
    f.receive({ type: 'host_state', state: 'gone' });
    await vi.waitFor(() => { f.frame(); expect(f.plugin.snapshot.statusMessage).toBe('Leader disconnected. Ask the host for a new link.'); });
    expect(f.plugin.snapshot.playerCount).toBe(0); expect(f.plugin.getConnectedUsers()).toEqual([]);
    f.expectFollowerOwnership();
    f.sent.length = 0;
    // The original leader returns with a new epoch: nothing is attached.
    f.sender.nextEpoch();
    f.receive({ type: 'host_state', state: 'present', hostEpoch: 'returned' });
    await f.publish(f.sender.snapshot({ signals: [{ name: 'Start', value: false }], drives: [{ a: '#drive', p: 77, s: 0 }] }));
    for (let i = 0; i < 5; i++) { f.frame(performance.now() + 10_000 * i); await Promise.resolve(); }
    expect(f.sent).toEqual([]);
    expect(f.store.get('Start')).toBe(true); expect(f.drive.currentPosition).toBe(5);
    expect(f.plugin.snapshot.statusMessage).toBe('Leader disconnected. Ask the host for a new link.');
    f.expectFollowerOwnership();
  });

  it('Phase 4B (plugin level): an explicit rejoin after gone attaches the leader again', async () => {
    const f = await setup();
    await f.sync(5);
    f.receive({ type: 'host_state', state: 'gone' });
    await vi.waitFor(() => { f.frame(); expect(f.plugin.snapshot.statusMessage).toBe('Leader disconnected. Ask the host for a new link.'); });
    await f.join();
    expect(f.plugin.snapshot.statusMessage).toBe('');
    f.receive({ type: 'host_state', state: 'present', hostEpoch: 'rejoined' });
    await f.sync(9);
    expect(f.plugin.snapshot.statusMessage).toBe('');
    f.expectFollowerOwnership();
  });

  it('keeps deactivated sync inert, resumes on an explicit join and retains authority on model clear', async () => {
    const f = await setup('operator');
    await f.sync();
    f.plugin.onDeactivate();
    f.plugin.onDeactivate();
    f.expectFollowerOwnership();
    f.sent.length = 0;
    await f.publish(f.sender.driveSync([{ a: '#drive', p: 99, s: 0 }]));
    f.frame();
    expect(f.drive.currentPosition).toBe(0);
    expect(f.sent).toEqual([]);
    f.plugin.onActivate();
    await f.join();
    f.receive({ type: 'room_state', selfId: 'self', players: [player('self'), player('peer')] });
    await vi.waitFor(() => { f.frame(); expect(f.plugin.getConnectedUsers().map(p => p.id)).toEqual(['peer']); });
    await f.sync(8);
    f.expectFollowerOwnership();
    f.plugin.onModelCleared();
    f.expectFollowerOwnership();
    expect(f.sockets.at(-1)!.transport.state).toBe('closed');
    expect(f.plugin.getConnectedUsers()).toEqual([]);
  });
});

describe('Phase 1 share links', () => {
  it('preserves stable document, mode and project URL values without a shared sender identity', () => {
    const current = new URL('https://viewer.test/app/');
    const context = { doc: 'document-uuid', mode: 'hmi', project: 'project-uuid',
      projectUrl: 'https://models.test/p/Station A/' };
    for (const [key, value] of Object.entries(context)) current.searchParams.set(key, value);
    for (const [key, value] of Object.entries({ name: 'Alice', multiuserName: 'Alice',
      role: 'operator', multiuserRole: 'operator', multiuserColor: '#fff', mcpPort: '5100' })) {
      current.searchParams.set(key, value);
    }
    const share = new URL(buildMultiuserShareUrl(current.toString(), 'wss://relay.test/relay', 'ABC123'));
    for (const [key, value] of Object.entries(context)) expect(share.searchParams.get(key)).toBe(value);
    expect(share.origin + share.pathname).toBe('https://viewer.test/app/');
    expect(share.searchParams.get('server')).toBe('wss://relay.test/relay');
    expect(share.searchParams.get('joinCode')).toBe('ABC123');
    expect([...share.searchParams.keys()].sort()).toEqual([...Object.keys(context), 'server', 'joinCode'].sort());
  });

  it.each(['model', 'scene', 'glb'])('retains legacy %s deep links and their model option', key => {
    const current = new URL('https://viewer.test/');
    current.searchParams.set(key, 'Cell/Station A.glb');
    current.searchParams.set('option', 'extended');
    const share = new URL(buildMultiuserShareUrl(current.toString(), '', ''));
    expect(share.searchParams.get(key)).toBe('Cell/Station A.glb');
    expect(share.searchParams.get('option')).toBe('extended');
    expect(share.searchParams.has('name')).toBe(false);
  });
});
