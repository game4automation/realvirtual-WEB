// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-share-bundle.ts — the share package (plan-2810 P1, container V1).
 *
 * A model with placements is shared as ONE container GLB: every saved document
 * the model needs (the main document and each referenced document, recursively)
 * lies UNCHANGED as its own bufferView, once per distinct bytes (sha256). The
 * container's JSON carries only the manifest in `asset.extras.realvirtual.shareBundle`
 * and has no scene — it is never handed to Three.js. The receiver checks it here
 * (closed schema, every hash recomputed, edges equal the real references) and then
 * loads the main document through the generic exclusive reference source
 * (plan-2812): every reference is answered by the package alone.
 *
 * Bytes and LOGICAL documents are separate (SOL #3): two byte-equal documents of
 * two libraries are one file and two documents, each with its own scope, origin
 * and licence. Edges run between logical document ids (SOL-3 #4).
 *
 * Which document a reference is looked up FROM is the loader's rule, shared, not
 * copied: an authored reference resolves in the document that writes it; a
 * reference value in a socket override resolves in the document that OWNS the
 * socket (the placed content), exactly as `PlacementInstancer.referenceScopeOf`
 * does today (plan-2813 changes both together). See {@link referenceEdgesOf}.
 *
 * Lazy: imported only by the share dialog and the `?glb=` share boot.
 */
import { isReleased } from '../rv-release-gate';
import { hashShareBytes, stampedBlob, type ShareParts } from './rv-share-blob';
import { sha256 } from '../engine/rv-sha256';
import { parseGlbChunks, rebuildGlbWithJson } from '../persistence/rv-glb-chunks';
import { getAssetOverrides, getAssetReference, getDeferredPlacement } from '../engine/rv-asset-reference';
import type { PlacementRef } from '../engine/rv-placement-instancer';
import type { ExclusiveReferenceSource } from '../engine/rv-reference-source';
import { defineExclusiveReferenceSource } from '../engine/rv-reference-source-define';
import { getNodeId } from '../engine/rv-node-id';
import type { Object3D } from 'three';

export const SHARE_BUNDLE_GENERATOR = 'realvirtual-share-bundle';
export const SHARE_BUNDLE_VERSION = 1;
/** Same bound as the runtime (`MAX_PLACEMENTS_PER_LOAD`, SOL #18). */
export const SHARE_BUNDLE_MAX_PLACEMENTS = 5000;
/** Recursion bound of the collector and the receiver check (the runtime's reference depth). */
export const SHARE_BUNDLE_MAX_DEPTH = 16;
/** Opaque, never fetched base of package documents (relative paths stay verbatim). */
export const SHARE_PACKAGE_SCHEME = 'rvpkg:';
/** Scope provider of package documents — named by the share code, never by the core. */
export const SHARE_PACKAGE_PROVIDER = 'share-package';

/** The written identity of a reference (SOL-3 #4): a document id, a path or a url. */
export type RefIdentity =
  | { kind: 'doc'; assetId: string; providerId?: string; sourceId?: string }
  | { kind: 'path'; path: string }
  | { kind: 'url'; url: string };

export interface ShareBundleLicense { id: string; name?: string; url?: string }
export interface ShareBundleAttribution { creator?: string; vendor?: string; sourceUrl?: string; licenseUrl?: string; changes?: string }

export interface ShareBundleDocument {
  /** Logical id, unique in the package; never contains `:` or `~`. */
  id: string;
  /** sha256 of the document's bytes (a `files[].sha256`). */
  file: string;
  /** Where the document lived for the author (documents-projects 4) — display and provenance only. */
  scope?: { providerId: string; sourceId: string };
  assetId: string;
  /** Display only (node-identity 13). */
  name: string;
  origin: 'project' | 'library';
  /** Required for `origin: 'library'` (D9, F21). */
  license?: ShareBundleLicense;
  attribution?: ShareBundleAttribution;
  /** Other document ids the author's catalog resolved to THIS document (renamed documents); edge identity check (A8). */
  aliases?: string[];
}

export interface ShareBundleEdge { from: string; ref: RefIdentity; to: string }

/** Share stamp of a package (SOL R2 #12): here, never in the main document (its bytes stay signed). */
export interface ShareBundleMeta { name?: string; mode?: string; level?: string; generator: string }

export interface ShareBundleManifest {
  version: 1;
  root: string;
  shareMeta: ShareBundleMeta;
  files: { sha256: string; bufferView: number; byteLength: number }[];
  documents: ShareBundleDocument[];
  resolve: ShareBundleEdge[];
  placements: number;
}

/** A refusal with the asset and the placement node it concerns (F3); never a half package. */
export class ShareBundleError extends Error {
  constructor(message: string, readonly detail: { asset?: string; node?: string; code: string }) {
    super(message);
    this.name = 'ShareBundleError';
  }
}

// ─── Reference scan (shared by the collector and the receiver check) ────

type JsonNode = { name?: string; extras?: Record<string, unknown> };

/** Collapse `.` / `..` and backslashes the way the loader's path resolution does. */
export function normalizeRefPath(path: string): string {
  const leadingSlash = path.startsWith('/');
  const out: string[] = [];
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); else if (!leadingSlash) out.push('..'); continue; }
    out.push(segment);
  }
  return (leadingSlash ? '/' : '') + out.join('/');
}

const hasScheme = (s: string): boolean => /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('//');

/** Identity of a STORED reference value (`AssetReference` as written). */
export function refIdentityOfStored(raw: { assetId?: string; providerId?: string; sourceId?: string; path?: string }): RefIdentity | null {
  if (raw.assetId) return { kind: 'doc', assetId: raw.assetId, ...(raw.providerId ? { providerId: raw.providerId } : {}), ...(raw.sourceId ? { sourceId: raw.sourceId } : {}) };
  if (!raw.path) return null;
  return hasScheme(raw.path) ? { kind: 'url', url: raw.path } : { kind: 'path', path: normalizeRefPath(raw.path) };
}

/** Identity of a reference as the LOADER asks for it (`PlacementRef`, resolved against an opaque base). */
export function refIdentityOfPlacementRef(ref: PlacementRef): RefIdentity | null {
  if (ref.catalogId) return refIdentityOfStored({ assetId: ref.catalogId, providerId: ref.providerId, sourceId: ref.sourceId });
  const raw = (ref.url || ref.glbUrl || '').trim();
  if (!raw) return null;
  // The opaque package base leaves a relative path relative (rv-glb-compose `resolveReferenceUrl`).
  if (raw.startsWith(SHARE_PACKAGE_SCHEME)) return null;
  return refIdentityOfStored({ path: raw });
}

export function sameRefIdentity(a: RefIdentity, b: RefIdentity): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'doc' && b.kind === 'doc') return a.assetId === b.assetId && (a.providerId ?? '') === (b.providerId ?? '') && (a.sourceId ?? '') === (b.sourceId ?? '');
  if (a.kind === 'path' && b.kind === 'path') return a.path === b.path;
  return a.kind === 'url' && b.kind === 'url' && a.url === b.url;
}

export function refIdentityLabel(ref: RefIdentity): string {
  return ref.kind === 'doc' ? ref.assetId : ref.kind === 'path' ? ref.path : ref.url;
}

/** One reference written in a document: a placement, or a socket-override value on a placement. */
export interface DocumentReference {
  ref: RefIdentity;
  /** The placement node (name) the reference belongs to — for messages (F3), never for matching (node-identity 13). */
  node: string;
  /** JSON index of the placement node in its document: the occurrence a socket value belongs to (A10). */
  index: number;
  /** `#<NodeId>` of the placement node, when stamped: what a socket override in the placing document addresses. */
  address?: string;
  /** `placement`: resolves in THIS document. `socket`: resolves in the document the placement places (its owner). */
  kind: 'placement' | 'socket';
  /** For `socket`: the identity of the placement whose target owns the socket. */
  placement?: RefIdentity;
  /** For `socket`: the override address in the placed document (the socket node it replaces). */
  socketAddress?: string;
}

/** A socket emptied by an override (`AssetReference: {}`): places nothing, and its default content is gone (A10). */
export interface EmptiedSocket { index: number; socketAddress: string }

const asObject = (node: JsonNode): Object3D => ({ userData: node?.extras ?? {} }) as unknown as Object3D;

/**
 * Every reference a document writes, with the rule of where it resolves. Throws a
 * {@link ShareBundleError} on what a package can never carry: an embedded or
 * runtime-marked reference, an external buffer/image uri, an override reference
 * the loader would route deeper than one level (not supported by V1) or one in
 * the read-only legacy path bridge.
 */
export function referenceEdgesOf(bytes: ArrayBuffer | Uint8Array, emptied?: EmptiedSocket[]): DocumentReference[] {
  const { json } = parseGlbChunks(bytes);
  const out: DocumentReference[] = [];
  const nodes = (Array.isArray(json.nodes) ? json.nodes : []) as JsonNode[];
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    const source = asObject(node);
    const name = node?.name ?? '?';
    if (getDeferredPlacement(source)) throw new ShareBundleError(`"${name}" carries a runtime placement marker.`, { node: name, code: 'runtime-marker' });
    const reference = getAssetReference(source);
    if (!reference) continue;
    if (reference.embedded === true) throw new ShareBundleError(`"${name}" is an embedded reference; a package carries documents unchanged.`, { node: name, code: 'embedded' });
    const placed = refIdentityOfStored(reference);
    if (!placed) throw new ShareBundleError(`Placed asset "${name}" names no document.`, { node: name, code: 'no-identity' });
    const nodeId = getNodeId(source);
    out.push({ ref: placed, node: name, index, ...(nodeId ? { address: `#${nodeId}` } : {}), kind: 'placement' });
    const overrides = getAssetOverrides(source);
    for (const patch of Object.values(overrides?.legacyByPath ?? {})) {
      if (patch && typeof patch === 'object' && 'AssetReference' in patch) {
        throw new ShareBundleError(`"${name}" stores a socket value in the legacy path form.`, { node: name, code: 'legacy-socket' });
      }
    }
    for (const [address, patch] of Object.entries(overrides?.byAddress ?? {})) {
      const value = (patch as Record<string, unknown>)?.AssetReference;
      if (!value || typeof value !== 'object') continue;
      if (address.split('/').filter(Boolean).length !== 1) {
        throw new ShareBundleError(`"${name}" routes a socket value into nested content (${address}); not supported yet.`, { node: name, code: 'nested-socket' });
      }
      const v = value as { assetId?: string; providerId?: string; sourceId?: string; path?: string; embedded?: boolean };
      if (v.embedded === true) throw new ShareBundleError(`"${name}" holds an embedded socket value.`, { node: name, code: 'embedded' });
      const ref = refIdentityOfStored(v);
      // An emptied socket (`AssetReference: {}` with no id) places nothing — and replaces the default content.
      if (!ref) { emptied?.push({ index, socketAddress: address }); continue; }
      out.push({ ref, node: name, index, kind: 'socket', placement: placed, socketAddress: address });
    }
  }
  // External buffers/images (core glTF and extension uri fields): a package document is self-contained.
  const pending: unknown[] = [json];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'uri' && typeof child === 'string' && !/^data:/i.test(child)) {
        throw new ShareBundleError('A document refers to an external file (buffer or image).', { code: 'external-uri' });
      }
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return out;
}

/**
 * The edges a set of documents NEEDS: every authored reference from its own
 * document, every socket value from the document its placement places. Requires
 * the placement edges to resolve first (the owner of a socket is a target).
 */
export function requiredEdges(
  docs: ReadonlyMap<string, ArrayBuffer | Uint8Array>,
  resolveEdge: (from: string, ref: RefIdentity) => string | null,
): { from: string; ref: RefIdentity; node: string }[] {
  const need: { from: string; ref: RefIdentity; node: string }[] = [];
  for (const [id, bytes] of docs) {
    for (const r of referenceEdgesOf(bytes)) {
      if (r.kind === 'placement') { need.push({ from: id, ref: r.ref, node: r.node }); continue; }
      const owner = resolveEdge(id, r.placement!);
      if (owner === null) continue; // the placement edge itself is reported missing
      need.push({ from: owner, ref: r.ref, node: r.node });
    }
  }
  return need;
}

/**
 * Occurrences the loader will build (placements of placements included, socket values
 * too). A socket value belongs to the placement OCCURRENCE that writes it (its JSON
 * index, never a node name) and REPLACES the socket's default content in the placed
 * document (an emptied socket removes it). Every edge — placement or socket value —
 * passes the same cycle, depth and 5000 check before it is descended (A10).
 */
export function countPlacements(root: string, docs: ReadonlyMap<string, ArrayBuffer | Uint8Array>,
  resolveEdge: (from: string, ref: RefIdentity) => string | null): number {
  const scanned = new Map<string, { refs: DocumentReference[]; emptied: EmptiedSocket[] }>();
  const scan = (id: string): { refs: DocumentReference[]; emptied: EmptiedSocket[] } => {
    let r = scanned.get(id);
    if (!r) { const emptied: EmptiedSocket[] = []; scanned.set(id, r = { refs: referenceEdgesOf(docs.get(id)!, emptied), emptied }); }
    return r;
  };
  let total = 0;
  const enter = (to: string, node: string, depth: number, chain: readonly string[]): void => {
    if (depth > SHARE_BUNDLE_MAX_DEPTH) throw new ShareBundleError('The placements are nested too deeply.', { code: 'depth' });
    if (chain.includes(to)) throw new ShareBundleError(`"${node}" places a document that contains itself.`, { node, code: 'cycle' });
    total++;
    if (total > SHARE_BUNDLE_MAX_PLACEMENTS) throw new ShareBundleError(`More than ${SHARE_BUNDLE_MAX_PLACEMENTS} placements.`, { code: 'placements' });
  };
  /** Walk document `id`; `replaced` = socket addresses its placing occurrence overrides (default content skipped). */
  const walk = (id: string, depth: number, chain: readonly string[], replaced: ReadonlySet<string>): void => {
    const { refs, emptied } = scan(id);
    for (const r of refs) {
      if (r.kind !== 'placement' || (r.address !== undefined && replaced.has(r.address))) continue;
      const to = resolveEdge(id, r.ref);
      if (to === null) continue;
      enter(to, r.node, depth + 1, chain);
      // The socket values of THIS occurrence: they replace the default content of their socket.
      const values = refs.filter(s => s.kind === 'socket' && s.index === r.index);
      const overridden = new Set<string>([
        ...values.map(s => s.socketAddress!),
        ...emptied.filter(e => e.index === r.index).map(e => e.socketAddress),
      ]);
      walk(to, depth + 1, [...chain, to], overridden);
      for (const s of values) {
        const tool = resolveEdge(to, s.ref);
        if (tool === null) continue;
        enter(tool, s.node, depth + 2, [...chain, to]);
        walk(tool, depth + 2, [...chain, to, tool], new Set());
      }
    }
  };
  walk(root, 0, [root], new Set());
  return total;
}

// ─── Container write / read ─────────────────────────────────────────────

const GLB_MAGIC = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const pad4 = (n: number): number => (n + 3) & ~3;

export async function sha256HexOf(bytes: Uint8Array): Promise<string> {
  // Large shares hash incrementally: WebCrypto copies its input, which breaks the author's
  // memory bound (sum of files + 2 chunks). Slower than native, accepted (plan-2810 P3 M1).
  if (isReleased('share.largeEnvelope')) return hashShareBytes(bytes);
  const digest = await sha256(bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export interface ShareBundleInputDocument extends Omit<ShareBundleDocument, 'file'> { bytes: Uint8Array }

/**
 * Write the container (Blob parts: header + JSON chunk + BIN parts; no contiguous
 * full copy is made here). Every distinct byte content becomes one bufferView.
 */
export async function writeShareBundle(input: {
  root: string; shareMeta: ShareBundleMeta; documents: readonly ShareBundleInputDocument[]; resolve: readonly ShareBundleEdge[]; placements: number;
}): Promise<{ parts: Uint8Array[]; byteLength: number; manifest: ShareBundleManifest; json: Record<string, unknown> }> {
  const files: ShareBundleManifest['files'] = [];
  const bins: Uint8Array[] = [];
  const bufferViews: { buffer: 0; byteOffset: number; byteLength: number }[] = [];
  const bySha = new Map<string, number>();
  const documents: ShareBundleDocument[] = [];
  let offset = 0;
  for (const doc of input.documents) {
    const sha = await sha256HexOf(doc.bytes);
    if (!bySha.has(sha)) {
      bySha.set(sha, files.length);
      bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: doc.bytes.byteLength });
      files.push({ sha256: sha, bufferView: files.length, byteLength: doc.bytes.byteLength });
      bins.push(doc.bytes);
      const padded = pad4(doc.bytes.byteLength);
      if (padded > doc.bytes.byteLength) bins.push(new Uint8Array(padded - doc.bytes.byteLength));
      offset += padded;
    }
    const { bytes: _bytes, ...meta } = doc;
    documents.push({ ...meta, file: sha });
  }
  const manifest: ShareBundleManifest = {
    version: SHARE_BUNDLE_VERSION, root: input.root, shareMeta: input.shareMeta, files, documents,
    resolve: input.resolve.map(e => ({ ...e })), placements: input.placements,
  };
  const container = {
    asset: { version: '2.0', generator: SHARE_BUNDLE_GENERATOR, extras: { realvirtual: { shareBundle: manifest } } },
    buffers: [{ byteLength: offset }], bufferViews,
  };
  const json = new TextEncoder().encode(JSON.stringify(container));
  const jsonPadded = pad4(json.byteLength);
  const header = new Uint8Array(20);
  const total = 12 + 8 + jsonPadded + 8 + offset;
  const hv = new DataView(header.buffer);
  hv.setUint32(0, GLB_MAGIC, true); hv.setUint32(4, 2, true); hv.setUint32(8, total, true);
  hv.setUint32(12, jsonPadded, true); hv.setUint32(16, JSON_CHUNK, true);
  const jsonChunk = new Uint8Array(jsonPadded).fill(0x20); jsonChunk.set(json);
  const binHeader = new Uint8Array(8);
  const bv = new DataView(binHeader.buffer);
  bv.setUint32(0, offset, true); bv.setUint32(4, BIN_CHUNK, true);
  return { parts: [header, jsonChunk, binHeader, ...bins], byteLength: total, manifest, json: container };
}

/** Is this GLB a share container? (strict: generator marker and manifest, no scene). */
export function isShareBundle(bytes: ArrayBuffer | Uint8Array): boolean {
  try {
    const { json } = parseGlbChunks(bytes);
    const asset = json.asset as { generator?: unknown; extras?: { realvirtual?: { shareBundle?: unknown } } } | undefined;
    return asset?.generator === SHARE_BUNDLE_GENERATOR && !!asset.extras?.realvirtual?.shareBundle;
  } catch { return false; }
}

const MANIFEST_KEYS = ['version', 'root', 'shareMeta', 'files', 'documents', 'resolve', 'placements'];
const DOC_KEYS = ['id', 'file', 'scope', 'assetId', 'name', 'origin', 'license', 'attribution', 'aliases'];
const SCOPE_KEYS = ['providerId', 'sourceId'];
const LICENSE_KEYS = ['id', 'name', 'url'];
const ATTRIBUTION_KEYS = ['creator', 'vendor', 'sourceUrl', 'licenseUrl', 'changes'];
const META_KEYS = ['name', 'mode', 'level', 'generator'];
const ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

const fail = (message: string, code: string): never => { throw new ShareBundleError(message, { code }); };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[], what: string): void => {
  for (const k of Object.keys(v)) if (!keys.includes(k)) fail(`Unknown field "${k}" in ${what}.`, 'schema');
};

/** A closed sub-object whose fields are all strings (`required` non-empty) — A9. */
function checkStringObject(v: unknown, keys: readonly string[], required: readonly string[], what: string): void {
  if (!isObj(v)) fail(`Malformed ${what}.`, 'schema');
  onlyKeys(v as Record<string, unknown>, keys, what);
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (typeof x !== 'string') fail(`Bad field "${k}" in ${what}.`, 'schema');
  for (const k of required) if (!(v as Record<string, string>)[k]) fail(`Missing "${k}" in ${what}.`, 'schema');
}

/** Is a byte count a non-negative safe integer? */
const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

const sameScope = (a?: { providerId: string; sourceId: string }, b?: { providerId: string; sourceId: string }): boolean =>
  !!a && !!b && a.providerId === b.providerId && a.sourceId === b.sourceId;

/**
 * Does `to` carry the identity `ref` names, written in `from`? (A8) A document reference
 * names its id (or a catalog alias of it); a qualified one also its library; an
 * unqualified one written in a library document resolves in that same library. A
 * path/url reference keeps its scope rule (V1 records no path identity per document).
 */
export function edgeTargetMatches(from: ShareBundleDocument, ref: RefIdentity, to: ShareBundleDocument): boolean {
  if (ref.kind === 'doc') {
    if (to.assetId !== ref.assetId && !(to.aliases ?? []).includes(ref.assetId)) return false;
    if (ref.providerId || ref.sourceId) return to.scope?.providerId === ref.providerId && to.scope?.sourceId === ref.sourceId;
  }
  return from.origin !== 'library' || sameScope(from.scope, to.scope);
}

function checkRefIdentity(ref: unknown): RefIdentity {
  if (!isObj(ref)) return fail('An edge has no reference identity.', 'schema');
  if (ref.kind === 'doc') {
    onlyKeys(ref, ['kind', 'assetId', 'providerId', 'sourceId'], 'a reference');
    if (typeof ref.assetId !== 'string' || !ref.assetId) fail('A reference names no document id.', 'schema');
    for (const k of ['providerId', 'sourceId']) if (ref[k] !== undefined && typeof ref[k] !== 'string') fail('Bad reference qualifier.', 'schema');
  } else if (ref.kind === 'path') {
    onlyKeys(ref, ['kind', 'path'], 'a reference');
    if (typeof ref.path !== 'string' || !ref.path || ref.path !== normalizeRefPath(ref.path)) fail('Bad path reference.', 'schema');
  } else if (ref.kind === 'url') {
    onlyKeys(ref, ['kind', 'url'], 'a reference');
    if (typeof ref.url !== 'string' || !hasScheme(ref.url)) fail('Bad url reference.', 'schema');
  } else fail('Unknown reference kind.', 'schema');
  return ref as unknown as RefIdentity;
}

/** The checked package: manifest, documents by id and their exact bytes (views into the plaintext). */
export interface OpenedShareBundle {
  manifest: ShareBundleManifest;
  /** Verified bytes per logical document (a view; {@link ExclusiveReferenceSource.bytes} copies). */
  documentBytes: ReadonlyMap<string, Uint8Array>;
  documents: ReadonlyMap<string, ShareBundleDocument>;
  edge(from: string, ref: RefIdentity): string | null;
}

/**
 * Check a container before anything loads (2.3, SOL #17, SOL R2 #11) and return
 * its documents. Refuses: unknown version or field, duplicate ids, overlapping or
 * out-of-range bufferViews, a hash that does not recompute, a document without a
 * path from the root or an edge to a missing document, duplicate or contradicting
 * edges, an edge set that differs from the documents' real references, embedded /
 * runtime markers, external uris, more than 5000 placements, a library document
 * without a licence, depth and cycles.
 */
export async function openShareBundle(bytes: ArrayBuffer | Uint8Array): Promise<OpenedShareBundle> {
  const { json, restOffset, bytes: all } = parseGlbChunks(bytes);
  const asset = json.asset as Record<string, unknown> | undefined;
  if (!isObj(asset) || asset.generator !== SHARE_BUNDLE_GENERATOR) fail('Not a share package.', 'schema');
  if ('scenes' in json || 'nodes' in json || 'meshes' in json) fail('A share package carries no scene.', 'schema');
  const m = (asset!.extras as { realvirtual?: { shareBundle?: unknown } } | undefined)?.realvirtual?.shareBundle;
  if (!isObj(m)) return fail('The package has no manifest.', 'schema');
  onlyKeys(m, MANIFEST_KEYS, 'the manifest');
  if (m.version !== SHARE_BUNDLE_VERSION) fail(`Unknown package version ${String(m.version)}.`, 'version');
  if (!isObj(m.shareMeta)) fail('The package has no share stamp.', 'schema');
  checkStringObject(m.shareMeta, META_KEYS, ['generator'], 'the share stamp');
  if (!Array.isArray(m.files) || !Array.isArray(m.documents) || !Array.isArray(m.resolve)) fail('Malformed manifest.', 'schema');
  if (!Number.isInteger(m.placements) || (m.placements as number) < 0) fail('Malformed placement count.', 'schema');
  if ((m.placements as number) > SHARE_BUNDLE_MAX_PLACEMENTS) fail(`More than ${SHARE_BUNDLE_MAX_PLACEMENTS} placements.`, 'placements');

  // BIN chunk and bufferViews.
  const view = new DataView(all.buffer, all.byteOffset, all.byteLength);
  if (restOffset + 8 > all.byteLength) fail('The package has no data.', 'schema');
  const binLength = view.getUint32(restOffset, true);
  if (view.getUint32(restOffset + 4, true) !== BIN_CHUNK || restOffset + 8 + binLength !== all.byteLength) fail('Malformed package data.', 'schema');
  const bin = all.subarray(restOffset + 8, restOffset + 8 + binLength);
  // A9: exactly one buffer, declared with the BIN chunk's real length.
  const buffers = json.buffers as { byteLength?: unknown; uri?: unknown }[] | undefined;
  if (!Array.isArray(buffers) || buffers.length !== 1 || !isObj(buffers[0]) || buffers[0].uri !== undefined || buffers[0].byteLength !== binLength) {
    fail('The package data length does not match its declaration.', 'bounds');
  }
  const bvs = json.bufferViews as { buffer?: number; byteOffset?: number; byteLength?: number }[] | undefined;
  if (!Array.isArray(bvs)) return fail('The package has no file table.', 'schema');
  // A9: every bufferView is exactly one file — no extra, no shared view.
  if (bvs.length !== (m.files as unknown[]).length) fail('The package has data outside its file table.', 'bounds');
  const usedViews = new Set<number>();
  const files = new Map<string, Uint8Array>();
  const ranges: [number, number][] = [];
  for (const f of m.files as unknown[]) {
    if (!isObj(f)) fail('Malformed file entry.', 'schema');
    onlyKeys(f as Record<string, unknown>, ['sha256', 'bufferView', 'byteLength'], 'a file entry');
    const { sha256, bufferView, byteLength } = f as { sha256: unknown; bufferView: unknown; byteLength: unknown };
    if (typeof sha256 !== 'string' || !SHA_RE.test(sha256) || files.has(sha256)) fail('Bad or duplicate file hash.', 'schema');
    if (!isCount(byteLength) || !isCount(bufferView) || usedViews.has(bufferView)) fail('Bad file size or file table entry.', 'bounds');
    usedViews.add(bufferView as number);
    const bvItem = bvs[bufferView as number];
    if (!isObj(bvItem) || bvItem.buffer !== 0 || !isCount(bvItem.byteOffset) || bvItem.byteLength !== byteLength
      || (bvItem.byteOffset as number) + (byteLength as number) > bin.byteLength) {
      fail('A file lies outside the package data.', 'bounds');
    }
    const start = bvItem!.byteOffset as number, end = start + (byteLength as number);
    if (ranges.some(([a, b]) => start < b && a < end)) fail('Two files overlap.', 'bounds');
    ranges.push([start, end]);
    const slice = bin.subarray(start, end);
    if (await sha256HexOf(slice) !== sha256) fail('A file does not match its hash.', 'hash');
    files.set(sha256 as string, slice);
  }

  const documents = new Map<string, ShareBundleDocument>();
  const documentBytes = new Map<string, Uint8Array>();
  for (const d of m.documents as unknown[]) {
    if (!isObj(d)) fail('Malformed document entry.', 'schema');
    onlyKeys(d as Record<string, unknown>, DOC_KEYS, 'a document entry');
    const doc = d as unknown as ShareBundleDocument;
    if (typeof doc.id !== 'string' || !ID_RE.test(doc.id) || documents.has(doc.id)) fail('Bad or duplicate document id.', 'schema');
    if (!files.has(doc.file)) fail(`Document "${doc.id}" has no file.`, 'schema');
    if (doc.origin !== 'project' && doc.origin !== 'library') fail(`Document "${doc.id}" has no origin.`, 'schema');
    if (typeof doc.assetId !== 'string' || typeof doc.name !== 'string') fail(`Document "${doc.id}" is incomplete.`, 'schema');
    if (doc.origin === 'library' && (!isObj(doc.license) || typeof doc.license.id !== 'string' || !doc.license.id)) {
      fail(`Library part "${doc.name}" has no licence.`, 'license');
    }
    // A9: closed, typed sub-objects.
    if (doc.scope !== undefined) checkStringObject(doc.scope, SCOPE_KEYS, SCOPE_KEYS, 'a document scope');
    if (doc.origin === 'library' && doc.scope === undefined) fail(`Library part "${doc.name}" names no library.`, 'schema');
    if (doc.license !== undefined) checkStringObject(doc.license, LICENSE_KEYS, ['id'], 'a licence');
    if (doc.attribution !== undefined) checkStringObject(doc.attribution, ATTRIBUTION_KEYS, [], 'an attribution');
    if (doc.aliases !== undefined && (!Array.isArray(doc.aliases) || doc.aliases.some(a => typeof a !== 'string' || !a))) fail('Bad document aliases.', 'schema');
    documents.set(doc.id, doc);
    documentBytes.set(doc.id, files.get(doc.file)!);
  }
  if (typeof m.root !== 'string' || !documents.has(m.root)) fail('The package has no main document.', 'schema');
  // A9: every file is some document's bytes.
  const usedFiles = new Set([...documents.values()].map(d => d.file));
  for (const sha of files.keys()) if (!usedFiles.has(sha)) fail('The package carries a file no document uses.', 'schema');

  const edges: ShareBundleEdge[] = [];
  for (const e of m.resolve as unknown[]) {
    if (!isObj(e)) fail('Malformed edge.', 'schema');
    onlyKeys(e as Record<string, unknown>, ['from', 'ref', 'to'], 'an edge');
    const { from, to } = e as { from: unknown; to: unknown };
    if (typeof from !== 'string' || !documents.has(from) || typeof to !== 'string' || !documents.has(to)) fail('An edge names a missing document.', 'edges');
    const ref = checkRefIdentity((e as { ref: unknown }).ref);
    if (edges.some(x => x.from === from && sameRefIdentity(x.ref, ref))) fail('Duplicate or contradicting edges.', 'edges');
    // A8: the target is the document the reference names, not just any document of the package.
    if (!edgeTargetMatches(documents.get(from as string)!, ref, documents.get(to as string)!)) {
      fail(`An edge leads "${refIdentityLabel(ref)}" to a different document.`, 'edges');
    }
    edges.push({ from: from as string, ref, to: to as string });
  }
  const edge = (from: string, ref: RefIdentity): string | null => edges.find(e => e.from === from && sameRefIdentity(e.ref, ref))?.to ?? null;

  // The edge set equals the real references (no missing, no extra edge), reachable from the root only.
  const need = requiredEdges(documentBytes, edge);
  for (const n of need) {
    if (edge(n.from, n.ref) === null) fail(`Placed asset "${refIdentityLabel(n.ref)}" (${n.node}) is not in the package.`, 'edges');
  }
  for (const e of edges) {
    if (!need.some(n => n.from === e.from && sameRefIdentity(n.ref, e.ref))) fail('The package lists an edge no document needs.', 'edges');
  }
  const reached = new Set<string>([m.root as string]);
  for (let grew = true; grew;) {
    grew = false;
    for (const e of edges) if (reached.has(e.from) && !reached.has(e.to)) { reached.add(e.to); grew = true; }
  }
  for (const id of documents.keys()) if (!reached.has(id)) fail(`Document "${id}" is not used by the model.`, 'edges');
  const placements = countPlacements(m.root as string, documentBytes, edge);
  if (placements !== m.placements) fail('The placement count does not match the documents.', 'placements');

  return { manifest: m as unknown as ShareBundleManifest, documentBytes, documents, edge };
}

/** Scope a package document's own references resolve in (named here, never in the core). */
export function packageScopeOf(token: string, documentId: string): { providerId: string; sourceId: string } {
  return { providerId: SHARE_PACKAGE_PROVIDER, sourceId: `${token}~${documentId}` };
}

/** The exclusive reference source of one opened package (plan-2812 seam). */
export function shareBundleSource(opened: OpenedShareBundle, token: string): ExclusiveReferenceSource {
  if (!ID_RE.test(token)) throw new Error('Bad package token.');
  return defineExclusiveReferenceSource({
    token,
    rootDocumentId: opened.manifest.root,
    documentIds: [...opened.documents.keys()],
    lookup: (ref, from) => {
      const identity = refIdentityOfPlacementRef(ref);
      return identity ? opened.edge(from, identity) : null;
    },
    // A fresh owned copy per call: the signature check transfers its buffer to a worker.
    bytes: (id) => {
      const view = opened.documentBytes.get(id);
      if (!view) throw new Error(`"${id}" is not part of the shared package.`);
      return view.slice().buffer as ArrayBuffer;
    },
    keyFor: (id) => `resolved:${SHARE_PACKAGE_PROVIDER}:${token}~${id}:${id}`,
    scopeFor: (id) => packageScopeOf(token, id),
    urlFor: (id) => `${SHARE_PACKAGE_SCHEME}${token}~${id}`,
  });
}

/**
 * The ONE stamp of a package share (SOL R2 #12): name, receiver mode and level go
 * into the container's `shareMeta`; the documents inside stay byte-identical (a
 * signed main document keeps its signature). Only the container JSON is rewritten.
 */
export function stampShareBundleMeta(bytes: ArrayBuffer | Uint8Array, meta: { name?: string; mode?: string; level?: string }, generator: string): ArrayBuffer {
  const chunks = parseGlbChunks(bytes);
  stampManifest(chunks.json, meta, generator);
  return rebuildGlbWithJson(chunks).buffer as ArrayBuffer;
}

export function stampShareBundleBlob(input: ShareParts | ArrayBuffer, meta: Parameters<typeof stampShareBundleMeta>[1], generator: string): Blob {
  const parts = input instanceof ArrayBuffer ? parseGlbChunks(input) : input;
  stampManifest(parts.json, meta, generator);
  return stampedBlob(parts.json, 'tail' in parts ? parts.tail : parts.bytes.subarray(parts.restOffset));
}

function stampManifest(json: Record<string, unknown>, meta: Parameters<typeof stampShareBundleMeta>[1], generator: string) {
  const asset = json.asset as { extras?: { realvirtual?: { shareBundle?: ShareBundleManifest } } } | undefined;
  const manifest = asset?.extras?.realvirtual?.shareBundle;
  if (!manifest) throw new Error('Not a share package.');
  manifest.shareMeta = {
    generator,
    ...(meta.name ? { name: meta.name } : {}),
    ...(meta.mode ? { mode: meta.mode } : {}),
    ...(meta.level ? { level: meta.level } : {}),
  };
}
