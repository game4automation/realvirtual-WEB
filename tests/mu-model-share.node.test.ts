// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 P4: local saved-byte provision for every relay, no blob HTTP requests.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MultiuserPlugin } from '../src/plugins/multiuser-plugin';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import type { MuTransport } from '../src/core/multiuser/rv-mu-transport';
import { b64uDecode, deriveSessionKey, deriveModelKey, sealMessage, openMessage, sha256 } from '../src/core/multiuser/rv-mu-crypto';
import { toHex } from '../src/core/multiuser/rv-mu-blob';
import { provideLeaderModel } from '../src/core/multiuser/rv-mu-model-share';
import { prepareShareBytes, SHARE_PLACEMENTS_BLOCKED } from '../src/core/share/rv-share-bytes';
import type { MuEnvelope } from '../src/core/multiuser/rv-mu-protocol';
import { LEADER_DOC, muLeaderFixture } from './helpers/mu-leader-fixture';
import { shareGlbBytes } from './helpers/share-glb-fixture';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function fakeLocks() {
  return { request: async (_name: string, _o: LockOptions, cb: (lock: Lock | null) => Promise<void>) => { await cb({ name: _name, mode: 'exclusive' } as Lock); } };
}

function relaySession() {
  const f = muLeaderFixture(), plugin = new MultiuserPlugin();
  const callbacks = new Set<(raw: string) => void>(), packets: Record<string, unknown>[] = [];
  let open = false;
  const transport: MuTransport = {
    get state() { return open ? 'open' : 'closed'; },
    open: vi.fn(async () => { open = true; }), close: vi.fn(() => { open = false; }),
    send: raw => {
      const message = JSON.parse(raw); packets.push(message);
      if (message.type === 'room_join') queueMicrotask(() => {
        for (const cb of callbacks) cb(JSON.stringify({ type: 'room_created', joinCode: 'K7QX2M', roomKey: 'rk-1', hostSecret: 'hs-1', features: ['heartbeat'] }));
        for (const cb of callbacks) cb(JSON.stringify({ type: 'state_snapshot_request', target: 'guest-1' }));
      });
    },
    onMessage: cb => { callbacks.add(cb); return () => { callbacks.delete(cb); }; }, onStateChange: () => () => {},
  };
  const context = {
    followerMode: { active: false }, whenSceneReady: () => Promise.resolve(),
    documentIdentity: () => ({ projectId: 'p', documentId: 'd' }),
    camera: { getCameraState: () => ({ position: { toArray: () => [0, 0, 1] }, target: { toArray: () => [0, 0, 0] } }) },
    overlay: { markDirty: vi.fn(), release: vi.fn(), selectedNodes: [] },
    multiuserLeaderHost: f.host, emit: vi.fn(), simLoop: { onTick: () => vi.fn() },
  } as unknown as PluginContext;
  plugin.init({} as RVViewer, context); plugin.transportFactory = () => transport;
  return { f, plugin, packets, relay: (message: unknown) => { for (const cb of callbacks) cb(JSON.stringify(message)); } };
}

async function openSnapshotDoc(packets: Record<string, unknown>[], sessionSecret: string, joinCode: string) {
  const sealed = packets.find(p => p.type === 'state_snapshot' && 'ct' in p) as unknown as MuEnvelope;
  const key = await deriveSessionKey(b64uDecode(sessionSecret), joinCode);
  const inner = await openMessage(key, sealed);
  return (inner as { doc: unknown }).doc;
}

describe('leader model share (plan-2620 9.10)', () => {
  it('hashes an owned saved-byte copy locally and performs no upload, even with no reachable CONNECT', async () => {
    const glb = shareGlbBytes(), fetchImpl = vi.fn(async () => { throw new Error('CONNECT offline'); });
    const provided = await provideLeaderModel(glb, { joinCode: 'K7QX2M' }, { fetchImpl: fetchImpl as unknown as typeof fetch });
    const digest = toHex(await sha256(new Uint8Array(glb)));
    expect(provided.doc).toEqual({ kind: 'connect-blob', revision: `sha256:${digest}`, shareId: 'K7QX2M', shareKeyId: digest });
    expect(provided.bytes).toEqual(new Uint8Array(glb)); expect(provided.bytes.buffer).not.toBe(glb);
    expect(provided.byteLength).toBe(glb.byteLength); expect(fetchImpl).not.toHaveBeenCalled();
    await expect(provideLeaderModel(new ArrayBuffer(0), { joinCode: 'K7QX2M' })).rejects.toThrow(/size limit/);
    provided.bytes.fill(0); expect(new Uint8Array(glb).some(b => b !== 0)).toBe(true);
  });

  it.each(['ws://127.0.0.1:5100/multiuser', 'wss://brain.example/multiuser'])(
    '%s prepares, streams and re-provides without a CONNECT request or LAN options', async relayUrl => {
      vi.stubGlobal('__RV_RELEASED_GATES__', ['multiuser.lan']);
      vi.stubGlobal('navigator', { locks: fakeLocks() });
      vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://127.0.0.1:5100/?doc=d') }));
      vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
      const fetchImpl = vi.fn(async () => { throw new Error('CONNECT offline'); }); vi.stubGlobal('fetch', fetchImpl);
      const s = relaySession();
      try {
        const glb = shareGlbBytes();
        s.plugin.startSession(relayUrl, 'Leader', '', { transport: 'connect', leaderDoc: LEADER_DOC, modelBytes: glb });
        if (s.plugin.snapshot.pendingConfirmation) s.plugin.confirmPendingJoin();
        await vi.waitFor(() => expect(s.plugin.snapshot.invite?.lan).toBeDefined());
        await vi.waitFor(() => expect(s.packets.some(p => p.type === 'state_snapshot')).toBe(true));
        const invite = s.plugin.snapshot.invite!;
        expect(fetchImpl).not.toHaveBeenCalled(); expect(invite.lan!.wsUrl).toBe(relayUrl);
        expect(JSON.stringify(s.plugin.snapshot)).not.toContain('hs-1');
        expect(await openSnapshotDoc(s.packets, invite.sessionSecret!, 'K7QX2M')).toEqual({ kind: 'connect-blob',
          revision: `sha256:${invite.lan!.revision}`, shareId: 'K7QX2M', shareKeyId: invite.lan!.revision });
        const before = invite.lan!.revision, snapshotCount = s.packets.filter(p => p.type === 'state_snapshot').length;
        await s.plugin.reshareModel(shareGlbBytes({ asset: { version: '2.0', generator: 'v2' } }));
        expect(s.plugin.snapshot.invite!.lan!.revision).not.toBe(before);
        await vi.waitFor(() => expect(s.packets.filter(p => p.type === 'state_snapshot').length).toBeGreaterThan(snapshotCount));
        const snapshots = s.packets.filter(p => p.type === 'state_snapshot');
        const key = await deriveSessionKey(b64uDecode(invite.sessionSecret!), invite.joinCode);
        expect(await openMessage(key, snapshots.at(-1) as unknown as MuEnvelope)).toMatchObject({
          doc: { revision: `sha256:${s.plugin.snapshot.invite!.lan!.revision}` },
        });
        // Transfer observers remain relay members but are never shown as connected users.
        s.relay({ type: 'room_state', selfId: 'host', players: [
          { id: 'host', role: 'host', name: 'Leader', color: '#123456', xrMode: 'none' },
          { id: 'loader', role: 'observer', name: 'Loading', color: '#123456', xrMode: 'none' },
        ] });
        expect(s.plugin.snapshot.players).toEqual([]); expect(s.plugin.snapshot.playerCount).toBe(0);
        const revision = s.plugin.snapshot.invite!.lan!.revision;
        const modelKey = await deriveModelKey(b64uDecode(invite.sessionSecret!), revision);
        s.relay({ ...await sealMessage(modelKey, { type: 'peer_state', cls: 'latest', stream: 'peer',
          epoch: 'AAAAAAAAAAAAAAAAAAAAAA', epochNo: 0, seq: 1 },
          { v: 2, type: 'peer_state', simTime: 0, selfId: 'loader', model: { rev: revision, have: -1 } }), from: 'loader', fromRole: 'observer' });
        await vi.waitFor(() => expect(s.packets.some(p => p.type === 'model_chunk' && p.target === 'loader')).toBe(true));
        expect(s.plugin.snapshot.modelTransfers?.[0]).toMatchObject({ id: 'loader', state: 'sending' });
        s.relay({ type: 'room_leave', id: 'loader' }); expect(s.plugin.snapshot.modelTransfers).toEqual([]);
        expect(fetchImpl).not.toHaveBeenCalled();
        s.plugin.leaveSession(); expect(s.plugin.snapshot.invite).toBeUndefined();
        await expect(s.plugin.reshareModel(glb)).rejects.toThrow(/No network session/);
      } finally { s.plugin.dispose(); s.f.dispose(); }
    });

  it('a document with external placements is refused before anything is uploaded', async () => {
    const withPlacement = shareGlbBytes({ nodes: [{ name: 'A', extras: { realvirtual: { AssetReference: { assetId: 'x' } } } }] });
    const prepared = await prepareShareBytes({ document: () => null, loadedFile: () => ({ name: 'm', bytes: withPlacement }) }, 1e9);
    expect(prepared).toEqual({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
  });
});
