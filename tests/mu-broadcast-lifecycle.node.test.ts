// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBroadcastTransport } from '../src/core/multiuser/rv-mu-broadcast-transport';

class Channel {
  static readonly peers = new Set<Channel>();
  onmessage: ((event: { data: unknown }) => void) | undefined;
  constructor(readonly name: string) { Channel.peers.add(this); }
  postMessage(data: unknown) {
    for (const peer of Channel.peers) if (peer !== this && peer.name === this.name) {
      const captured = structuredClone(data);
      queueMicrotask(() => { if (Channel.peers.has(peer)) peer.onmessage?.({ data: captured }); });
    }
  }
  close() { Channel.peers.delete(this); }
}
const drain = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); Channel.peers.clear(); });

describe('local leader presence lifecycle', () => {
  it('keeps targeted recovery and its grace separate from automatic room heartbeats', async () => {
    vi.useFakeTimers(); vi.stubGlobal('BroadcastChannel', Channel);
    const a = createBroadcastTransport(''), b = createBroadcastTransport(''), c = createBroadcastTransport('');
    const received: Array<Record<string, unknown>> = [], healthy: Array<Record<string, unknown>> = [];
    const offB = b.onMessage(raw => received.push(JSON.parse(raw)));
    const offC = c.onMessage(raw => healthy.push(JSON.parse(raw)));
    const states = () => received.filter(m => m.type === 'host_state').map(m => m.state);
    let resumed: ReturnType<typeof createBroadcastTransport> | undefined;
    try {
      await a.open(); await b.open(); await c.open();
      a.send(JSON.stringify({ type: 'room_join', role: 'host', joinCode: 'session' }));
      b.send(JSON.stringify({ type: 'room_join', role: 'follower', joinCode: 'session' }));
      c.send(JSON.stringify({ type: 'room_join', role: 'follower', joinCode: 'session' }));
      await drain();
      const target = received.find(m => m.type === 'room_state')!.selfId;
      a.send(JSON.stringify({ type: 'host_state', state: 'reconnecting', target })); await drain();
      a.send(JSON.stringify({ type: 'host_state', state: 'reconnecting' })); await drain();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(states()).toEqual(['present', 'reconnecting', 'reconnecting']);
      const healthyStates = healthy.filter(m => m.type === 'host_state').map(m => m.state);
      expect(healthyStates.filter(s => s === 'reconnecting')).toHaveLength(1);
      expect(healthyStates.at(-1)).toBe('present'); expect(healthyStates).not.toContain('gone');
      await vi.advanceTimersByTimeAsync(1);
      expect(states()).toEqual(['present', 'reconnecting', 'reconnecting', 'gone']);
      // plan-2383 Phase 4B: `gone` is final. Neither the original host nor a resumed one re-attaches.
      a.send(JSON.stringify({ type: 'host_state', state: 'present', target })); await drain();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(states().at(-1)).toBe('gone'); expect(states().filter(s => s === 'gone')).toHaveLength(1);
      a.send(JSON.stringify({ type: 'host_state', state: 'reconnecting', target })); await drain();
      a.close('pagehide'); await drain();
      resumed = createBroadcastTransport(''); await resumed.open();
      resumed.send(JSON.stringify({ type: 'room_join', role: 'host', joinCode: 'session' })); await drain();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(states().at(-1)).toBe('gone'); expect(states().filter(s => s === 'gone')).toHaveLength(1);
      // The healthy follower c was never affected and attaches to the resumed host.
      expect(healthy.filter(m => m.type === 'host_state').map(m => m.state).at(-1)).toBe('present');
    } finally { offB(); offC(); a.close(); b.close(); c.close(); resumed?.close(); }
  });

  it('uses rv-follow/session, reconnects through pagehide/reload, and announces gone only after the grace period or leave', async () => {
    vi.useFakeTimers(); vi.stubGlobal('BroadcastChannel', Channel);
    const leaderPage = new EventTarget(), followerPage = new EventTarget();
    vi.stubGlobal('window', leaderPage); const a = createBroadcastTransport('');
    vi.stubGlobal('window', followerPage); const b = createBroadcastTransport('');
    const received: Array<Record<string, unknown>> = [];
    const off = b.onMessage(raw => received.push(JSON.parse(raw)));
    const hostReceived: Array<Record<string, unknown>> = [];
    const offHost = a.onMessage(raw => hostReceived.push(JSON.parse(raw)));
    let reloaded: ReturnType<typeof createBroadcastTransport> | undefined;
    const hosts = () => received.filter(m => m.type === 'host_state');
    try {
      await a.open(); await b.open();
      a.send(JSON.stringify({ type: 'room_join', role: 'host', joinCode: 'session' }));
      b.send(JSON.stringify({ type: 'room_join', role: 'follower', joinCode: 'session' }));
      await drain();
      expect([...Channel.peers].map(p => p.name)).toEqual(['rv-follow/session', 'rv-follow/session']);
      expect(hosts().at(-1)?.state).toBe('present');
      // Healthy host traffic proves that the follower's rejected publication
      // is an authority decision, rather than a dead channel.
      b.send(JSON.stringify({ type: 'sim_state', marker: 'forbidden' }));
      b.send(JSON.stringify({ type: 'resync' }));
      a.send(JSON.stringify({ type: 'sim_state', marker: 'healthy' })); await drain();
      expect(received.some(m => m.marker === 'healthy')).toBe(true);
      expect(received.some(m => m.marker === 'forbidden')).toBe(false);
      expect(hostReceived.some(m => m.marker === 'forbidden')).toBe(false);
      expect(hostReceived.some(m => m.type === 'state_snapshot_request')).toBe(true);
      leaderPage.dispatchEvent(new Event('pagehide')); await drain();
      expect(a.state).toBe('closed'); expect(hosts().at(-1)?.state).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(29_999); expect(hosts().at(-1)?.state).toBe('reconnecting');
      vi.stubGlobal('window', new EventTarget()); reloaded = createBroadcastTransport(''); await reloaded.open();
      reloaded.send(JSON.stringify({ type: 'room_join', role: 'host', joinCode: 'session' })); await drain();
      expect(hosts().at(-1)?.state).toBe('present');
      expect(received.filter(m => m.type === 'room_state').at(-1)?.players).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(hosts().some(m => m.state === 'gone')).toBe(false);
      reloaded.close(); await drain(); expect(hosts().at(-1)?.state).toBe('gone');
      await vi.advanceTimersByTimeAsync(60_000); expect(hosts().at(-1)?.state).toBe('gone');
    } finally { off(); offHost(); a.close(); b.close(); reloaded?.close(); }
  });

  it('expires a missing host after the reconnect grace period', async () => {
    vi.useFakeTimers(); vi.stubGlobal('BroadcastChannel', Channel);
    const page = new EventTarget(); vi.stubGlobal('window', page); const a = createBroadcastTransport('');
    vi.stubGlobal('window', new EventTarget()); const b = createBroadcastTransport('');
    const states: unknown[] = []; const off = b.onMessage(raw => { const m = JSON.parse(raw); if (m.type === 'host_state') states.push(m.state); });
    try {
      await a.open(); await b.open(); a.send(JSON.stringify({ type: 'room_join', role: 'host', joinCode: 'session' }));
      b.send(JSON.stringify({ type: 'room_join', role: 'follower', joinCode: 'session' })); await drain();
      page.dispatchEvent(new Event('pagehide')); await drain();
      await vi.advanceTimersByTimeAsync(30_000); expect(states).toEqual(['present', 'reconnecting', 'gone']);
    } finally { off(); a.close(); b.close(); }
  });
});
