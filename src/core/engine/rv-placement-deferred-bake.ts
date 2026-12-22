// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Deferred-load resolution, loaded only when a document has placements to bake. */
import type { AssetOverrides } from './rv-asset-reference';
import type { BakedAsset } from './rv-bake-chunk';
import type { IncomingReferenceClaim } from './rv-bake-survival';
import type { DeferredPlacementEntry, DeferredPlacementHooks, PlacementInstancer } from './rv-placement-instancer';
import type { ArmedReferenceSource } from './rv-reference-source';
import {
  isProjectDocumentId,
} from '../library/rv-placement-source';
import {
  isQualifiedRef, isStrictDocumentRef, resolveDocumentRefSettled, type DocumentScope,
} from '../library/library-origin';
import { effectiveRefOf, unresolvedReason } from './rv-placement-source-keys';

export async function resolveDeferredBake(
  instancer: Pick<PlacementInstancer, 'resolveBaked'>,
  entry: DeferredPlacementEntry,
  hooks: DeferredPlacementHooks | undefined,
  opts: {
    overrides: AssetOverrides | null;
    scope: DocumentScope;
    signal: AbortSignal;
    current: () => boolean;
    skipDisabled: () => boolean;
    referenceClaims: () => IncomingReferenceClaim[];
    /** plan-2812: the job's captured exclusive source — the only answer (no library wait, no host url). */
    armed?: ArmedReferenceSource | null;
  },
): Promise<BakedAsset | undefined> {
  // The document may have changed while this module was loading.
  if (!opts.current()) return;
  const { scope } = opts;
  if (opts.armed) {
    return instancer.resolveBaked(entry.ref, {
      overrides: opts.overrides, scope, referenceClaims: opts.referenceClaims(), armed: opts.armed,
      signal: opts.signal, parametricRun: { signal: opts.signal, allowConsentDialog: false },
    });
  }
  // Wait for the deciding library: pending is never a verdict.
  if (isStrictDocumentRef(entry.ref, scope) && !isQualifiedRef(entry.ref)) {
    const r = await resolveDocumentRefSettled(entry.ref, scope);
    if (!opts.current()) return;
    const effective = 'hit' in r ? effectiveRefOf(r.hit) : null;
    if (!effective) throw new Error(unresolvedReason(entry.ref, r));
    entry.ref = effective;
  }
  const isProject = isProjectDocumentId(entry.ref.catalogId);
  // A strict reference never takes the host's URL fallback.
  const url = !isProject && !isStrictDocumentRef(entry.ref, scope) && hooks?.resolveUrl ? await hooks.resolveUrl(entry) : undefined;
  if (!opts.current() || opts.skipDisabled()) return;
  const { signal } = opts;
  return instancer.resolveBaked(url ? { ...entry.ref, url } : entry.ref, {
    overrides: opts.overrides, scope, referenceClaims: opts.referenceClaims(),
    signal, parametricRun: { signal, allowConsentDialog: false },
  });
}
