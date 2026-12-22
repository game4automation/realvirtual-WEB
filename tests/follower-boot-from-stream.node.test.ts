// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { bootSharedGlb, RVMU_NOT_AVAILABLE, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { resolveShareBootTarget } from '../src/core/share/rv-share-target';
import { buildGuestInviteUrl, buildGuestReloadUrl, clearGuestBlobState, getGuestBlobState } from '../src/core/multiuser/rv-mu-model-share';
import { buildLeaveUrl } from '../src/core/multiuser/rv-follower-navigation';
import { b64uEncode } from '../src/core/multiuser/rv-mu-crypto';
import { initFragmentSecret, resetFragmentSecretForTests } from '../src/core/hmi/password-gate-state';
import { clearSharedGlb, getSharedGlbSnapshot } from '../src/core/share/rv-share-store';
import { getModelLoadProgressSnapshot, reportModelLoadEnd } from '../src/core/hmi/model-load-progress-store';
import { _resetFollowerBootForTests, isFollowerBoot } from '../src/core/engine/rv-follower-flag';
import { MuTestSender } from './helpers/mu-test-sender';
import { muSessionHost } from './helpers/mu-session-host';
import { assembleGlb } from './helpers/glb-fixture';
import { modelStreamRelay, streamIdle, STREAM_ROOM_KEY, STREAM_SECRET, STREAM_SERVER } from './helpers/mu-model-stream-relay';
import { createWebSocketTransport } from '../src/core/multiuser/rv-mu-ws-transport';

const glb = (extra: Record<string, unknown> = {}) => new Uint8Array(assembleGlb({ asset: { version: '2.0' },
  scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Shared cell' }], ...extra }, null));

function page(rev: string) {
  const href = buildGuestInviteUrl({ viewerUrl: 'https://web.realvirtual.io/demo/', wsUrl: STREAM_SERVER,
    joinCode: 'ROOM01', roomKey: STREAM_ROOM_KEY, sessionSecret: b64uEncode(STREAM_SECRET), revision: rev });
  const location = new URL(href), writes: string[] = [];
  const storage = () => ({ getItem: () => null, setItem: (key: string) => writes.push(key), removeItem: (key: string) => writes.push(key),
    key: () => null, length: 0 });
  vi.stubGlobal('window', { location, addEventListener() {}, removeEventListener() {} }); vi.stubGlobal('location', location);
  vi.stubGlobal('history', { replaceState: (_state: unknown, _title: string, value: string) => {
    location.href = new URL(value, location.origin).href;
  } });
  vi.stubGlobal('localStorage', storage()); vi.stubGlobal('sessionStorage', storage());
  vi.stubGlobal('__RV_RELEASED_GATES__', ['multiuser.lan']);
  _resetFollowerBootForTests(null); resetFragmentSecretForTests(); initFragmentSecret();
  return { href, location, writes, raw: `rvmu-stream:${rev}` };
}
function viewer(): ShareBootViewer & { loadModel: ReturnType<typeof vi.fn<ShareBootViewer['loadModel']>> } {
  return { loadModel: vi.fn(async () => ({ root: new Object3D() })) };
}
function inject(f: Awaited<ReturnType<typeof modelStreamRelay>>) {
  vi.stubGlobal('WebSocket', f.WebSocketImpl);
  vi.stubGlobal('setTimeout', f.clock.setTimeout); vi.stubGlobal('clearTimeout', f.clock.clearTimeout);
  vi.stubGlobal('setInterval', f.clock.setInterval); vi.stubGlobal('clearInterval', f.clock.clearInterval);
  vi.spyOn(performance, 'now').mockImplementation(f.clock.now);
  const real = globalThis.crypto;
  // The actual LAN case: no secure-context WebCrypto, so production uses its lazy JS fallback.
  vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real), subtle: undefined });
}
async function finish(f: Awaited<ReturnType<typeof modelStreamRelay>>) {
  await streamIdle(); await f.step(0); await f.step(67); await streamIdle();
}
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); resetFragmentSecretForTests(); _resetFollowerBootForTests(null);
  clearGuestBlobState(); clearSharedGlb(); reportModelLoadEnd();
});

describe('stream invitation through the existing share boot', () => {
  it('resolves glb at early boot, verifies and loads once untrusted, reports percent, writes nothing and never fetches HTTP', async () => {
    const bytes = glb(), f = await modelStreamRelay(bytes), p = page(f.rev), v = viewer(); inject(f);
    const fetchImpl = vi.fn(async () => { throw new Error('HTTP must not be used'); });
    try {
      expect(isFollowerBoot()).toBe(true); expect(p.location.hash).toBe('');
      const target = resolveShareBootTarget(p.raw); expect((await target).url).toBe(p.raw);
      const boot = bootSharedGlb(v, p.raw, { target, search: p.location.search, fetch: { fetchImpl: fetchImpl as typeof fetch } });
      await streamIdle(); await f.step(0);
      expect(v.loadModel).not.toHaveBeenCalled();
      expect(getModelLoadProgressSnapshot()).toMatchObject({ loaded: bytes.length, total: bytes.length });
      await f.step(67); expect(await boot).toEqual({ ok: true });
      expect(v.loadModel).toHaveBeenCalledOnce();
      const [url, options] = v.loadModel.mock.calls[0];
      expect(url).toBe(p.raw); expect(new Uint8Array(options.data)).toEqual(bytes);
      expect(options).toMatchObject({ trust: { trusted: false }, selfContained: true, scriptTrust: 'share-main', provenance: { trusted: false } });
      expect(getGuestBlobState()).toMatchObject({ revision: f.rev, roomKey: STREAM_ROOM_KEY, sessionSecret: b64uEncode(STREAM_SECRET) });
      expect(f.sockets.size).toBe(0); expect(fetchImpl).not.toHaveBeenCalled(); expect(p.writes).toEqual([]);
      expect(getSharedGlbSnapshot().payload?.bytes.byteLength ?? 0).toBe(0);
    } finally { f.dispose(); }
  });

  it('does not load or retain credentials on hash failure', async () => {
    const f = await modelStreamRelay(glb(), 'a'.repeat(64)), p = page(f.rev), v = viewer(); inject(f);
    try {
      const boot = bootSharedGlb(v, p.raw, { search: p.location.search }); await finish(f);
      expect(await boot).toEqual({ ok: false, error: 'Model check failed' });
      expect(v.loadModel).not.toHaveBeenCalled(); expect(getGuestBlobState()).toBeNull();
      expect(getModelLoadProgressSnapshot().active).toBe(false); expect(p.writes).toEqual([]);
    } finally { f.dispose(); }
  });

  it('audits authenticated streamed GLBs before load and clears keys when external resources are refused', async () => {
    const f = await modelStreamRelay(glb({ images: [{ uri: 'https://untrusted.invalid/image.png' }] }));
    const p = page(f.rev), v = viewer(); inject(f);
    try {
      const boot = bootSharedGlb(v, p.raw, { search: p.location.search }); await finish(f);
      expect((await boot).error).toMatch(/external files/); expect(v.loadModel).not.toHaveBeenCalled();
      expect(getGuestBlobState()).toBeNull(); expect(p.writes).toEqual([]); expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });

  it('gates the stream before opening a socket and rejects a missing key fragment', async () => {
    const f = await modelStreamRelay(glb()), p = page(f.rev), v = viewer(); inject(f);
    try {
      vi.stubGlobal('__RV_RELEASED_GATES__', []);
      expect(await bootSharedGlb(v, p.raw, { search: p.location.search })).toEqual({ ok: false, error: RVMU_NOT_AVAILABLE });
      vi.stubGlobal('__RV_RELEASED_GATES__', ['multiuser.lan']); resetFragmentSecretForTests();
      expect((await bootSharedGlb(v, p.raw, { search: p.location.search })).error).toMatch(/incomplete/);
      expect(f.all).toHaveLength(0); expect(v.loadModel).not.toHaveBeenCalled(); expect(p.writes).toEqual([]);
    } finally { f.dispose(); }
  });

  it('cancels a superseded boot, cleans its observer, and loads only the new boot', async () => {
    const f = await modelStreamRelay(glb()), p = page(f.rev), v = viewer(); inject(f);
    try {
      const old = bootSharedGlb(v, p.raw, { search: p.location.search }); await streamIdle(); await f.step(0);
      const next = bootSharedGlb(v, p.raw, { search: p.location.search });
      await finish(f); expect(await old).toMatchObject({ ok: false, error: 'superseded' });
      expect(await next).toEqual({ ok: true }); expect(v.loadModel).toHaveBeenCalledOnce();
      expect(f.all).toHaveLength(2); expect(f.sockets.size).toBe(0); expect(f.clock.pending()).toBe(0);
    } finally { f.dispose(); }
  });

  it('waits for actual observer close, then survives initial model clear and joins after scene readiness with a fresh snapshot', async () => {
    const f = await modelStreamRelay(glb()), p = page(f.rev); inject(f); f.delayClose(1500);
    const session = muSessionHost(); const v = viewer();
    let sceneReady!: () => void;
    session.host.whenSceneReady = () => new Promise<void>(done => { sceneReady = done; });
    const followerSockets: Array<{ socket: ReturnType<typeof createWebSocketTransport>; raw: string[] }> = [];
    session.plugin.transportFactory = url => {
      const socket = createWebSocketTransport(url), raw: string[] = [];
      followerSockets.push({ socket, raw });
      const send = socket.send.bind(socket); socket.send = frame => { raw.push(frame); send(frame); };
      return socket;
    };
    v.loadModel.mockImplementation(async () => {
      expect(isFollowerBoot()).toBe(true); expect(f.sockets.size).toBe(0);
      expect(followerSockets).toHaveLength(0);
      session.plugin.onModelCleared(); session.plugin.onModelLoaded(); session.plugin.confirmPendingJoin();
      return { root: new Object3D() };
    });
    try {
      const boot = bootSharedGlb(v, p.raw, { search: p.location.search }); await finish(f);
      expect(v.loadModel).not.toHaveBeenCalled(); await f.step(1499); expect(v.loadModel).not.toHaveBeenCalled();
      await f.step(1); expect(await boot).toEqual({ ok: true }); await streamIdle();
      expect(followerSockets).toHaveLength(0); sceneReady(); await streamIdle();
      expect(followerSockets).toHaveLength(1);
      expect(f.all[1].sent[0]).toMatchObject({ type: 'room_join', role: 'follower' });
      const sender = new MuTestSender({ key: await (await import('../src/core/multiuser/rv-mu-crypto')).deriveSessionKey(STREAM_SECRET, 'ROOM01') });
      const snapshot = await sender.snapshot({ doc: { kind: 'connect-blob', revision: `sha256:${f.rev}`, shareId: 'ROOM01', shareKeyId: f.rev } });
      f.all[1].message(snapshot.envelope); await streamIdle(); session.frame();
      expect(session.plugin.snapshot.status).toBe('connected'); expect(session.plugin.snapshot.docCheck).toBeUndefined();
      expect(session.mode.active).toBe(true); expect(p.writes).toEqual([]);
    } finally { session.dispose(); f.dispose(); }
  });

  it('re-provision reloads from the new stream revision and leave removes the stream source', async () => {
    const f = await modelStreamRelay(glb()), p = page(f.rev), v = viewer(); inject(f);
    try {
      const boot = bootSharedGlb(v, p.raw, { search: p.location.search }); await finish(f); await boot;
      const next = 'b'.repeat(64), reload = buildGuestReloadUrl(p.href,
        { kind: 'connect-blob', revision: `sha256:${next}`, shareId: 'ROOM01', shareKeyId: next }, getGuestBlobState()!)!;
      expect(new URL(reload).searchParams.get('glb')).toBe(`rvmu-stream:${next}`);
      expect(new URL(reload).hash).toContain('rk=');
      const leave = new URL(buildLeaveUrl(reload));
      for (const key of ['glb', 'glbKind', 'rev', 'muRole', 'server', 'joinCode']) expect(leave.searchParams.has(key)).toBe(false);
      expect(leave.hash).toBe('');
    } finally { f.dispose(); }
  });
});
