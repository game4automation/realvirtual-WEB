// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// P4 retires HTTP model blobs. Keep the legacy-link rejection and early follower-lock guards;
// W2 adds the observer stream boot, hash verification and close-before-follow transition.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { bootSharedGlb, RVMU_NOT_AVAILABLE, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { initFragmentSecret, resetFragmentSecretForTests } from '../src/core/hmi/password-gate-state';
import {
  buildGuestInviteUrl, clearGuestBlobState, getGuestBlobState, fetchGuestBlob,
} from '../src/core/multiuser/rv-mu-model-share';
import { b64uEncode, generateSessionKey } from '../src/core/multiuser/rv-mu-crypto';
import { ensureMultiuserFromUrl } from '../src/features/multiuser-url';
import { clearSharedGlb } from '../src/core/share/rv-share-store';

const LAN = 'http://192.168.0.112:5101';
const ROOM = 'K7QX2M';
const ROOM_KEY = 'room-key-123';

function fakeViewer(): ShareBootViewer & { calls: { url: string; options: Parameters<ShareBootViewer['loadModel']>[1] }[] } {
  const calls: { url: string; options: Parameters<ShareBootViewer['loadModel']>[1] }[] = [];
  return {
    calls, currentModelUrl: null,
    async loadModel(url, options) { calls.push({ url, options }); return { root: new Object3D() }; },
  };
}

/** Empty browser profile: storage that records writes, a page at the invite link. */
function openInvite(href: string) {
  const writes: string[] = [];
  const storage = () => {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { writes.push(k); map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); }, clear: () => map.clear(), key: () => null, get length() { return map.size; } };
  };
  const url = new URL(href);
  const location = { pathname: url.pathname, search: url.search, hash: url.hash, href, origin: url.origin };
  vi.stubGlobal('window', { location });
  vi.stubGlobal('location', location);
  vi.stubGlobal('history', { replaceState: (_s: unknown, _t: string, next: string) => {
    const u = new URL(next, url.origin); location.hash = u.hash; location.search = u.search;
  } });
  vi.stubGlobal('localStorage', storage());
  vi.stubGlobal('sessionStorage', storage());
  resetFragmentSecretForTests();
  initFragmentSecret();
  return { writes, location };
}

const realCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['multiuser.lan']); });
afterEach(() => {
  Object.defineProperty(globalThis, 'crypto', realCrypto);
  vi.unstubAllGlobals(); resetFragmentSecretForTests(); clearGuestBlobState(); clearSharedGlb();
});

describe('P4 old blob invitations fail without network requests', () => {
  it('the obsolete downloader never calls fetch or publishes loaded bytes', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('No network'); });
    await expect(fetchGuestBlob({ url: `${LAN}/multiuser/blob/${ROOM}`, shareKeyId: 'old', revision: 'a'.repeat(64) },
      { roomKey: ROOM_KEY, secret: generateSessionKey(), fetchImpl: fetchImpl as unknown as typeof fetch })).rejects.toThrow(/old model download/);
    expect(fetchImpl).not.toHaveBeenCalled(); expect(getGuestBlobState()).toBeNull();
  });

  it('the new invite arms follower locks before loading and carries the stream source', async () => {
    const revision = 'a'.repeat(64);
    const href = buildGuestInviteUrl({ viewerUrl: `${LAN}/`, wsUrl: 'ws://192.168.0.112:5101/multiuser', joinCode: ROOM,
      roomKey: ROOM_KEY, sessionSecret: 'k', revision });
    const url = new URL(href);
    expect(url.searchParams.get('muRole')).toBe('follower'); expect(url.searchParams.get('role')).toBe('follower');
    expect(url.searchParams.get('glb')).toBe(`rvmu-stream:${revision}`);
    expect(url.searchParams.get('glbKind')).toBe('rvmu-stream');
    expect(url.search).not.toMatch(/multiuser%2Fblob|room-key/);
    const ensure = vi.fn(async () => {}); vi.stubGlobal('sessionStorage', { getItem: () => null });
    await ensureMultiuserFromUrl({ features: { ensure } } as never, url.search);
    expect(ensure).toHaveBeenCalledWith('multiuser', 'command:multiuser.link');
  });

  it.each([true, false])('legacy boot with gate enabled=%s writes nothing and loads nothing', async enabled => {
    vi.stubGlobal('__RV_RELEASED_GATES__', enabled ? ['multiuser.lan'] : []);
    const page = openInvite(`${LAN}/?glb=${encodeURIComponent(`${LAN}/multiuser/blob/${ROOM}`)}&glbKind=rvmu&sk=old&rev=${'a'.repeat(64)}#rk=${ROOM_KEY}&k=${b64uEncode(generateSessionKey())}`);
    const fetchImpl = vi.fn(async () => { throw new Error('No network'); }), viewer = fakeViewer();
    const result = await bootSharedGlb(viewer, `${LAN}/multiuser/blob/${ROOM}`, {
      search: page.location.search, fetch: { fetchImpl: fetchImpl as unknown as typeof fetch },
    });
    expect(result.ok).toBe(false);
    if (enabled) expect(result.error).toMatch(/old model download/); else expect(result.error).toBe(RVMU_NOT_AVAILABLE);
    expect(fetchImpl).not.toHaveBeenCalled(); expect(viewer.calls).toEqual([]); expect(page.writes).toEqual([]);
    expect(getGuestBlobState()).toBeNull(); expect(page.location.hash).toBe('');
  });

  it('a legacy invitation missing its key fragment fails before any request', async () => {
    const page = openInvite(`${LAN}/?glb=x&glbKind=rvmu&sk=old&rev=${'a'.repeat(64)}`);
    const fetchImpl = vi.fn(async () => { throw new Error('No network'); });
    const result = await bootSharedGlb(fakeViewer(), `${LAN}/multiuser/blob/${ROOM}`, {
      search: page.location.search, fetch: { fetchImpl: fetchImpl as unknown as typeof fetch },
    });
    expect(result.ok).toBe(false); expect(result.error).toMatch(/incomplete/); expect(fetchImpl).not.toHaveBeenCalled();
  });
});
