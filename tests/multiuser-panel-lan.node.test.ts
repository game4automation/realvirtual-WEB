// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 9.11: the leader of a network session joins over loopback, the invite link names the
// LAN relay and viewer from /health/detail, carries no ApiKey and keeps keys in the fragment;
// without the LAN share the plan-789 link stays as it was. The start form has no address field
// in the normal flow (Thomas 04.12.).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildGuestInviteUrl, fetchMultiuserLan, lanUrlsFor, leaderConnectOrigin, leaderRelayUrl, multiuserInviteUrl, parseMultiuserLan,
} from '../src/core/multiuser/rv-mu-model-share';
import { migrateMultiuserSettings } from '../src/core/hmi/multiuser-settings-store';
import { announcesHeartbeat, createWebSocketTransport, MU_HEARTBEAT_MESSAGE } from '../src/core/multiuser/rv-mu-ws-transport';

const DETAIL = { status: 'ok', multiuserLan: { allowed: true, enabled: true, port: 5101, lanAddress: '192.168.0.112',
  wsUrl: 'ws://192.168.0.112:5101/multiuser', viewerUrl: 'http://192.168.0.112:5101/', shellAvailable: true } };
const INVITE = { joinCode: 'K7QX2M', roomKey: 'rk-secret', sessionSecret: 'k-secret' };

describe('multiuser panel, network mode (plan-2620 9.11)', () => {
  it('reads multiuserLan from the leader CONNECT and keeps it on loopback', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(DETAIL), { status: 200 })) as unknown as typeof fetch;
    expect(leaderConnectOrigin('http://127.0.0.1:5100', true)).toBe('http://127.0.0.1:5100');
    expect(leaderConnectOrigin('http://localhost:5173', false)).toBe('http://127.0.0.1:5100');
    const info = await fetchMultiuserLan('http://127.0.0.1:5100', fetchImpl);
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('http://127.0.0.1:5100/health/detail');
    expect(info).toMatchObject({ enabled: true, wsUrl: DETAIL.multiuserLan.wsUrl, viewerUrl: DETAIL.multiuserLan.viewerUrl, shellAvailable: true });
    expect(leaderRelayUrl('http://127.0.0.1:5100')).toBe('ws://127.0.0.1:5100/multiuser');
    expect(parseMultiuserLan({})).toBeNull();
    expect(parseMultiuserLan({ multiuserLan: { enabled: false } })).toMatchObject({ enabled: false, wsUrl: '', shellAvailable: false });
    expect(await fetchMultiuserLan('http://127.0.0.1:5100', vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBeNull();
  });

  it('a LAN invite points at the LAN host, joins as follower, has no apikey and keys only in the fragment', () => {
    const href = multiuserInviteUrl('http://127.0.0.1:5100/?project=prj_x&doc=d&apikey=SECRET', 'ws://127.0.0.1:5100/multiuser', {
      ...INVITE, lan: { wsUrl: DETAIL.multiuserLan.wsUrl, viewerUrl: DETAIL.multiuserLan.viewerUrl, shareKeyId: 'sk1', revision: 'a'.repeat(64) },
    });
    const url = new URL(href);
    expect(url.origin).toBe('http://192.168.0.112:5101');
    expect(url.searchParams.get('server')).toBe('ws://192.168.0.112:5101/multiuser');
    expect(url.searchParams.get('muRole')).toBe('follower');
    expect(url.searchParams.get('role')).toBe('follower');
    expect(url.searchParams.get('joinCode')).toBe('K7QX2M');
    expect(url.searchParams.has('project')).toBe(false); expect(url.searchParams.has('doc')).toBe(false);
    expect(href.split('#')[0]).not.toMatch(/apikey|rk-secret|k-secret|SECRET/i);
    const hash = new URLSearchParams(url.hash.slice(1));
    expect(hash.get('rk')).toBe('rk-secret'); expect(hash.get('k')).toBe('k-secret');
  });

  it('without the LAN share the plan-789 link is unchanged', () => {
    const href = multiuserInviteUrl('http://127.0.0.1:5100/?doc=d', 'ws://127.0.0.1:5100/multiuser', INVITE);
    const url = new URL(href);
    expect(url.origin).toBe('http://127.0.0.1:5100');
    expect(url.searchParams.get('doc')).toBe('d');
    expect(url.searchParams.get('server')).toBe('ws://127.0.0.1:5100/multiuser');
    expect(url.searchParams.has('glb')).toBe(false);
  });

  it('the start form offers transport choices without an address field; the override sits under Advanced', () => {
    const src = readFileSync(resolve(__dirname, '../src/core/hmi/MultiuserPanel.tsx'), 'utf8');
    expect(src).toContain("label: 'Same machine (browser tabs)'");
    expect(src).toContain("label: 'In network (CONNECT)'");
    expect(src).not.toContain('CONNECT relay</MenuItem>');
    expect(src).toMatch(/\{advanced && \(\s*<TextField/);
    expect(src.match(/<TextField/g)).toHaveLength(2); // name + the Advanced override
    expect(src).toContain("isReleased(MULTIUSER_LAN_GATE)");
    expect(src).toContain('No built viewer on the network port');
  });
});

describe('relay heartbeat (plan-2620 F4)', () => {
  class FakeSocket {
    static last: FakeSocket;
    sent: string[] = [];
    onopen: (() => void) | null = null; onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null; onclose: (() => void) | null = null;
    constructor(public url: string) { FakeSocket.last = this; queueMicrotask(() => this.onopen?.()); }
    send(data: string) { this.sent.push(data); }
    close() { this.onclose?.(); }
  }

  it('sends {type:"heartbeat"} only after the relay announces it and stops on close', async () => {
    const timers = new Map<number, () => void>(); let next = 1;
    const cleared: number[] = [];
    const transport = createWebSocketTransport('ws://192.168.0.112:5101/multiuser', {
      WebSocketImpl: FakeSocket as unknown as new (url: string) => WebSocket,
      setInterval: fn => { timers.set(next, fn); return next++; }, clearInterval: h => { cleared.push(h as number); timers.delete(h as number); },
    });
    await transport.open();
    const socket = FakeSocket.last;
    socket.onmessage!({ data: JSON.stringify({ type: 'room_state', players: [] }) });
    expect(timers.size).toBe(0);
    socket.onmessage!({ data: JSON.stringify({ type: 'room_state', players: [], features: ['heartbeat', 'later'] }) });
    socket.onmessage!({ data: JSON.stringify({ type: 'room_state', players: [], features: ['heartbeat'] }) });
    expect(timers.size).toBe(1);
    for (const fn of timers.values()) fn();
    expect(socket.sent).toEqual([MU_HEARTBEAT_MESSAGE]);
    transport.close();
    expect(cleared).toEqual([1]); expect(timers.size).toBe(0);
  });

  it('ignores features on other messages and unknown feature names', () => {
    expect(announcesHeartbeat('{"type":"state_snapshot","features":["heartbeat"]}')).toBe(false);
    expect(announcesHeartbeat('{"type":"room_created","features":["other"]}')).toBe(false);
    expect(announcesHeartbeat('{"type":"room_created","features":["heartbeat"]}')).toBe(true);
  });
});

describe('P4 invite base follows the guest relay scheme', () => {
  it.each([
    ['wss://relay.example/multiuser', 'https://web.realvirtual.io/demo/'],
    ['ws://192.168.0.112:5101/multiuser', DETAIL.multiuserLan.viewerUrl],
  ])('%s selects %s and includes a stream marker without a blob URL', (wsUrl, expected) => {
    const revision = 'a'.repeat(64);
    const url = new URL(buildGuestInviteUrl({ viewerUrl: DETAIL.multiuserLan.viewerUrl, wsUrl,
      joinCode: 'K7QX2M', roomKey: 'r', sessionSecret: 'k', name: 'Guest A', revision }));
    expect(url.origin + url.pathname).toBe(expected);
    expect(url.searchParams.get('glb')).toBe(`rvmu-stream:${revision}`);
    expect(url.searchParams.get('glbKind')).toBe('rvmu-stream');
    expect(url.searchParams.get('rev')).toBe(revision);
    expect(url.searchParams.get('server')).toBe(wsUrl);
    expect(url.searchParams.get('name')).toBe('Guest A');
    expect(url.searchParams.has('sk')).toBe(false); expect(url.href).not.toContain('/multiuser/blob');
  });
});

describe('guest address choice (plan-2620, several CONNECT addresses)', () => {
  it('without addresses[] the reported URLs stay; with several the chosen host replaces the host part', () => {
    const plain = parseMultiuserLan(DETAIL)!;
    expect(plain.addresses).toBeUndefined();
    expect(lanUrlsFor(plain, '100.101.1.2')).toEqual({ wsUrl: DETAIL.multiuserLan.wsUrl, viewerUrl: DETAIL.multiuserLan.viewerUrl });
    const info = parseMultiuserLan({ multiuserLan: { ...DETAIL.multiuserLan, addresses: [
      { address: '100.101.1.2', kind: 'vpn', rank: 2 }, { address: '192.168.0.112', kind: 'lan', rank: 1 }, { bogus: true },
    ] } })!;
    expect(info.addresses!.map(a => a.address)).toEqual(['192.168.0.112', '100.101.1.2']);
    expect(lanUrlsFor(info, '100.101.1.2')).toEqual({ wsUrl: 'ws://100.101.1.2:5101/multiuser', viewerUrl: 'http://100.101.1.2:5101/' });
    expect(lanUrlsFor(info, 'unknown')).toEqual({ wsUrl: DETAIL.multiuserLan.wsUrl, viewerUrl: DETAIL.multiuserLan.viewerUrl });
  });

  it('the last choice is a leader setting, empty by default', () => {
    expect(migrateMultiuserSettings(undefined).lanAddress).toBe('');
    expect(migrateMultiuserSettings({ v: 2, lanAddress: '100.101.1.2' }).lanAddress).toBe('100.101.1.2');
  });

  it('the panel asks only when there is more than one address', () => {
    const src = readFileSync(resolve(__dirname, '../src/core/hmi/MultiuserPanel.tsx'), 'utf8');
    expect(src).toContain('Guests reach me via');
    expect(src).toMatch(/addresses\?\.length \?\? 0\) > 1/);
  });
});
