// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { shareSizeBudget } from '../src/core/share/rv-share-encrypt';
import { fetchSharedGlb } from '../src/core/share/rv-share-fetch';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { SHARE_PACKAGE_NOT_AVAILABLE } from '../src/core/share/rv-share-package-receive';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { containerBytes } from './helpers/share-container';

afterEach(() => { clearSharedGlb(); vi.unstubAllGlobals(); });

it('keeps plain single files readable but refuses plain containers with placements alone', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements']);
  const loadModel = vi.fn<ShareBootViewer['loadModel']>(async () => {});
  const boot = (bytes: ArrayBuffer) => bootSharedGlb({ loadModel }, 'https://files.example.org/model.glb',
    { fetch: { fetchImpl: async () => new Response(bytes) } });
  expect(await boot(await containerBytes())).toEqual({ ok: false, error: SHARE_PACKAGE_NOT_AVAILABLE });
  for (const asset of [
    { version: '2.0', generator: 'realvirtual-share-bundle' },
    { version: '2.0', extras: { realvirtual: { shareBundle: { version: 1 } } } },
  ]) expect((await boot(shareGlbBytes({ asset }))).ok).toBe(false);
  expect(loadModel).not.toHaveBeenCalled();
  expect(await boot(shareGlbBytes())).toEqual({ ok: true });
  expect(loadModel.mock.calls[0]![1].provenance).toMatchObject({ trusted: false, source: 'own-url' });
});

it('keeps the full envelope and the 250 MiB ceiling without share.largeEnvelope', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.receiverChoice', 'share.placements']);
  const cap = 250 * 1024 * 1024;
  expect(shareSizeBudget(700 * 1024 * 1024)).toBe(cap);
  const bytes = new TextEncoder().encode('RVE1-full-buffer');
  const get = (length: number) => fetchSharedGlb('https://files.example.org/m.glb', {
    fetchImpl: async () => new Response(bytes, { headers: { 'Content-Length': String(length) } }),
  });
  const result = await get(bytes.length);
  expect(result.streamedKdf).toBeUndefined();
  expect(new Uint8Array(result.bytes)).toEqual(bytes);
  await expect(get(cap + 1)).rejects.toMatchObject({ kind: 'too-large' });
});
