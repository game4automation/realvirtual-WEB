// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The author side of the share package (plan-2810 P1, F1-F3): collect the saved
 * main document and every document it references, recursively, from SAVED BYTES
 * only (no live tree, no bake, no clone of the scene).
 *
 * Resolution is the loader's own: a reference is resolved with the instancer's
 * `sourceOf(ref, scope)` in the scope of the document that writes it, and the
 * scope of placed content is `placedContentScope` — the one rule the instancer's
 * materialisation (and therefore `referenceScopeOf` for socket values) uses.
 * A socket value is looked up from the document that OWNS the socket (the placed
 * document), exactly as the loader does today (plan-2813 changes both together).
 *
 * A library document's catalog facts (name, licence, attribution and the expected
 * sha256) are taken from the catalog BEFORE its bytes are read, and the bytes read
 * must match that version (A11) — bytes of one version never travel with the
 * licence of another. The main document declares its real identity (A12): a
 * library document opened directly is a library part with the same licence duty.
 *
 * Missing, ambiguous, unlicensed or mismatching documents end the collection with
 * a {@link ShareBundleError} naming the asset and the placement node (F3, F21):
 * never a guess, never a half package. The unique byte total is checked against
 * the upload budget while collecting (A14), so a far too large model stops early.
 * Lazy (share dialog only).
 */
import type { PlacementRef, PlacementSource } from '../engine/rv-placement-instancer';
import { placedContentScope, scopeOfAssetKey } from '../engine/rv-placement-source-keys';
import { resolveReferenceUrl } from '../engine/rv-glb-compose';
import type { DocumentScope } from '../library/library-origin';
import {
  countPlacements, edgeTargetMatches, referenceEdgesOf, refIdentityLabel, sameRefIdentity, sha256HexOf, ShareBundleError,
  SHARE_BUNDLE_MAX_DEPTH, SHARE_BUNDLE_MAX_PLACEMENTS,
  type RefIdentity, type ShareBundleAttribution, type ShareBundleEdge, type ShareBundleInputDocument, type ShareBundleLicense,
} from './rv-share-bundle';

/** Provider of hosted/linked library projects — the documents that carry a licence duty (D9). */
const LIBRARY_PROVIDER = 'library-projects';

/** Catalog facts of ONE library document version (D9). */
export interface ShareLibraryEntry {
  name: string;
  license?: ShareBundleLicense;
  attribution?: ShareBundleAttribution;
  /** sha256 of the file the catalog names for this version (plan-508); bytes must match when present. */
  sha256?: string;
}

export interface ShareCollectDeps {
  /** The loader's key + transport of `ref` written in `scope` (`PlacementInstancer.sourceOf`). */
  sourceOf(ref: PlacementRef, scope: DocumentScope): PlacementSource | null;
  /** The saved bytes behind a source (registry resolve or the url key). Returns its url as the base of relative paths. */
  read(source: PlacementSource, signal?: AbortSignal): Promise<{ bytes: Uint8Array; url: string }>;
  /** Catalog facts of a library document; asked BEFORE its bytes are read (A11). */
  libraryEntry(providerId: string, sourceId: string, assetId: string): ShareLibraryEntry | null;
  /** Report progress (documents read so far). */
  onProgress?(documents: number): void;
  signal?: AbortSignal;
  /** Upload budget in plaintext bytes; the unique document bytes may never exceed it (A14). */
  maxBytes?: number;
  /** Thrown (not a ShareBundleError: no Problems entry) when the unique bytes exceed {@link maxBytes}. */
  tooLarge?(bytes: number): Error;
}

/** The real identity of the saved main document (A12). */
export interface ShareRootIdentity { providerId?: string; sourceId?: string; assetId?: string }

export interface ShareCollectInput {
  rootBytes: Uint8Array;
  rootName: string;
  /** Scope of the main document (`viewer.currentModelScope`). */
  rootScope: DocumentScope;
  /** Url the main document was opened from (base of its relative paths). */
  rootUrl: string;
  /** Identity of the saved main document; a library document is declared as such. */
  rootIdentity?: ShareRootIdentity;
}

export interface CollectedShareBundle {
  root: string;
  documents: ShareBundleInputDocument[];
  resolve: ShareBundleEdge[];
  placements: number;
}

interface Doc { id: string; key: string; bytes: Uint8Array; scope: DocumentScope; url: string }
type DocMeta = Omit<ShareBundleInputDocument, 'bytes' | 'id'>;

/** The PlacementRef the loader builds for a stored reference written in a document at `baseUrl`. */
function placementRefOf(ref: RefIdentity, baseUrl: string): PlacementRef {
  if (ref.kind === 'doc') return { catalogId: ref.assetId, glbUrl: '', ...(ref.providerId ? { providerId: ref.providerId } : {}), ...(ref.sourceId ? { sourceId: ref.sourceId } : {}) };
  return { catalogId: '', glbUrl: ref.kind === 'url' ? ref.url : resolveReferenceUrl(baseUrl, ref.path) };
}

const abortError = (): DOMException => new DOMException('Sharing was cancelled.', 'AbortError');

export async function collectShareBundle(input: ShareCollectInput, deps: ShareCollectDeps): Promise<CollectedShareBundle> {
  const root: Doc = { id: 'root', key: '', bytes: input.rootBytes, scope: input.rootScope, url: input.rootUrl };
  const byKey = new Map<string, Doc>();
  const docs: Doc[] = [root];
  const meta = new Map<string, DocMeta>();
  const uniqueBytes = new Map<string, number>();
  const account = async (bytes: Uint8Array): Promise<string> => {
    const sha = await sha256HexOf(bytes);
    uniqueBytes.set(sha, bytes.byteLength);
    let total = 0;
    for (const n of uniqueBytes.values()) total += n;
    if (deps.maxBytes !== undefined && total > deps.maxBytes) {
      throw deps.tooLarge?.(total) ?? new Error('The model is too large to share.');
    }
    return sha;
  };
  const rootSha = await account(input.rootBytes);
  meta.set('root', rootMeta(input, rootSha, deps));
  const edges: ShareBundleEdge[] = [];
  const addEdge = (from: string, ref: RefIdentity, to: string, node: string): void => {
    const known = edges.find(e => e.from === from && sameRefIdentity(e.ref, ref));
    if (known && known.to !== to) {
      throw new ShareBundleError(`Placed asset "${refIdentityLabel(ref)}" (${node}) is ambiguous.`, { asset: refIdentityLabel(ref), node, code: 'ambiguous' });
    }
    if (known) return;
    // A8: the catalog resolved a renamed id → the target records it as an alias (the receiver checks identities).
    const target = meta.get(to)!;
    if (ref.kind === 'doc' && target.assetId !== ref.assetId && !(target.aliases ?? []).includes(ref.assetId)) {
      target.aliases = [...(target.aliases ?? []), ref.assetId];
    }
    // The receiver's identity rule, applied here first: the author never writes a package the receiver refuses.
    if (!edgeTargetMatches({ id: from, file: '', ...meta.get(from)! }, ref, { id: to, file: '', ...target })) {
      throw new ShareBundleError(`Placed asset "${refIdentityLabel(ref)}" (${node}) resolves outside the library that places it; not supported yet.`, { asset: refIdentityLabel(ref), node, code: 'identity' });
    }
    edges.push({ from, ref, to });
  };

  /** Resolve `ref` as written in `from` exactly like the loader; read the target once per key. */
  const target = async (from: Doc, ref: RefIdentity, node: string, depth: number): Promise<Doc> => {
    if (deps.signal?.aborted) throw abortError();
    const asked = placementRefOf(ref, from.url);
    const source = deps.sourceOf(asked, from.scope);
    if (!source) {
      throw new ShareBundleError(`Placed asset "${refIdentityLabel(ref)}" could not be found.`, { asset: refIdentityLabel(ref), node, code: 'missing' });
    }
    let doc = byKey.get(source.key);
    if (!doc) {
      if (depth > SHARE_BUNDLE_MAX_DEPTH) throw new ShareBundleError('The placements are nested too deeply.', { node, code: 'depth' });
      if (docs.length > SHARE_BUNDLE_MAX_PLACEMENTS) throw new ShareBundleError(`More than ${SHARE_BUNDLE_MAX_PLACEMENTS} documents.`, { code: 'placements' });
      // A11: the catalog version is fixed BEFORE the bytes are read.
      const pending = documentMeta(source.key, asked, ref, node, deps);
      const read = await deps.read(source, deps.signal);
      if (deps.signal?.aborted) throw abortError();
      const sha = await account(read.bytes);
      if (pending.expectedSha256 && pending.expectedSha256 !== sha) {
        throw new ShareBundleError(`Library part "${pending.meta.name}" (${node}) changed in its catalog while sharing; share again.`, { asset: pending.meta.assetId, node, code: 'catalog-mismatch' });
      }
      doc = { id: `d${docs.length}`, key: source.key, bytes: read.bytes, scope: placedContentScope(asked, source.key, from.scope), url: read.url };
      byKey.set(source.key, doc);
      docs.push(doc);
      meta.set(doc.id, pending.meta);
      deps.onProgress?.(docs.length);
    }
    return doc;
  };

  for (let i = 0; i < docs.length; i++) {
    const from = docs[i];
    const depth = i === 0 ? 0 : 1; // the depth bound itself is checked by countPlacements below
    for (const r of referenceEdgesOf(from.bytes)) {
      if (r.kind === 'placement') {
        const to = await target(from, r.ref, r.node, depth + 1);
        addEdge(from.id, r.ref, to.id, r.node);
        continue;
      }
      // Socket value: looked up from the document that owns the socket (the placed document).
      const owner = await target(from, r.placement!, r.node, depth + 1);
      const tool = await target(owner, r.ref, r.node, depth + 2);
      addEdge(owner.id, r.ref, tool.id, r.node);
    }
  }

  const bytesById = new Map(docs.map(d => [d.id, d.bytes] as const));
  const edge = (from: string, ref: RefIdentity): string | null => edges.find(e => e.from === from && sameRefIdentity(e.ref, ref))?.to ?? null;
  const placements = countPlacements('root', bytesById, edge);
  return {
    root: 'root',
    documents: docs.map(d => ({ id: d.id, bytes: d.bytes, ...meta.get(d.id)! })),
    resolve: edges,
    placements,
  };
}

/** CC-BY family: the creator must be named (F21). */
const needsAttribution = (license: ShareBundleLicense): boolean => /^CC-BY/i.test(license.id);

/** Licence + attribution of a library document from its catalog entry (D9, F21); refuses what may not be shared. */
function libraryMeta(entry: ShareLibraryEntry | null, scope: { providerId: string; sourceId: string }, assetId: string, label: string, node: string): { meta: DocMeta; expectedSha256?: string } {
  if (!entry?.license?.id) {
    throw new ShareBundleError(`Library part "${entry?.name ?? label}" (${node}) has no licence in its catalog and cannot be shared.`, { asset: label, node, code: 'license' });
  }
  if (needsAttribution(entry.license) && !(entry.attribution?.vendor || entry.attribution?.creator)) {
    throw new ShareBundleError(`Library part "${entry.name}" (${node}) is licensed ${entry.license.id} but its catalog names no creator; it cannot be shared.`, { asset: label, node, code: 'attribution' });
  }
  return {
    meta: {
      assetId, name: entry.name, origin: 'library', scope,
      license: { id: entry.license.id, ...(entry.license.name ? { name: entry.license.name } : {}), ...(entry.license.url ? { url: entry.license.url } : {}) },
      ...(entry.attribution ? { attribution: entry.attribution } : {}),
    },
    ...(entry.sha256 ? { expectedSha256: entry.sha256 } : {}),
  };
}

/** A12: the main document as what it really is — a library part keeps its origin and licence duty. */
function rootMeta(input: ShareCollectInput, sha: string, deps: ShareCollectDeps): DocMeta {
  const id = input.rootIdentity;
  if (id?.providerId === LIBRARY_PROVIDER && id.sourceId && id.assetId) {
    const scope = { providerId: id.providerId, sourceId: id.sourceId };
    const { meta, expectedSha256 } = libraryMeta(deps.libraryEntry(id.providerId, id.sourceId, id.assetId), scope, id.assetId, input.rootName, input.rootName);
    if (expectedSha256 && expectedSha256 !== sha) {
      throw new ShareBundleError(`"${meta.name}" changed in its catalog while sharing; share again.`, { asset: id.assetId, code: 'catalog-mismatch' });
    }
    return meta;
  }
  return {
    assetId: id?.assetId || 'root', name: input.rootName, origin: 'project',
    ...(id?.providerId && id.sourceId ? { scope: { providerId: id.providerId, sourceId: id.sourceId } } : {}),
  };
}

/** Origin, scope, name and licence of a collected document (F2, F21; D9: no licence, no share). */
function documentMeta(key: string, asked: PlacementRef, ref: RefIdentity, node: string, deps: ShareCollectDeps): { meta: DocMeta; expectedSha256?: string } {
  const scope = scopeOfAssetKey(key);
  const assetId = ref.kind === 'doc' ? ref.assetId : refIdentityLabel(ref);
  if (scope && scope.providerId === LIBRARY_PROVIDER) {
    const docId = key.slice(key.lastIndexOf(':') + 1);
    return libraryMeta(deps.libraryEntry(scope.providerId, scope.sourceId, docId), scope, docId, assetId, node);
  }
  const named = /^resolved:([^:]+):([^:]*):(.+)$/.exec(key);
  return {
    meta: {
      assetId: named ? named[3] : assetId,
      name: asked.catalogId || refIdentityLabel(ref).split('/').pop() || assetId,
      origin: 'project',
      ...(named && named[1] !== LIBRARY_PROVIDER && named[2] ? { scope: { providerId: named[1], sourceId: named[2] } } : {}),
    },
  };
}

