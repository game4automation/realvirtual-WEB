// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Placement reference keys and source resolution (plan-2410 size split). */
import type { PlacementRef, PlacementSource } from './rv-placement-instancer';
import { resolvedCacheKey } from './rv-model-cache';
import { isQualifiedRef, LIBRARY_PROJECTS_PROVIDER_ID, scopeOfQualifiedRef, type DocumentScope, type RefResolution, type ResolvedRef } from '../library/library-origin';
import { RESOLVED_KEY_PREFIX } from '../library/rv-asset-hash-registry';

/** The bake / chain key of a QUALIFIED reference — stable whether or not its source is ready. */
export function qualifiedKeyOf(ref: PlacementRef): string {
  return resolvedCacheKey(ref.providerId as string, ref.sourceId as string, ref.catalogId);
}

/** Key of a strict reference in `scope`, stable while its library is pending (plan-780). */
export function strictKeyOf(ref: PlacementRef, scope: DocumentScope): string {
  if (isQualifiedRef(ref)) return qualifiedKeyOf(ref);
  return scope ? resolvedCacheKey(scope.providerId, scope.sourceId, ref.catalogId) : assetKeyOf(ref);
}

/** plan-780 R1: a strict hit's qualified form (no url); null for a legacy hit, kept as written. */
export function effectiveRefOf(hit: ResolvedRef): PlacementRef | null {
  if (!hit.qualified) return null;
  return { catalogId: hit.assetId, glbUrl: '', providerId: hit.registered.providerId, sourceId: hit.registered.source.id };
}

/** Key `resolved:<provider>:<source>:<id>` + transport of a hit. */
export function sourceOfHit(hit: ResolvedRef): PlacementSource {
  const source = hit.registered.source;
  const id = hit.assetId;
  return {
    key: resolvedCacheKey(hit.registered.providerId, source.id, id),
    resolve: () => source.resolveAsset(id, 'place'),
  };
}

/** plan-780 2.1: scope of content baked under `assetKey`, read off the key; undefined = url-keyed. */
export function scopeOfAssetKey(assetKey: string): DocumentScope | undefined {
  if (!assetKey.startsWith(RESOLVED_KEY_PREFIX)) return undefined;
  const rest = assetKey.slice(RESOLVED_KEY_PREFIX.length);
  const providerEnd = rest.indexOf(':');
  if (providerEnd < 0) return null;
  const providerId = rest.slice(0, providerEnd);
  if (providerId !== LIBRARY_PROJECTS_PROVIDER_ID) return null;
  const sourceEnd = rest.indexOf(':', providerEnd + 1);
  const sourceId = sourceEnd < 0 ? '' : rest.slice(providerEnd + 1, sourceEnd);
  return sourceId ? { providerId, sourceId } : null;
}

/** {@link scopeOfAssetKey}; a url-keyed asset keeps `inherited`. */
export function contentScopeOf(assetKey: string, inherited: DocumentScope): DocumentScope {
  const s = scopeOfAssetKey(assetKey);
  return s === undefined ? inherited : s;
}

/**
 * plan-780 2.1: the scope the references INSIDE placed content resolve in — the content's
 * own source (qualified reference, else read off its bake key, else `inherited`). The ONE rule:
 * the instancer's materialisation (hence `referenceScopeOf` for sockets) and the share package
 * collector (plan-2810) both call it, so author and package form the same edges.
 */
export function placedContentScope(ref: PlacementRef, key: string, inherited: DocumentScope) {
  return scopeOfQualifiedRef(ref) ?? contentScopeOf(key, inherited);
}

/** Problems-row reason of a strict reference without a source. */
export function unresolvedReason(ref: PlacementRef, r: RefResolution): string {
  if ('missing' in r) return r.reason;
  if ('pending' in r) {
    const where = r.source ? `library "${r.source.sourceId}"` : 'the libraries';
    return `"${ref.catalogId}" waits for ${where} to finish loading — it is placed when it is ready.`;
  }
  return `"${ref.catalogId}" could not be placed.`;
}

/** Fallback key of a reference without a source — `catalogId || url || glbUrl`. */
export function assetKeyOf(ref: PlacementRef): string {
  return ref.catalogId || ref.url || ref.glbUrl || '';
}

/** Does a cache key / url name the project-relative file `relPath` (normalized, no leading `/`)? */
export function addressesPath(keyOrUrl: string, relPath: string): boolean {
  if (!keyOrUrl || !relPath) return false;
  const k = keyOrUrl.replace(/\\/g, '/').split(/[?#]/)[0].toLowerCase();
  const p = relPath.toLowerCase();
  return k === p || k.endsWith('/' + p) || k.endsWith(':' + p);
}

