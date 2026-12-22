// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 F20/F26 — Multiuser never carries a share package, also with the gate
 * `share.placements` released: `prepareShareBytes` builds a package only with
 * `allowPackage`, which only the share dialog sets. The Multiuser panel calls it
 * without, so a document with placements and a container are refused at the sender.
 * The container used here is VALID (it opens as an ordinary share package); the
 * receiver half runs the real `rvmu-stream:` boot over the stream relay and refuses it
 * there too, without loading anything (post-impl B14).
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { prepareShareBytes, SHARE_PLACEMENTS_BLOCKED, type ShareBytesDeps, type ShareDocumentSource } from '../src/core/share/rv-share-bytes';
import { containerBytes } from './helpers/share-container';
import { openShareBundle } from '../src/core/share/rv-share-bundle';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { resolveShareBootTarget } from '../src/core/share/rv-share-target';
import { buildGuestInviteUrl, clearGuestBlobState } from '../src/core/multiuser/rv-mu-model-share';
import { b64uEncode } from '../src/core/multiuser/rv-mu-crypto';
import { initFragmentSecret, resetFragmentSecretForTests } from '../src/core/hmi/password-gate-state';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { reportModelLoadEnd } from '../src/core/hmi/model-load-progress-store';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { modelStreamRelay, streamIdle, STREAM_ROOM_KEY, STREAM_SECRET, STREAM_SERVER } from './helpers/mu-model-stream-relay';
import { RVMU_MAX_PLAIN } from '../src/core/multiuser/rv-mu-blob';
import { isReleased } from '../src/core/rv-release-gate';
import { shareGlbBytes } from './helpers/share-glb-fixture';

beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice', 'share.modeLock']); });
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); resetFragmentSecretForTests(); _resetFollowerBootForTests(null);
  clearGuestBlobState(); clearSharedGlb(); reportModelLoadEnd();
});

const placed = (): ArrayBuffer => shareGlbBytes({
  scenes: [{ nodes: [0] }],
  nodes: [{ name: 'R1', extras: { realvirtual: { AssetReference: { assetId: 'doc_robot' }, PlacementMeta: {} } } }],
});

function doc(bytes: ArrayBuffer, hasPlacements: boolean): ShareDocumentSource {
  return { key: 'k', name: 'Cell', dirty: false, busy: false, hasPlacements, getSavedBytes: async () => bytes, save: async () => ({ status: 'saved' }) as never };
}

const deps = (d: ShareDocumentSource | null, file: { name: string; bytes: ArrayBuffer } | null = null): ShareBytesDeps =>
  ({ document: () => d, loadedFile: () => file });

/** Exactly the Multiuser panel's call (MultiuserPanel.tsx `savedModelBytes`). */
const multiuser = (d: ShareBytesDeps) => prepareShareBytes(d, RVMU_MAX_PLAIN, true);

describe('plan-2810 — Multiuser stays blocked for placements with share.placements released', () => {
  it('the gate is really on in this test', () => { expect(isReleased('share.placements') && isReleased('share.receiverChoice')).toBe(true); });

  it('refuses a document with placements (flag and saved bytes)', async () => {
    expect(await multiuser(deps(doc(placed(), true)))).toEqual({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
    // The flag can lag the saved bytes: the bytes themselves are checked as well.
    expect(await multiuser(deps(doc(placed(), false)))).toEqual({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
  });

  it('refuses a share package, as a document and as a loaded file', async () => {
    const bytes = await containerBytes();
    // The container itself is a well-formed package (an ordinary share would open it).
    expect((await openShareBundle(bytes)).manifest.placements).toBe(1);
    expect(await multiuser(deps(doc(bytes, false)))).toEqual({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
    expect(await multiuser(deps(null, { name: 'Cell.glb', bytes }))).toEqual({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
  });

  it('only the share dialog passes allowPackage; Multiuser does not', () => {
    const panel = readFileSync(new URL('../src/core/hmi/MultiuserPanel.tsx', import.meta.url), 'utf8');
    const calls = panel.match(/prepareShareBytes\(.*\);/g) ?? [];
    expect(calls).toEqual(['prepareShareBytes(viewerShareBytesDeps(viewer), RVMU_MAX_PLAIN, true);']);
    expect(panel).not.toContain('allowPackage');
  });

  it('a placement-free document still goes to Multiuser', async () => {
    const plain = shareGlbBytes();
    const prepared = await multiuser(deps(doc(plain, false)));
    expect(prepared.status).toBe('ready');
  });
});

describe('plan-2810 F26 — the Multiuser stream receiver refuses a package (real rvmu-stream boot)', () => {
  it('a valid package over the session stream is refused with a clear sentence; nothing is loaded', async () => {
    const bytes = new Uint8Array(await containerBytes());
    const f = await modelStreamRelay(bytes);
    const href = buildGuestInviteUrl({ viewerUrl: 'https://web.realvirtual.io/demo/', wsUrl: STREAM_SERVER,
      joinCode: 'ROOM01', roomKey: STREAM_ROOM_KEY, sessionSecret: b64uEncode(STREAM_SECRET), revision: f.rev });
    const location = new URL(href);
    const storage = () => ({ getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0 });
    vi.stubGlobal('window', { location, addEventListener() {}, removeEventListener() {} }); vi.stubGlobal('location', location);
    vi.stubGlobal('history', { replaceState: (_s: unknown, _t: string, value: string) => { location.href = new URL(value, location.origin).href; } });
    vi.stubGlobal('localStorage', storage()); vi.stubGlobal('sessionStorage', storage());
    vi.stubGlobal('__RV_RELEASED_GATES__', ['multiuser.lan', 'share.placements', 'share.receiverChoice', 'share.modeLock']);
    _resetFollowerBootForTests(null); resetFragmentSecretForTests(); initFragmentSecret();
    vi.stubGlobal('WebSocket', f.WebSocketImpl);
    vi.stubGlobal('setTimeout', f.clock.setTimeout); vi.stubGlobal('clearTimeout', f.clock.clearTimeout);
    vi.stubGlobal('setInterval', f.clock.setInterval); vi.stubGlobal('clearInterval', f.clock.clearInterval);
    vi.spyOn(performance, 'now').mockImplementation(f.clock.now);
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real), subtle: undefined });
    const loadModel = vi.fn(async () => ({ root: new Object3D() }));
    const v = { loadModel } as unknown as ShareBootViewer;
    const fetchImpl = vi.fn(async () => { throw new Error('HTTP must not be used'); });
    try {
      const raw = `rvmu-stream:${f.rev}`;
      const boot = bootSharedGlb(v, raw, { target: resolveShareBootTarget(raw), search: location.search, fetch: { fetchImpl: fetchImpl as typeof fetch } });
      await streamIdle(); await f.step(0); await f.step(67);
      const result = await boot;
      expect(result.ok).toBe(false);
      expect(result.error).toContain('A shared session cannot carry a model with placed assets.');
      expect(loadModel).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });
});
