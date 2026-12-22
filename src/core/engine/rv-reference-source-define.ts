// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Builder of an {@link ExclusiveReferenceSource} (plan-2812). Kept apart from the
 * engine's type module so it never joins the startup graph: only the lazy code
 * that builds a source (a feature, a test) imports it.
 */
import type { ExclusiveReferenceSource, ExclusiveScope } from './rv-reference-source';

/** What a source author supplies; {@link defineExclusiveReferenceSource} adds the reverse lookups. */
export type ExclusiveReferenceSourceSpec = Pick<ExclusiveReferenceSource,
  'token' | 'rootDocumentId' | 'lookup' | 'bytes' | 'keyFor' | 'scopeFor' | 'urlFor'> & { documentIds: readonly string[] };

/**
 * Build a source from its forward functions. `documentIds` is the closed set of
 * documents it can answer with; `documentOfScope` / `scopeOfKey` are their exact
 * inverses (no prefix parsing, no guess). Throws when two documents share a key or a scope.
 */
export function defineExclusiveReferenceSource(spec: ExclusiveReferenceSourceSpec): ExclusiveReferenceSource {
  const byScope = new Map<string, string>();
  const byKey = new Map<string, string>();
  const slot = (s: ExclusiveScope): string => `${s.providerId}\u0000${s.sourceId}`;
  const ids = new Set([spec.rootDocumentId, ...spec.documentIds]);
  for (const id of ids) {
    const scope = slot(spec.scopeFor(id));
    const key = spec.keyFor(id);
    if (byScope.has(scope) || byKey.has(key)) throw new Error(`Exclusive reference source: documents share a key or scope (${id}).`);
    byScope.set(scope, id);
    byKey.set(key, id);
  }
  return {
    exclusive: true,
    token: spec.token,
    rootDocumentId: spec.rootDocumentId,
    // An answer outside the closed set is no answer (missing), never an unknown document.
    lookup: (ref, from) => { const to = spec.lookup(ref, from); return to !== null && ids.has(to) ? to : null; },
    bytes: (id) => spec.bytes(id),
    keyFor: (id) => spec.keyFor(id),
    scopeFor: (id) => spec.scopeFor(id),
    urlFor: (id) => spec.urlFor(id),
    documentOfScope: (scope) => (scope ? byScope.get(slot(scope)) ?? null : spec.rootDocumentId),
    scopeOfKey: (key) => { const id = byKey.get(key); return id === undefined ? null : spec.scopeFor(id); },
  };
}
