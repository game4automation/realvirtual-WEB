// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-asset-blob-fresh.ts — the `?fresh=1` byte path of {@link RVAssetBlobCache} (plan-2677 F6).
 *
 * The network past the browser's HTTP cache (`cache: 'reload'`), checked like a miss (content
 * check, hash), never stored and never evicting anything. Loaded on demand: only a fresh load
 * reaches it, a normal load never pays for it.
 */

import { sha256Hex } from '../import/rv-cad-glb-cache';
import { recordCacheOutcome } from './rv-asset-cache-outcomes';
import { readCacheResponse } from './rv-asset-cache-origin';

export async function fetchFreshBlob(
  url: string, sha256: string | undefined, bucket: string,
  reject: ((blob: Blob, url: string) => Promise<string | null>) | undefined,
): Promise<Blob> {
  const name = url.split('/').pop() ?? url;
  const t0 = performance.now();
  const record = (outcome: 'miss' | 'rejected' | 'hash-mismatch', bytes: number, detail: string) =>
    recordCacheOutcome({ bucket, url, outcome, bytes, ms: performance.now() - t0, detail });
  const resp = await fetch(url, { cache: 'reload' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
  if (resp.type === 'opaque') {
    record('rejected', 0, 'opaque response');
    throw new Error(`${name}: the asset host sends no CORS headers (opaque response) for ${url}`);
  }
  const { blob } = await readCacheResponse(resp, false);
  const why = reject ? await reject(blob, url) : null;
  if (why !== null) {
    record('rejected', blob.size, why);
    throw new Error(`${name}: ${why} (HTTP ${resp.status}, ${blob.size} bytes) for ${url}`);
  }
  if (sha256) {
    const got = await sha256Hex(await blob.arrayBuffer());
    if (got !== sha256) {
      record('hash-mismatch', blob.size, `expected ${sha256.slice(0, 12)}…, got ${got.slice(0, 12)}… (fresh)`);
      throw new Error(`hash mismatch (expected ${sha256.slice(0, 12)}…, got ${got.slice(0, 12)}…) — `
        + `${name}, ${blob.size} bytes, ${url}`);
    }
  }
  console.log(`[blob-cache:${bucket}] FRESH ${name} → fetched ${(blob.size / 1024 / 1024).toFixed(1)} MB, not cached (?fresh=1)`);
  record('miss', blob.size, 'fresh=1, bucket bypassed');
  return blob;
}
