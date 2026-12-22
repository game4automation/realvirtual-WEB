// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import type { MuTransport } from '../src/core/multiuser/rv-mu-transport';

const loading = { requested: 0, ready: false, gate: Promise.resolve(), cryptoRequested: 0, cryptoFinished: 0, cryptoGate: Promise.resolve() };
beforeEach(() => {
  vi.resetModules(); loading.requested = 0; loading.ready = false;
  loading.cryptoRequested = 0; loading.cryptoFinished = 0; loading.cryptoGate = Promise.resolve();
  vi.doMock('../src/core/multiuser/rv-mu-crypto', async () => {
    const actual = await vi.importActual<typeof import('../src/core/multiuser/rv-mu-crypto')>('../src/core/multiuser/rv-mu-crypto');
    return { ...actual, deriveSessionKey: async (...args: Parameters<typeof actual.deriveSessionKey>) => {
      loading.cryptoRequested++; await loading.cryptoGate;
      const key = await actual.deriveSessionKey(...args);
      loading.cryptoFinished++; return key;
    } };
  });
  vi.doMock('../src/core/multiuser/rv-mu-leader-publisher', async () => {
    loading.requested++;
    await loading.gate;
    const actual = await vi.importActual<typeof import('../src/core/multiuser/rv-mu-leader-publisher')>('../src/core/multiuser/rv-mu-leader-publisher');
    loading.ready = true;
    return actual;
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function startup(available = true, sceneReady = Promise.resolve(), options: { lockReady?: Promise<void>; relay?: boolean; resume?: boolean } = {}) {
  const locks = new Set<string>(), values = new Map<string, string>();
  const requestLock = vi.fn(async (name: string, _options: LockOptions, cb: (lock: Lock | null) => Promise<void>) => {
    await options.lockReady;
    if (!available) { await cb(null); return; }
    locks.add(name);
    try { await cb({ name } as Lock); } finally { locks.delete(name); }
  });
  vi.stubGlobal('navigator', { locks: { request: requestLock } });
  const page = Object.assign(new EventTarget(), { location: new URL('http://localhost/?documentId=d') });
  vi.stubGlobal('window', page);
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
  const { MultiuserPlugin } = await import('../src/plugins/multiuser-plugin');
  const plugin = new MultiuserPlugin(), packets: Record<string, unknown>[] = [], callbacks = new Set<(raw: string) => void>();
  const open = vi.fn(async () => {}), close = vi.fn();
  const transport: MuTransport = { state: 'open', open, close,
    send: raw => {
      // These assertions cover every frame, including synchronous room_join.
      expect(loading.ready).toBe(true); expect(locks.size).toBe(1);
      const message = JSON.parse(raw); packets.push(message);
      if (message.type === 'room_join') for (const cb of callbacks) {
        cb(JSON.stringify({ type: 'room_state', players: [{ followCamera: true }] }));
        cb(JSON.stringify({ type: 'state_snapshot_request', target: 'early-follower' }));
      }
    },
    onMessage: cb => { callbacks.add(cb); return () => { callbacks.delete(cb); }; }, onStateChange: () => () => {},
  };
  const events = new Map<string, () => void>();
  const store = new SignalStore(), position = new Vector3();
  store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
  // Keep one changed value below the publisher's keyframe size threshold.
  for (let i = 0; i < 20; i++) store.register(`S${i}`, `Cell/S${i}`, false, 'PLCOutputBool');
  const writer = store.createWriter('test:startup', 'plugin');
  const context = { whenSceneReady: () => sceneReady, followerMode: { active: false },
    documentIdentity: () => ({ projectId: 'p', documentId: 'd' }), emit() {},
    camera: { getCameraState: () => ({ position, target: new Vector3() }) },
    overlay: { camera: () => new PerspectiveCamera(), selectedNodes: [] },
    multiuserLeaderHost: { signalStore: store, registry: null, drives: [], simTime: 0, isSimulationPaused: false,
      runtime: { isAttached: true }, on: (event: string, cb: () => void) => { events.set(event, cb); return () => { events.delete(event); }; } },
    simLoop: { onTick: () => () => {} },
  } as unknown as PluginContext;
  plugin.init({} as RVViewer, context); plugin.transportFactory = () => transport;
  const leaderDoc = { kind: 'url', projectId: 'p', documentId: 'd', revision: 'r', url: 'model.glb' } as const;
  if (options.resume) {
    values.set('rv-mu-local-host', JSON.stringify({ doc: leaderDoc, projectId: 'p', documentId: 'd', room: 'room', name: 'Host', url: '' }));
    plugin.onModelLoaded();
  } else plugin.startSession(options.relay ? 'ws://localhost' : '', 'Host', 'room', {
    transport: options.relay ? 'connect' : 'same-machine', sessionSecret: 'A'.repeat(43), leaderDoc,
  });
  return { plugin, packets, locks, page, open, close, events, requestLock, writer, position };
}

describe('host startup import and lifecycle barriers (plugins 3/4/9, tier-boundary 7)', { timeout: 30_000 }, () => {
  it.each([false, true])('guards automatic persisted-host resume before scene readiness, pagehide=%s', async hidden => {
    loading.gate = Promise.resolve(); const scene = deferred();
    const f = await startup(true, scene.promise, { resume: true });
    try {
      expect(f.open).not.toHaveBeenCalled(); expect(f.locks.size).toBe(0);
      if (hidden) f.page.dispatchEvent(new Event('pagehide'));
      scene.resolve();
      await vi.dynamicImportSettled();
      if (hidden) {
        expect(loading.requested).toBe(0); expect(f.requestLock).not.toHaveBeenCalled();
        expect(f.open).not.toHaveBeenCalled(); expect(f.packets).toEqual([]);
        expect(f.plugin.snapshot.sessionActive).toBe(false); expect(f.locks.size).toBe(0);
      } else {
        await vi.waitFor(() => expect(f.packets.some(p => p.type === 'state_snapshot')).toBe(true));
        expect(f.packets[0]).toMatchObject({ type: 'room_join', role: 'host', joinCode: 'room' });
        expect(f.plugin.snapshot.sessionActive).toBe(true); expect(f.locks.size).toBe(1);
      }
    } finally { scene.resolve(); f.plugin.dispose(); }
  });

  it.each([false, true])('guards a persisted pageshow restart before scene readiness, pagehide=%s', async hidden => {
    loading.gate = Promise.resolve(); const scene = deferred();
    const f = await startup(true, scene.promise, { resume: true });
    try {
      f.page.dispatchEvent(new Event('pagehide'));
      f.page.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      if (hidden) f.page.dispatchEvent(new Event('pagehide'));
      scene.resolve();
      await vi.dynamicImportSettled();
      if (hidden) {
        expect(loading.requested).toBe(0); expect(f.requestLock).not.toHaveBeenCalled();
        expect(f.packets).toEqual([]); expect(f.plugin.snapshot.sessionActive).toBe(false);
        expect(f.locks.size).toBe(0);
      } else {
        await vi.waitFor(() => expect(f.packets.some(p => p.type === 'state_snapshot')).toBe(true));
        expect(f.packets.filter(p => p.type === 'room_join')).toHaveLength(1);
        expect(f.plugin.snapshot.sessionActive).toBe(true); expect(f.locks.size).toBe(1);
      }
    } finally { scene.resolve(); f.plugin.dispose(); }
  });

  it('never requests the publisher for a refused lock', async () => {
    const gate = deferred(); loading.gate = gate.promise;
    const f = await startup(false);
    try {
      await vi.waitFor(() => expect(f.plugin.snapshot.status).toBe('error'));
      expect(loading.requested).toBe(0); expect(f.open).not.toHaveBeenCalled();
      expect(f.packets).toEqual([]); expect(f.locks.size).toBe(0);
    } finally { gate.resolve(); f.plugin.dispose(); }
  });

  it.each([false, true])('awaits the actual publisher import before the first frame, pagehide=%s', async hidden => {
    const gate = deferred(); loading.gate = gate.promise;
    const f = await startup();
    try {
      await vi.waitFor(() => expect(loading.requested).toBe(1));
      expect(f.locks.size).toBe(1); expect(f.packets).toEqual([]); expect(f.open).not.toHaveBeenCalled();
      f.writer.set('Run', true); f.position.set(1, 2, 3);
      if (hidden) f.page.dispatchEvent(new Event('pagehide'));
      gate.resolve();
      await vi.waitFor(() => expect(loading.ready).toBe(true));
      await vi.dynamicImportSettled();
      if (hidden) {
        expect(f.plugin.snapshot.sessionActive).toBe(false); expect(f.locks.size).toBe(0);
        expect(f.packets).toEqual([]); expect(f.open).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(f.packets.some(p => p.type === 'state_snapshot' && p.target === 'early-follower')).toBe(true));
        expect(f.packets[0].type).toBe('room_join');
        expect(f.packets.find(p => p.type === 'state_snapshot' && !p.target)).toMatchObject({
          signals: expect.arrayContaining([{ name: 'Run', value: true }]), camera: { position: [1, 2, 3] },
        });
        f.writer.set('Run', false); f.position.set(4, 5, 6);
        f.events.get('simulation-pause-changed')?.();
        await vi.waitFor(() => expect(f.packets.some(p => p.type === 'sim_state')).toBe(true));
        await vi.waitFor(() => expect(f.packets.some(p => p.type === 'signal_delta')).toBe(true));
        await vi.waitFor(() => expect(f.packets.some(p => p.type === 'view_sync')).toBe(true));
      }
    } finally { gate.resolve(); f.plugin.dispose(); }
  });

  it.each([false, true])('invalidates a page hidden before scene readiness, pagehide=%s', async hidden => {
    loading.gate = Promise.resolve(); const scene = deferred();
    const f = await startup(true, scene.promise);
    try {
      if (hidden) f.page.dispatchEvent(new Event('pagehide'));
      scene.resolve();
      if (hidden) {
        await Promise.resolve(); await Promise.resolve();
        expect(loading.requested).toBe(0); expect(f.packets).toEqual([]); expect(f.locks.size).toBe(0);
      } else await vi.waitFor(() => expect(f.packets.some(p => p.type === 'state_snapshot')).toBe(true));
    } finally { scene.resolve(); f.plugin.dispose(); }
  });

  it.each([false, true])('checks cancellation after delayed lock acquisition, pagehide=%s', async hidden => {
    loading.gate = Promise.resolve(); const lock = deferred();
    const f = await startup(true, Promise.resolve(), { lockReady: lock.promise });
    try {
      await vi.waitFor(() => expect(f.requestLock).toHaveBeenCalledOnce());
      if (hidden) f.page.dispatchEvent(new Event('pagehide'));
      lock.resolve();
      if (hidden) {
        await f.requestLock.mock.results[0].value;
        await vi.waitFor(() => expect(f.locks.size).toBe(0));
        await Promise.resolve(); await Promise.resolve();
        expect(loading.requested).toBe(0); expect(f.open).not.toHaveBeenCalled(); expect(f.packets).toEqual([]);
      } else await vi.waitFor(() => expect(f.packets.some(p => p.type === 'state_snapshot')).toBe(true));
    } finally { lock.resolve(); f.plugin.dispose(); }
  });

  it.each([false, true])('checks cancellation after crypto setup, pagehide=%s', async hidden => {
    loading.gate = Promise.resolve(); const crypto = deferred(); loading.cryptoGate = crypto.promise;
    const f = await startup(true, Promise.resolve(), { relay: true });
    try {
      await vi.waitFor(() => expect(loading.cryptoRequested).toBe(1));
      expect(f.locks.size).toBe(1); expect(f.packets).toEqual([]);
      if (hidden) f.page.dispatchEvent(new Event('pagehide'));
      crypto.resolve();
      if (hidden) {
        await vi.waitFor(() => expect(loading.cryptoFinished).toBe(1));
        await vi.waitFor(() => expect(f.locks.size).toBe(0));
        expect(f.open).not.toHaveBeenCalled(); expect(f.packets).toEqual([]);
      } else await vi.waitFor(() => expect(f.packets.some(p => p.type === 'state_snapshot')).toBe(true));
    } finally { crypto.resolve(); f.plugin.dispose(); }
  });
});
