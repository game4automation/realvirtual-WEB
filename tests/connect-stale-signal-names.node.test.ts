// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Field report 2026-11-20 (Codex cross-review): CONNECT keeps the last values of a stopped source
// in its store while another source keeps the gateway live. The viewer must know which names
// those are, so SIM -> PLC never replays a stopped source's stale level.
import { describe, expect, it } from 'vitest';
import { connectStaleSignalNames } from '../src/plugins/connect-plugin';
import type { ConnectSnapshot } from '../src/core/hmi/connect-types';

type Iface = ConnectSnapshot['interfaces'][number];

function snapshot(status: Record<string, string>): ConnectSnapshot {
  const interfaceStatus = Object.fromEntries(Object.entries(status).map(([id, s]) => [id, { status: s }]));
  return { state: 'connected', gatewayUnreachable: false, interfaceStatus } as unknown as ConnectSnapshot;
}

const udp = { id: 'udp', type: 'UDP', enabled: true, signals: [{ name: 'xLamp' }, { name: 'xHorn' }] } as unknown as Iface;
const mqtt = { id: 'mqtt', type: 'MQTT', enabled: true, topics: [{ topic: 't', signals: [{ name: 'Speed' }] }] } as unknown as Iface;

describe('connectStaleSignalNames', () => {
  it('all sources live → no stale name', () => {
    expect(connectStaleSignalNames(snapshot({ udp: 'Connected', mqtt: 'Connected' }), [udp, mqtt]).size).toBe(0);
  });

  it('a stopped source contributes its signals, top-level and per topic; the live one does not', () => {
    expect([...connectStaleSignalNames(snapshot({ udp: 'Stopped', mqtt: 'Connected' }), [udp, mqtt])].sort())
      .toEqual(['xHorn', 'xLamp']);
    expect([...connectStaleSignalNames(snapshot({ udp: 'Connected', mqtt: 'Disconnected' }), [udp, mqtt])])
      .toEqual(['Speed']);
  });

  it('a switched-off source is stale too', () => {
    const off = { ...udp, enabled: false } as Iface;
    expect([...connectStaleSignalNames(snapshot({ udp: 'Connected' }), [off])].sort()).toEqual(['xHorn', 'xLamp']);
  });
});
