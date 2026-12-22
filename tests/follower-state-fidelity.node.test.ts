// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { BoxGeometry, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import { RVMovingUnit, InstancedMovingUnit } from '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { muSessionHost } from './helpers/mu-session-host';
import { muBroadcastLeader } from './helpers/mu-broadcast-leader';
import type { MuState } from '../src/core/multiuser/rv-mu-protocol';

beforeEach(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://localhost/?muRole=follower') }));
  _resetFollowerBootForTests(true); setFollowerNavigator(() => {});
});

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); resetSlotAuthority(); _resetFollowerBootForTests(null); setFollowerNavigator(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function session() {
  const f = muSessionHost(); cleanup.push(() => f.dispose()); return f;
}

// A self-template Source uses the real template/clone/pool paths without a DOM marker.
function addSource(f: ReturnType<typeof muSessionHost>) {
  const geometry = new BoxGeometry(.1, .1, .1), material = new MeshBasicMaterial();
  const node = new Mesh(geometry, material); node.name = 'Source'; f.root.add(node);
  const source = new RVSource(node);
  source.sourceIsTemplate = true; source.spawnParent = f.root;
  source.spawnInterval = .01; source.spawnMode = 'Interval'; source.setTemplate(node);
  f.tm.sources.push(source); f.addresses.set('#source', node);
  cleanup.push(() => { source.dispose(); geometry.dispose(); material.dispose(); });
  return source;
}

async function join(f: ReturnType<typeof muSessionHost>, mus: MuState[] = []) {
  const room = crypto.randomUUID(), leader = await muBroadcastLeader(room, { mus });
  cleanup.push(() => leader.dispose());
  f.plugin.joinSession('', 'Follower', '#123456', 'follower', room, { transport: 'same-machine', sessionKey: leader.sender.key });
  await vi.waitFor(() => { f.frame(); expect(leader.requests).toHaveLength(1); expect(f.plugin.isConnected).toBe(true); });
  return leader;
}

const state = (k: number, x: number): MuState => ({ k, src: '#source', pos: [x, 2, 3], rot: [0, 0, 0, 1] });
const position = (mu: RVMovingUnit | InstancedMovingUnit) => mu.getWorldPosition(new Vector3()).toArray();

describe('follower state fidelity through public entry points', () => {
  it('merges cumulative deltas, removes only reliable despawns or complete snapshot omissions', async () => {
    const f = session(); addSource(f);
    const a = state(1, 1), b = state(2, 10), leader = await join(f, [a, b]);
    await vi.waitFor(() => { f.frame(); expect(f.tm.mus).toHaveLength(2); });
    const [first, second] = f.tm.mus;
    await leader.publish(leader.sender.muSync({ mus: [{ ...a, pos: [5, 2, 3] }] }));
    await vi.waitFor(() => { f.frame(); expect(position(first)).toEqual([5, 2, 3]); });
    expect(f.tm.mus).toEqual([first, second]); expect(position(second)).toEqual(b.pos);
    // Use a following reliable signal as a delivery fence for the empty delta.
    f.store.register('Fence', 'Test/Fence', false, 'PLCOutputBool');
    await leader.publish(leader.sender.muSync({ mus: [] }));
    await leader.publish(leader.sender.signalDelta([{ name: 'Fence', value: true }]));
    await vi.waitFor(() => { f.frame(); expect(f.store.get('Fence')).toBe(true); });
    expect(f.tm.mus).toEqual([first, second]); expect(position(second)).toEqual(b.pos);
    await leader.publish(leader.sender.muLifecycle({ removed: [2] }));
    await vi.waitFor(() => { f.frame(); expect(f.tm.hasMU(second)).toBe(false); });
    expect(second.node.parent).toBeNull();
    // A full state can reintroduce B, and a subsequent complete snapshot removes it.
    leader.setState({ mus: [a, b] }); await leader.broadcastSnapshot();
    await vi.waitFor(() => { f.frame(); expect(f.tm.mus).toHaveLength(2); });
    const restoredB = f.tm.mus.find(mu => mu !== first)!;
    leader.setState({ mus: [a] }); await leader.broadcastSnapshot();
    await vi.waitFor(() => { f.frame(); expect(f.tm.mus).toEqual([first]); });
    expect(restoredB.node.parent).toBeNull(); expect(leader.errors).toEqual([]);
  });

  it('requests a real session resync when an unknown MU cannot be created from its source', async () => {
    const f = session(); addSource(f);
    const a = state(1, 1), leader = await join(f, [a]);
    await vi.waitFor(() => { f.frame(); expect(f.tm.mus).toHaveLength(1); });
    const original = f.tm.mus[0];
    await leader.publish(leader.sender.muSync({ mus: [{ ...state(2, 10), src: '#missing-source' }] }));
    await vi.waitFor(() => { f.frame(); expect(leader.requests).toHaveLength(2); });
    expect(f.tm.mus).toEqual([original]); expect(position(original)).toEqual(a.pos);
    expect(leader.errors).toEqual([]);
  });
});
