// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-source.ts — the load-bound EXCLUSIVE reference source (plan-2812,
 * contract-plugins Rule 10 seam "exclusive reference source per open").
 *
 * A load may bring one source that answers EVERY reference of the document it
 * opens: placements, nested placements, socket overrides, variants, placements
 * switched on later, the preview instancer, the geometry refetch after a
 * signature-worker failure and `reloadModel`. While it is armed nothing else is
 * asked — no library registry, no project store, no blob cache, no fetch.
 *
 * Rules (node-identity 4 / 8, documents-projects 4):
 *  - `lookup` returns `null` → the reference is MISSING, never a fallback.
 *  - the source names keys and scopes (`keyFor` / `scopeFor`); core invents no
 *    provider of its own and knows nothing about who built the source.
 *  - the binding lives for ONE logical open (`documentOpenId`): a placement job
 *    captures the armed binding when it is queued and keeps it; a job whose
 *    binding expired (another document was opened) is abandoned, never
 *    resolved through the ordinary resolver.
 *
 * Startup cost: this module is TYPES only (the engine imports it with
 * `import type`, bundle-eager ratchet). A source is built with
 * `defineExclusiveReferenceSource` (`rv-reference-source-define.ts`, imported by the
 * lazy code that builds a source), which keeps the reverse lookups in one place.
 *
 * Without a source every path is byte- and call-identical to before.
 */
import type { DocumentScope } from '../library/library-origin';
import type { PlacementRef } from './rv-placement-instancer';

/** A non-null document scope. */
export type ExclusiveScope = { providerId: string; sourceId: string };

/** One load's exclusive source of every reference — see the module doc. */
export interface ExclusiveReferenceSource {
  readonly exclusive: true;
  /** Identity of the source (part of its keys, so nothing hits a foreign cache entry). */
  readonly token: string;
  /** Logical document id of the main document. */
  readonly rootDocumentId: string;
  /** Synchronous: the document that answers `ref` as written in document `fromDocumentId`, or null (= missing). */
  lookup(ref: PlacementRef, fromDocumentId: string): string | null;
  /** A FRESH, owned copy of a document's bytes per call (transferable to the signature worker). */
  bytes(documentId: string): ArrayBuffer;
  /** Cache / chain key of a document — unique per (source, document), never a bare content hash. */
  keyFor(documentId: string): string;
  /** Scope the references written IN a document resolve in (a scope only this source names). */
  scopeFor(documentId: string): ExclusiveScope;
  /** Non-fetchable identity url of a document (base of relative paths; never fetched). */
  urlFor(documentId: string): string;
  /** The document a scope names; `null` scope = the main document; a foreign scope → null (missing). */
  documentOfScope(scope: DocumentScope): string | null;
  /** Scope of the document a key from {@link keyFor} names (its content's scope), or null for any other key. */
  scopeOfKey(key: string): ExclusiveScope | null;
}

/** A source armed for one logical open; a placement job keeps it as its capture. */
export interface ArmedReferenceSource {
  readonly source: ExclusiveReferenceSource;
  /** The open it belongs to; `undefined` = pinned (a preview host without opens of its own). */
  readonly openId: number | undefined;
}
