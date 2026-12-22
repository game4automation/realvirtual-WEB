// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Where the model **currently on screen** came from (plan-423 F6).
 *
 * ## Why this is not `RVViewer.loadTrust`
 *
 * `loadTrust` (rv-load-trust.ts) is deliberately valid only *during* a load:
 * `withLoadTrust` restores the previous context in a `finally`, so the moment
 * `loadModel()` returns the viewer reads `{ trusted: true }` again. That is
 * correct for what it gates — the side effects it stops all happen inside the
 * load — and it makes it useless as the source for anything the USER sees
 * afterwards. A banner reading `loadTrust` would never appear (review finding
 * SOL-R1 F1).
 *
 * This is the persistent counterpart: set once at the end of a load, carried
 * until the next one, and the only thing the trust banner and its revocation
 * are allowed to read.
 *
 * ## Why it carries an identity, not just a flag
 *
 * A boolean cannot be revoked. Withdrawing a trust decision means deleting one
 * specific record, and only the load path knows which one — the share id (or
 * the normalised own-URL) plus the digest of the bytes that were actually
 * loaded. Carrying both here is what lets the revoke button delete EXACTLY the
 * entry that produced this state and nothing else (SOL-R2 F2).
 */

import { useSyncExternalStore } from 'react';
import type { ByteOrigin, ByteOriginClass } from './engine/rv-script-trust';
import type { LoadTrustContext } from './rv-load-trust';
import { isShareTrusted, shareTrustKeyForUrl } from './share/rv-share-trust-store';

/**
 * How the bytes on screen reached this page. `'share-encrypted'` (plan-560) is
 * a `?glb=` link opened with its fragment key and password. Thomas, 2026-12-14:
 * trusted for this session only, with no trust-store record behind it.
 */
export type ModelProvenanceSource = 'share' | 'own-url' | 'share-encrypted' | 'share-link-key' | 'share-open' | 'local';

export interface ModelProvenance {
  /**
   * Whether live connections are allowed for this model — the persistent echo
   * of the `LoadTrustContext` the load ran under.
   */
  trusted: boolean;
  source: ModelProvenanceSource;
  /** Storage key of the trust decision: `share:<id>` or `url:<normalised>`. */
  trustRecordKey?: string;
  /** Lowercase hex SHA-256 of the loaded bytes; absent when it could not be computed. */
  digest?: string;
  /** Host the bytes came from, for the banner's plain-language sentence. */
  sourceOrigin?: string;
  /** Verdict of the actual parser bytes; independent of an explicit live grant. */
  originClass?: ByteOriginClass;
}

/** The only implicit live trust is verified same-origin HTTP or local input. */
export function resolveModelProvenance(
  origin: ByteOrigin,
  identityUrl: string,
  intent?: LoadTrustContext,
  supplied?: ModelProvenance,
  shareLoad = false,
): ModelProvenance {
  // Share boot owns its existing trust semantics and still never reads the store.
  if (supplied && (shareLoad || supplied.source.startsWith('share'))) {
    return { ...supplied, originClass: origin.originClass };
  }
  const foreign = origin.originClass === 'foreign-or-unknown';
  let trustRecordKey: string | undefined;
  if (foreign) {
    try {
      let url = new URL(identityUrl, typeof location === 'undefined' ? undefined : location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:' && origin.sourceUrl) url = new URL(origin.sourceUrl);
      if (url.protocol === 'http:' || url.protocol === 'https:') trustRecordKey = shareTrustKeyForUrl(url.href);
    } catch { /* an unknown project/blob identity cannot name a persistent grant */ }
  }
  return {
    trusted: foreign
      ? isShareTrusted(trustRecordKey ?? '', origin.digest ?? null)
      : intent?.trusted !== false,
    source: foreign ? 'own-url' : 'local',
    originClass: origin.originClass,
    ...(trustRecordKey ? { trustRecordKey } : {}),
    ...(origin.digest ? { digest: origin.digest } : {}),
    ...(origin.sourceOrigin ? { sourceOrigin: origin.sourceOrigin } : {}),
  };
}

/**
 * The default for every ordinary load: the visitor's own content, trusted, with
 * no record behind it — so the banner never appears and there is nothing to
 * revoke.
 */
export const LOCAL_PROVENANCE: ModelProvenance = Object.freeze({
  trusted: true,
  source: 'local',
});

// ─── Store (the React side) ───────────────────────────────────────────────

const listeners = new Set<() => void>();
let state: ModelProvenance = LOCAL_PROVENANCE;

export function getModelProvenance(): ModelProvenance {
  return state;
}

/**
 * Publish a new provenance. Written by `RVViewer` only.
 *
 * Identical states are dropped: `useSyncExternalStore` re-renders on every
 * notification, and a load that ends where it started is the common case.
 */
export function setModelProvenance(next: ModelProvenance): void {
  if (
    state.trusted === next.trusted
    && state.source === next.source
    && state.trustRecordKey === next.trustRecordKey
    && state.digest === next.digest
    && state.sourceOrigin === next.sourceOrigin
    && state.originClass === next.originClass
  ) return;
  state = next;
  for (const listener of listeners) listener();
}

/** Back to "the visitor's own content" — used by `clearModel()`. */
export function resetModelProvenance(): void {
  setModelProvenance(LOCAL_PROVENANCE);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useModelProvenance(): ModelProvenance {
  return useSyncExternalStore(subscribe, getModelProvenance, getModelProvenance);
}
