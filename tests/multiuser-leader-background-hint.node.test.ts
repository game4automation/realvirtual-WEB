// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import type { MuTransport } from '../src/core/multiuser/rv-mu-transport';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { muBroadcastLeader } from './helpers/mu-broadcast-leader';
import { muSessionHost } from './helpers/mu-session-host';

const HINT = 'This tab is in the background - followers may receive fewer updates.';

beforeEach(() => { vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); _resetFollowerBootForTests(null); setFollowerNavigator(); resetSlotAuthority(); });

/** A document that records every visibilitychange registration, so removal of the exact callback is observable. */
function trackedDocument(state: 'visible' | 'hidden') {
  const listeners = new Set<unknown>(), removed: unknown[] = [];
  const doc = Object.assign(new EventTarget(), { cookie: '', visibilityState: state });
  const add = doc.addEventListener.bind(doc), remove = doc.removeEventListener.bind(doc);
  doc.addEventListener = (type: string, cb: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
    if (type === 'visibilitychange' && cb) listeners.add(cb);
    add(type, cb, options);
  };
  doc.removeEventListener = (type: string, cb: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
    if (type === 'visibilitychange' && cb) { listeners.delete(cb); removed.push(cb); }
    remove(type, cb, options);
  };
  return Object.assign(doc, {
    listeners, removed,
    set(next: 'visible' | 'hidden') { doc.visibilityState = next; doc.dispatchEvent(new Event('visibilitychange')); },
  });
}

async function leader() {
  const values = new Map<string, string>();
  vi.stubGlobal('navigator', { locks: { request: async (_n: string, _o: LockOptions, cb: (lock: Lock | null) => Promise<void>) => { await cb({ name: _n } as Lock); } } });
  const page = Object.assign(new EventTarget(), { location: new URL('http://localhost/?documentId=d') });
  vi.stubGlobal('window', page);
  const doc = trackedDocument('visible');
  vi.stubGlobal('document', doc);
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
  const { MultiuserPlugin } = await import('../src/plugins/multiuser-plugin');
  const plugin = new MultiuserPlugin(), callbacks = new Set<(raw: string) => void>();
  const transport: MuTransport = { state: 'open', open: async () => {}, close: () => {}, send: () => {},
    onMessage: cb => { callbacks.add(cb); return () => { callbacks.delete(cb); }; }, onStateChange: () => () => {} };
  const store = new SignalStore(), position = new Vector3();
  const context = { whenSceneReady: () => Promise.resolve(), followerMode: { active: false },
    documentIdentity: () => ({ projectId: 'p', documentId: 'd' }), emit() {},
    camera: { getCameraState: () => ({ position, target: new Vector3() }) },
    overlay: { camera: () => new PerspectiveCamera(), selectedNodes: [] },
    multiuserLeaderHost: { signalStore: store, registry: null, drives: [], simTime: 0, isSimulationPaused: false,
      runtime: { isAttached: true }, on: () => () => {} },
    simLoop: { onTick: () => () => {} },
  } as unknown as PluginContext;
  plugin.init({} as RVViewer, context); plugin.transportFactory = () => transport;
  plugin.startSession('', 'Host', 'room', { transport: 'same-machine', sessionSecret: 'A'.repeat(43),
    leaderDoc: { kind: 'url', projectId: 'p', documentId: 'd', revision: 'r', url: 'model.glb' } });
  await vi.waitFor(() => expect(plugin.snapshot.status).toBe('connected'));
  return { plugin, doc, page };
}

describe('Phase 4B: background-tab hint is leader-only status text', () => {
  it('shows the hint when the leader tab is hidden and clears it when visible again', async () => {
    const l = await leader();
    try {
      expect(l.plugin.snapshot.statusMessage).toBe('');
      expect(l.doc.listeners.size).toBe(1);
      l.doc.set('hidden');
      expect(l.plugin.snapshot.statusMessage).toBe(HINT);
      expect(l.plugin.snapshot.status).toBe('connected');
      l.doc.set('visible');
      expect(l.plugin.snapshot.statusMessage).toBe('');
    } finally { l.plugin.dispose(); }
  });

  const teardowns: Array<[string, (l: Awaited<ReturnType<typeof leader>>) => void]> = [
    ['leave', l => l.plugin.leaveSession()],
    ['model clear', l => l.plugin.onModelCleared()],
    ['deactivation', l => l.plugin.onDeactivate()],
    ['disposal', l => l.plugin.dispose()],
    ['pagehide', l => l.page.dispatchEvent(new Event('pagehide'))],
  ];
  it.each(teardowns)('removes the exact visibilitychange callback and drops the hint on %s', async (_name, teardown) => {
    const l = await leader();
    const installed = [...l.doc.listeners];
    expect(installed).toHaveLength(1);
    l.doc.set('hidden');
    expect(l.plugin.snapshot.statusMessage).toBe(HINT);
    teardown(l);
    expect(l.doc.listeners.size).toBe(0);
    expect(l.doc.removed).toContain(installed[0]);
    // A hidden leader that is torn down must not publish an idle snapshot carrying the hint.
    expect(l.plugin.snapshot.statusMessage).not.toBe(HINT);
    l.doc.set('visible'); l.doc.set('hidden');
    expect(l.plugin.snapshot.statusMessage).not.toBe(HINT);
    l.plugin.dispose();
  });

  it('never installs a visibility listener or shows the hint on a follower that is connected and synchronised', async () => {
    vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://localhost/?muRole=follower') }));
    _resetFollowerBootForTests(true); setFollowerNavigator(() => {});
    const doc = trackedDocument('hidden');
    vi.stubGlobal('document', doc);
    const f = muSessionHost(), room = crypto.randomUUID();
    const l = await muBroadcastLeader(room, { drives: [{ a: '#drive', p: 12, s: 0 }] });
    try {
      f.plugin.joinSession('', 'Follower', '#123456', 'follower', room, { transport: 'same-machine' });
      await vi.waitFor(() => { f.frame(); expect(f.plugin.snapshot.connected).toBe(true); expect(f.drive.currentPosition).toBe(12); });
      for (const state of ['visible', 'hidden', 'visible', 'hidden'] as const) {
        doc.set(state);
        expect(f.plugin.snapshot.statusMessage).not.toBe(HINT);
      }
      expect(doc.listeners.size).toBe(0);
    } finally { f.dispose(); l.dispose(); }
  });
});
