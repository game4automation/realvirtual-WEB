// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { shareTierPolicy } from '../src/core/share/rv-share-policy';
import { effectiveShareBootParams } from '../src/core/share/rv-share-viewer-lock';
import { resolveShareBootTarget } from '../src/core/share/rv-share-target';
import { installShareIdResolver, type ResolvedShare } from '../src/core/share/rv-share-upload';
import { configureShareApi } from '../src/core/share/rv-share-session';
import { bootSharedGlb } from '../src/core/share/rv-share-boot';
import { clearSharedGlb, getSharedGlbSnapshot } from '../src/core/share/rv-share-store';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { encryptGlb, randomBytes, FRAGMENT_BYTES } from '../src/core/persistence/rv-crypto-utils';
import { shareGlbBytes } from './helpers/share-glb-fixture';

afterEach(() => { clearSharedGlb(); vi.restoreAllMocks(); });

describe('plan-2250 9.14: tier policy and resolver metadata', () => {
  it('defaults missing tiers and own URLs to the demo policy', async () => {
    expect(shareTierPolicy()).toEqual({ viewerLock: true, demoNotice: true, branding: true });
    const target = await resolveShareBootTarget('https://models.example.org/cell.glb');
    expect(target.tier).toBe('demo');
    expect(shareTierPolicy(target.tier)).toEqual(shareTierPolicy('demo'));
    const loadModel = vi.fn(async () => ({ root: new Object3D() }));
    expect((await bootSharedGlb({ loadModel }, target.url, {
      fetch: { fetchImpl: vi.fn(async () => new Response(shareGlbBytes())) as typeof fetch },
    })).ok).toBe(true);
    expect(getSharedGlbSnapshot().info?.tier).toBe('demo');
    expect(getSharedGlbSnapshot().info?.shareId).toBeUndefined();
  });

  for (const tier of ['demo', 'test-only-other-tier']) {
    for (const encrypted of [false, true]) {
      it(`${tier}, encrypted=${encrypted}: the installed resolver preserves the record through boot`, async () => {
        const record: ResolvedShare = {
          id: 'cell', url: 'https://storage.example.org/cell.glb?token=short-lived', tier,
          tokenExpiresAt: '2026-11-07T12:10:00Z', shareExpiresAt: '2026-12-07T12:00:00Z',
          allowDownload: false, meta: { v: 2, name: 'Server name', author: 'Server author' },
        };
        const apiFetch = vi.fn(async () => Response.json(record));
        const restoreApi = configureShareApi({ baseUrl: 'https://share.example.org', fetchImpl: apiFetch as typeof fetch });
        const restoreResolver = installShareIdResolver();
        const plain = shareGlbBytes();
        const payload = encrypted
          ? await encryptGlb(plain, 'password', randomBytes(FRAGMENT_BYTES), { iterations: 1000 })
          : plain;
        const restoreDecryptor = setSharedGlbDecryptor(async () => plain);
        try {
          const target = resolveShareBootTarget('s:cell');
          const resolved = await target;
          expect(resolved).toEqual(record);
          const policy = shareTierPolicy(resolved.tier);
          const demo = tier === 'demo';
          expect(policy).toEqual({ viewerLock: demo, demoNotice: demo, branding: demo });
          const params = effectiveShareBootParams(new URLSearchParams('glb=s:cell&mode=commissioning&doc=new&scene=empty'), resolved.tier);
          expect(params.get('mode')).toBe(policy.viewerLock ? 'viewer' : 'commissioning');
          expect(params.has('doc')).toBe(false);
          expect(params.has('scene')).toBe(false);

          const root = new Object3D();
          root.userData = { rv_share: { v: 2, name: 'File name', allowDownload: true, expiresAt: '2099-01-01T00:00:00Z' } };
          const loadModel = vi.fn(async () => ({ root }));
          const result = await bootSharedGlb({ loadModel }, 's:cell', {
            target, fetch: { fetchImpl: vi.fn(async () => new Response(payload)) as typeof fetch },
          });
          expect(result.ok).toBe(true);
          expect(apiFetch).toHaveBeenCalledTimes(1);
          expect(getSharedGlbSnapshot().info).toMatchObject({
            tier, shareId: record.id, shareExpiresAt: record.shareExpiresAt,
            tokenExpiresAt: record.tokenExpiresAt, allowDownload: false, downloadAllowed: false,
            name: 'Server name', meta: { ...record.meta, expiresAt: record.shareExpiresAt },
            ...(encrypted ? { encrypted: true } : {}),
          });
          expect(shareTierPolicy(getSharedGlbSnapshot().info?.tier)).toEqual(policy);
        } finally { restoreDecryptor(); restoreResolver(); restoreApi(); }
      });
    }
  }
});
