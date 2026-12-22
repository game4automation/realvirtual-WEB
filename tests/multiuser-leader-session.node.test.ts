// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MultiuserPlugin } from '../src/plugins/multiuser-plugin';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import type { MuTransport } from '../src/core/multiuser/rv-mu-transport';
import { LEADER_DOC, muLeaderFixture } from './helpers/mu-leader-fixture';
import { ensureMultiuserFromUrl } from '../src/features/multiuser-url';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fakeLocks() {
  const held = new Set<string>();
  return { held, manager: { request: async (name: string, _options: LockOptions, cb: (lock: Lock | null) => Promise<void>) => {
    if (held.has(name)) { await cb(null); return; }
    held.add(name);
    try { await cb({ name, mode: 'exclusive' } as Lock); } finally { held.delete(name); }
  } } as Pick<LockManager, 'request'> };
}

function session(ready: Promise<void> = Promise.resolve(), opened: Promise<void> = Promise.resolve()) {
  const f = muLeaderFixture(), plugin = new MultiuserPlugin();
  const callbacks = new Set<(raw: string) => void>(), packets: Record<string, unknown>[] = [];
  let open = false;
  const close = vi.fn(() => { open = false; });
  const transport: MuTransport = {
    get state() { return open ? 'open' : 'closed'; },
    open: vi.fn(async () => { await opened; open = true; }), close,
    send: raw => {
      const message = JSON.parse(raw); packets.push(message);
      if (message.type === 'room_join') for (const cb of callbacks) cb(JSON.stringify({ type: 'state_snapshot_request', target: 'synchronous-follower' }));
    },
    onMessage: cb => { callbacks.add(cb); return () => { callbacks.delete(cb); }; }, onStateChange: () => () => {},
  };
  const offTick = vi.fn();
  const context = {
    followerMode: { active: false }, whenSceneReady: () => ready,
    documentIdentity: () => ({ projectId: 'p', documentId: 'd' }),
    multiuserLeaderHost: f.host, emit: vi.fn(),
    simLoop: { onTick: () => offTick },
  } as unknown as PluginContext;
  plugin.init({} as RVViewer, context); plugin.transportFactory = () => transport;
  return { ...f, plugin, transport, close, packets, callbacks, offTick,
    start: () => plugin.startSession('', 'Leader', 'room', { transport: 'same-machine', leaderDoc: LEADER_DOC }),
    dispose() { plugin.dispose(); f.dispose(); } };
}

describe('MultiuserPlugin leader session lifecycle (plugins 1/3/4)', () => {
  it.each([false, true])('starts bfcache hosting from scratch only on persisted pageshow=%s', async persisted => {
    const locks = fakeLocks(), values = new Map<string, string>();
    vi.stubGlobal('navigator', { locks: locks.manager });
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
    const page = Object.assign(new EventTarget(), { location: new URL('http://localhost/?documentId=d') });
    vi.stubGlobal('window', page);
    const f = session();
    try {
      f.start(); await vi.waitFor(() => expect(f.packets.some(m => m.type === 'state_snapshot')).toBe(true));
      const first = f.packets.find(m => m.type === 'state_snapshot')!;
      page.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(locks.held.size).toBe(0));
      expect(f.plugin.snapshot.sessionActive).toBe(false); expect(values.has('rv-mu-local-host')).toBe(true);
      const count = f.packets.length;
      page.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
      if (persisted) {
        await vi.waitFor(() => expect(f.packets.some(m => m.type === 'state_snapshot' && m.epochNo === Number(first.epochNo) + 1)).toBe(true));
        expect(locks.held.size).toBe(1); expect(f.plugin.snapshot.sessionActive).toBe(true);
        expect(f.packets.filter(m => m.type === 'room_join')).toHaveLength(2);
      } else {
        await Promise.resolve(); await Promise.resolve();
        expect(f.packets).toHaveLength(count); expect(locks.held.size).toBe(0);
      }
      f.plugin.leaveSession(); expect(values.has('rv-mu-local-host')).toBe(false);
    } finally { f.dispose(); }
  });
  it.each([true, false])('delayed transport open after pagehide=%s publishes only in the healthy locked start', async hidden => {
    const locks = fakeLocks(); vi.stubGlobal('navigator', { locks: locks.manager });
    const page = Object.assign(new EventTarget(), { location: new URL('http://localhost/?documentId=d') });
    const values = new Map<string, string>();
    vi.stubGlobal('window', page);
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
    let resolve!: () => void;
    const f = session(Promise.resolve(), new Promise<void>(done => { resolve = done; }));
    const lockAtSend: number[] = [];
    const send = f.transport.send;
    f.transport.send = raw => { lockAtSend.push(locks.held.size); send(raw); };
    try {
      f.start(); await vi.waitFor(() => expect(f.transport.open).toHaveBeenCalledOnce());
      expect(locks.held.size).toBe(1); expect(f.packets).toHaveLength(0);
      if (hidden) {
        page.dispatchEvent(new Event('pagehide'));
        expect(f.close).toHaveBeenCalled();
        await vi.waitFor(() => expect(locks.held.size).toBe(0));
      }
      resolve();
      if (hidden) {
        await vi.waitFor(() => expect(f.close).toHaveBeenCalledTimes(2));
        expect(f.transport.state).toBe('closed'); expect(f.packets).toHaveLength(0);
        expect(f.plugin.snapshot.sessionActive).toBe(false); expect(locks.held.size).toBe(0);
        expect(f.callbacks.size).toBe(0); expect(values.has('rv-mu-local-host')).toBe(false);
      } else {
        await vi.waitFor(() => expect(f.packets.some(m => m.type === 'state_snapshot')).toBe(true));
        expect(f.plugin.snapshot.sessionActive).toBe(true); expect(locks.held.size).toBe(1);
        expect(lockAtSend.length).toBeGreaterThanOrEqual(2); expect(lockAtSend.every(n => n === 1)).toBe(true);
      }
    } finally { f.dispose(); }
  });
  it('reactivates a local hosted room after reload with a persisted, higher epoch', async () => {
    const locks = fakeLocks(), values = new Map<string, string>();
    vi.stubGlobal('navigator', { locks: locks.manager });
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
    const page = Object.assign(new EventTarget(), { location: new URL('http://localhost/?documentId=d') });
    vi.stubGlobal('window', page);
    const a = session(), b = session();
    try {
      a.start(); await vi.waitFor(() => expect(a.packets.some(m => m.type === 'state_snapshot')).toBe(true));
      const first = a.packets.find(m => m.type === 'state_snapshot')!;
      page.dispatchEvent(new Event('pagehide')); await Promise.resolve(); await Promise.resolve();
      expect(a.offTick).toHaveBeenCalledTimes(1); expect(values.has('rv-mu-local-host')).toBe(true);
      const ensure = vi.fn(async () => {}); await ensureMultiuserFromUrl({ features: { ensure } }, '');
      expect(ensure).toHaveBeenCalledWith('multiuser', 'command:multiuser.link');
      b.plugin.onModelLoaded();
      await vi.waitFor(() => expect(b.packets.some(m => m.type === 'state_snapshot')).toBe(true));
      const resumed = b.packets.find(m => m.type === 'state_snapshot')!;
      expect(resumed.epochNo).toBe(Number(first.epochNo) + 1); expect(resumed.epoch).not.toBe(first.epoch);
      b.plugin.leaveSession(); expect(values.has('rv-mu-local-host')).toBe(false);
    } finally { a.dispose(); b.dispose(); }
  });
  it('waits for scene readiness, opens as host, buffers synchronous snapshot requests, and disposes model services', async () => {
    const locks = fakeLocks(); vi.stubGlobal('navigator', { locks: locks.manager });
    let ready!: () => void;
    const f = session(new Promise<void>(resolve => { ready = resolve; }));
    const resolveAddress = vi.spyOn(f.host.registry, 'getAddressForNode');
    try {
      f.start(); expect(locks.held.size).toBe(0); expect(resolveAddress).not.toHaveBeenCalled();
      ready();
      await vi.waitFor(() => expect(f.packets.some(m => m.type === 'state_snapshot' && m.target === 'synchronous-follower')).toBe(true));
      expect(f.plugin.localRole).toBe('leader'); expect(f.plugin.isConnected).toBe(true);
      expect(f.packets[0]).toMatchObject({ type: 'room_join', role: 'host' });
      expect(locks.held).toEqual(new Set(['rv-sim-leader/["p","d"]']));
      f.plugin.onModelCleared(); await Promise.resolve(); await Promise.resolve();
      expect(f.offTick).toHaveBeenCalledTimes(1); expect(f.close).toHaveBeenCalledTimes(1);
      expect(f.callbacks.size).toBe(0); expect(locks.held.size).toBe(0);
      expect(f.plugin.snapshot.sessionActive).toBe(false);
    } finally { f.dispose(); }
  });

  it('rejects a second host for the document and can host again after explicit leave', async () => {
    const locks = fakeLocks(); vi.stubGlobal('navigator', { locks: locks.manager });
    const a = session(), b = session(), c = session();
    try {
      a.start(); await vi.waitFor(() => expect(a.plugin.isConnected).toBe(true));
      b.start(); await vi.waitFor(() => expect(b.plugin.snapshot.status).toBe('error'));
      expect(b.plugin.snapshot.statusMessage).toContain('Another tab'); expect(b.packets).toHaveLength(0);
      a.plugin.leaveSession(); await Promise.resolve(); await Promise.resolve();
      c.start(); await vi.waitFor(() => expect(c.plugin.isConnected).toBe(true));
    } finally { a.dispose(); b.dispose(); c.dispose(); }
  });

  it('cancels a start superseded while waiting for the document', async () => {
    const locks = fakeLocks(); vi.stubGlobal('navigator', { locks: locks.manager });
    let ready!: () => void;
    const f = session(new Promise<void>(resolve => { ready = resolve; }));
    try {
      f.start(); f.plugin.onDeactivate(); ready(); await Promise.resolve(); await Promise.resolve();
      expect(f.packets).toHaveLength(0); expect(locks.held.size).toBe(0);
    } finally { f.dispose(); }
  });
});
