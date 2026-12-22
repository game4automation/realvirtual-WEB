// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import { _resetFollowerBootForTests, followerSkippedSubsystems, MULTIUSER_WRITER_ID } from '../src/core/engine/rv-follower-flag';
import { buildFollowerUrl, buildLeaveUrl, setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { b64uEncode } from '../src/core/multiuser/rv-mu-crypto';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { RVSource } from '../src/core/engine/rv-source';
import { muSessionHost } from './helpers/mu-session-host';
import { muBroadcastLeader } from './helpers/mu-broadcast-leader';
import { followerBootProbes } from './helpers/follower-boot-probes';
import * as projectStore from '../src/core/project/project-store';

const project = { hasUnsavedWork: vi.fn(() => false), guardPlannerArrival: vi.fn(async () => true) };

const href = 'http://localhost/viewer?glb=cell.glb&documentId=doc#camera=front';
const secret = b64uEncode(new Uint8Array(32).fill(7));
const join = { serverUrl: '', joinCode: 'reload-room', name: 'Follower', color: '#123456',
  roomKey: 'room-key', sessionSecret: secret };
const cleanups: Array<() => void> = [];
let navigate: ReturnType<typeof vi.fn<(url: string) => void>>;

beforeEach(() => {
  _resetFollowerBootForTests(false);
  vi.stubGlobal('window', { location: new URL(href), addEventListener() {}, removeEventListener() {} });
  project.hasUnsavedWork.mockReset().mockReturnValue(false);
  project.guardPlannerArrival.mockReset().mockResolvedValue(true);
  vi.spyOn(projectStore, 'getProjectStore').mockReturnValue(project as unknown as projectStore.ProjectStore);
  navigate = vi.fn(); setFollowerNavigator(navigate);
});
afterEach(() => {
  try { for (const dispose of cleanups.splice(0).reverse()) dispose(); }
  finally {
    setFollowerNavigator(); resetSlotAuthority(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    _resetFollowerBootForTests(null);
  }
});

function session() {
  const f = muSessionHost(); cleanups.push(() => f.dispose()); return f;
}
function enter(f: ReturnType<typeof session>) {
  f.plugin.joinSession(join.serverUrl, join.name, join.color, 'follower', join.joinCode,
    { transport: 'same-machine', sessionSecret: secret, roomKey: join.roomKey });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function joinedFollower() {
  const f = session(), room = crypto.randomUUID();
  const leader = await muBroadcastLeader(room); cleanups.push(() => leader.dispose());
  const applied = vi.fn(); cleanups.push(f.host.signalReapply.register('#reload-probe', applied));
  f.plugin.joinSession('', join.name, join.color, 'follower', room,
    { transport: 'same-machine', sessionKey: leader.sender.key });
  await vi.waitFor(() => {
    f.frame(); expect(f.plugin.isConnected).toBe(true); expect(applied).toHaveBeenCalledOnce();
  });
  return f;
}

describe('enter and leave follower mode by document reload', () => {
  it('enters an unencrypted same-machine session without an invitation secret', async () => {
    const f = session();
    f.plugin.joinSession('', join.name, join.color, 'follower', join.joinCode, { transport: 'same-machine' });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    const target = new URL(navigate.mock.calls[0][0]);
    expect(target.searchParams.get('muRole')).toBe('follower');
    expect(new URLSearchParams(target.hash.slice(1)).has('k')).toBe(false);
    expect(f.mode.active).toBe(false);
  });
  it('ENTER without unsaved work navigates without opening a transport or entering authority', async () => {
    const f = session(), open = vi.fn(); f.plugin.transportFactory = open;
    const authority = vi.spyOn(f.mode, 'enter');
    enter(f);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith(buildFollowerUrl(href, join)));
    expect(project.guardPlannerArrival).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled(); expect(authority).not.toHaveBeenCalled();
    expect(f.mode.active).toBe(false);
    const target = new URL(navigate.mock.calls[0][0]);
    expect(target.searchParams.get('muRole')).toBe('follower');
    expect(target.searchParams.has('k')).toBe(false); expect(target.searchParams.has('rk')).toBe(false);
    expect(new URLSearchParams(target.hash.slice(1)).get('k')).toBe(secret);
  });

  it('Save waits for the guard and uses the final saved document address', async () => {
    const f = session(), guard = deferred<boolean>(), open = vi.fn();
    f.plugin.transportFactory = open; project.hasUnsavedWork.mockReturnValue(true);
    project.guardPlannerArrival.mockReturnValue(guard.promise);
    enter(f);
    await vi.waitFor(() => expect(project.guardPlannerArrival).toHaveBeenCalledOnce());
    expect(navigate).not.toHaveBeenCalled(); expect(f.mode.active).toBe(false);
    const saved = 'http://localhost/viewer?projectId=saved&documentId=new-doc#camera=front';
    window.location.href = saved; guard.resolve(true);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith(buildFollowerUrl(saved, join)));
    expect(open).not.toHaveBeenCalled(); expect(f.mode.active).toBe(false);
  });

  it('Discard may clear the old model during the guard and still navigates after true', async () => {
    const f = session(), guard = deferred<boolean>(), open = vi.fn();
    f.plugin.transportFactory = open; project.hasUnsavedWork.mockReturnValue(true);
    project.guardPlannerArrival.mockReturnValue(guard.promise);
    enter(f);
    await vi.waitFor(() => expect(project.guardPlannerArrival).toHaveBeenCalledOnce());
    expect(navigate).not.toHaveBeenCalled();
    f.plugin.onModelCleared(); guard.resolve(true);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith(buildFollowerUrl(href, join)));
    expect(open).not.toHaveBeenCalled(); expect(f.mode.active).toBe(false);
  });

  it('Cancel resolves false, keeps the normal document, and returns to idle', async () => {
    const f = session(), guard = deferred<boolean>(), open = vi.fn();
    f.plugin.transportFactory = open; project.hasUnsavedWork.mockReturnValue(true);
    project.guardPlannerArrival.mockReturnValue(guard.promise);
    enter(f);
    await vi.waitFor(() => expect(project.guardPlannerArrival).toHaveBeenCalledOnce());
    expect(navigate).not.toHaveBeenCalled(); guard.resolve(false);
    await vi.waitFor(() => expect(f.plugin.snapshot.status).toBe('idle'));
    expect(navigate).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
    expect(f.mode.active).toBe(false);
  });

  it('a reloaded follower applies a BroadcastChannel snapshot and signal, drive and MU deltas', async () => {
    _resetFollowerBootForTests(true);
    const f = session(), room = crypto.randomUUID();
    f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
    const geometry = new BoxGeometry(.1, .1, .1), material = new MeshBasicMaterial();
    const node = new Mesh(geometry, material); node.name = 'Source'; f.root.add(node);
    const source = new RVSource(node); source.sourceIsTemplate = true;
    source.spawnParent = f.root; source.setTemplate(node); f.tm.sources.push(source);
    f.addresses.set('#source', node);
    cleanups.push(() => { source.dispose(); geometry.dispose(); material.dispose(); });
    const mu = { k: 1, src: '#source', pos: [1, 2, 3] as [number, number, number],
      rot: [0, 0, 0, 1] as [number, number, number, number] };
    const leader = await muBroadcastLeader(room, { signals: [{ name: 'Run', value: true }],
      drives: [{ a: '#drive', p: 10, s: 0 }], mus: [mu] });
    cleanups.push(() => leader.dispose());
    f.plugin.joinSession('', 'Follower', join.color, 'follower', room,
      { transport: 'same-machine', sessionKey: leader.sender.key });
    await vi.waitFor(() => {
      f.frame(); expect(f.store.get('Run')).toBe(true);
      expect(f.drive.currentPosition).toBe(10); expect(f.tm.mus).toHaveLength(1);
    });
    expect(f.tm.mus[0].getWorldPosition(new Vector3()).toArray()).toEqual(mu.pos);
    await leader.publish(leader.sender.signalDelta([{ name: 'Run', value: false }]));
    await leader.publish(leader.sender.driveSync([{ a: '#drive', p: 25, s: 0 }]));
    await leader.publish(leader.sender.muSync({ mus: [{ ...mu, pos: [4, 5, 6] }] }));
    const run = { running: true, paused: true, speed: 2, resetCount: 0 };
    await leader.publish(leader.sender.simState(run));
    await vi.waitFor(() => {
      f.frame(); expect(f.store.get('Run')).toBe(false); expect(f.drive.currentPosition).toBe(25);
      expect(f.tm.mus[0].getWorldPosition(new Vector3()).toArray()).toEqual([4, 5, 6]);
      expect(f.plugin.snapshot.leaderRunState).toEqual(run);
    });
    for (let tick = 0; tick < 120; tick++) f.frame();
    expect(f.mode.active).toBe(true); expect(f.drive.isOwner).toBe(false);
    expect(f.store.rejectedWriterIds()).toEqual([]);
    expect(f.store.getWriterInventory().filter(w => w.signal === 'Run').map(w => w.writerId)).toEqual([MULTIUSER_WRITER_ID]);
    f.store.createWriter('component:local-reload-probe', 'component').set('Run', true);
    expect(f.store.get('Run')).toBe(false);
    expect(f.store.rejectedWriterIds()).toEqual(['component:local-reload-probe']);
    expect(leader.errors).toEqual([]); expect(navigate).not.toHaveBeenCalled();
  });

  it('LEAVE navigates to the document URL; the next normal boot starts logic and sources', async () => {
    _resetFollowerBootForTests(true);
    window.location.href = buildFollowerUrl(href, join);
    const f = await joinedFollower(); f.plugin.leaveSession();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith(buildLeaveUrl(window.location.href)));
    const target = new URL(navigate.mock.calls[0][0]);
    for (const name of ['muRole', 'server', 'joinCode', 'name', 'role', 'multiuserColor', 'k', 'rk']) {
      expect(target.searchParams.has(name), name).toBe(false);
      expect(new URLSearchParams(target.hash.slice(1)).has(name), name).toBe(false);
    }
    expect(target.searchParams.get('glb')).toBe('cell.glb');
    // The browser reload creates new services. Dispose the outgoing follower's services first.
    for (const dispose of cleanups.splice(0).reverse()) dispose();
    resetSlotAuthority();
    _resetFollowerBootForTests(false); window.location.href = target.href;
    const normal = followerBootProbes(); cleanups.push(() => normal.dispose());
    for (const id of ['logic-engine', 'source-spawn'] as const) {
      await normal.FOLLOWER_BOOT_SUBSYSTEMS[id].start();
      expect(normal.FOLLOWER_BOOT_SUBSYSTEMS[id].observe(), id).toBe(true);
    }
    expect(followerSkippedSubsystems()).toEqual([]);
  });

  for (const action of ['model-cleared', 'deactivate', 'dispose'] as const) {
    it(`${action} cleans up a follower without navigating`, async () => {
      _resetFollowerBootForTests(true); window.location.href = buildFollowerUrl(href, join);
      const f = await joinedFollower();
      if (action === 'model-cleared') f.plugin.onModelCleared();
      else if (action === 'deactivate') f.plugin.onDeactivate();
      else f.plugin.dispose();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(navigate).not.toHaveBeenCalled(); expect(f.plugin.snapshot.status).toBe('idle');
    });
  }
});

describe('follower reload URLs', () => {
  it('preserves document query and hash parameters, keeps secrets in the fragment, and is idempotent', () => {
    const current = `${href}&rk=old-room&k=old-secret`;
    const follower = buildFollowerUrl(current, join), target = new URL(follower);
    expect(target.pathname).toBe('/viewer'); expect(target.searchParams.get('glb')).toBe('cell.glb');
    expect(target.searchParams.get('documentId')).toBe('doc');
    expect(target.searchParams.get('joinCode')).toBe(join.joinCode);
    expect(target.searchParams.get('name')).toBe(join.name);
    expect(target.searchParams.get('role')).toBe('follower');
    expect(target.searchParams.get('muRole')).toBe('follower');
    const hash = new URLSearchParams(target.hash.slice(1));
    expect(hash.get('camera')).toBe('front'); expect(hash.getAll('rk')).toEqual([join.roomKey]);
    expect(hash.getAll('k')).toEqual([secret]); expect(target.search).not.toContain(secret);
    expect(buildFollowerUrl(follower, join)).toBe(follower);
    expect(buildLeaveUrl(follower)).toBe(href); expect(buildLeaveUrl(buildLeaveUrl(follower))).toBe(href);
  });

  it('removes legacy join aliases and query secrets while preserving the document address', () => {
    const current = new URL(href);
    for (const key of ['muRole', 'server', 'relay', 'multiuserServer', 'joinCode', 'code', 'name',
      'multiuserName', 'multiuserColor', 'role', 'multiuserRole', 'k']) current.searchParams.set(key, 'old');
    current.hash += '&rk=room&k=secret';
    expect(buildLeaveUrl(current.href)).toBe(href);
    const remote = new URL(buildFollowerUrl(current.href, { ...join, serverUrl: 'wss://relay.example/multiuser' }));
    expect(remote.searchParams.get('server')).toBe('wss://relay.example/multiuser');
    expect(remote.searchParams.has('relay')).toBe(false); expect(remote.searchParams.has('k')).toBe(false);
  });
});
