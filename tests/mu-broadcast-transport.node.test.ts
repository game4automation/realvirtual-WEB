// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { createBroadcastTransport } from '../src/core/multiuser/rv-mu-broadcast-transport';

describe('minimal BroadcastChannel relay routing', () => {
  it('assigns recipient ids, routes requests to the host and delivers snapshots only to their recipient', async () => {
    const url = crypto.randomUUID();
    const clients = [createBroadcastTransport(url), createBroadcastTransport(url), createBroadcastTransport(url),
      createBroadcastTransport(url), createBroadcastTransport(crypto.randomUUID())];
    const received = clients.map(() => [] as Array<Record<string, unknown>>);
    const off = clients.map((client, i) => client.onMessage(raw => received[i].push(JSON.parse(raw))));
    const [host, a, , otherRoom] = clients;
    const requests = () => received[0].filter(m => m.type === 'state_snapshot_request');
    const snapshots = (i: number) => received[i].filter(m => m.type === 'state_snapshot');
    try {
      await Promise.all(clients.map(client => client.open()));
      for (const [i, client] of clients.entries()) client.send(JSON.stringify({ type: 'room_join',
        joinCode: client === otherRoom ? 'other-room' : 'room', name: `Client ${i}`, role: client === host ? 'host' : 'follower' }));
      await vi.waitFor(() => expect(requests()).toHaveLength(2));
      await vi.waitFor(() => expect(received[1].filter(m => m.type === 'room_state').at(-1)?.players).toHaveLength(3));
      const idA = received[1].find(m => m.type === 'room_state')!.selfId;
      const idB = received[2].find(m => m.type === 'room_state')!.selfId;
      expect(idA).toEqual(expect.any(String)); expect(idA).not.toBe(idB);
      expect(requests().map(m => m.target).sort()).toEqual([idA, idB].sort());
      host.send(JSON.stringify({ type: 'state_snapshot', target: idA, marker: 'join' }));
      host.send(JSON.stringify({ type: 'host_state', state: 'present', marker: 'barrier' }));
      await vi.waitFor(() => expect(received[2].some(m => m.marker === 'barrier')).toBe(true));
      expect(snapshots(1)).toEqual([{ type: 'state_snapshot', target: idA, marker: 'join' }]);
      expect(snapshots(2)).toEqual([]);
      // A follower cannot request another participant's private snapshot.
      a.send(JSON.stringify({ type: 'state_snapshot_request', target: idB }));
      await vi.waitFor(() => expect(requests()).toHaveLength(3));
      expect(requests()[2].target).toBe(idA);
      expect(received[1].some(m => m.type === 'state_snapshot_request')).toBe(false);
      expect(received[2].some(m => m.type === 'state_snapshot_request')).toBe(false);
      // Neither a different room code nor a different factory URL shares state.
      expect(received[3].every(m => m.type === 'room_state')).toBe(true);
      expect(received[4].every(m => m.type === 'room_state')).toBe(true);
    } finally { off.forEach(fn => fn()); clients.forEach(client => client.close()); }
  });
});
