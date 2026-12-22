// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-integrate-map.ts — the address map of an integration, there and back,
 * on texts only (plan-2492 § 2.3 / 2.5, Gate round 2 rules 4a, 6, 10).
 *
 * PURE: imports `integratedNodeId` (rv-reference-integrate-ids.ts) and the address
 * parser of `rv-node-id.ts` (`parseNodeAddress`, `occurrenceSegments`; that module
 * pulls `three` as a TYPE only). No scene, no viewer, no registry.
 *
 * ## What is mapped
 * Addresses INTO the placement `p`, as the document sees them:
 *  - `<p>#<id>` -> `#integratedNodeId(p, id)` except for a merged root, where
 *    `<p>#<root>` -> `#p` and `#p` stays `#p`. A neutral wrapper carrying the file scene
 *    id merges. An id-less wrapper contributes no mapping. In either case the transformed
 *    part below it gets `#integratedNodeId(p, part)`.
 *  - one level (inner references stay references): `<p>/<b>#<id>` -> `<b'>#<id>` with
 *    `b' = integratedNodeId(p, b)`; deeper `<p>/<b>/<c>#<id>` -> `<b'>/<c>#<id>`.
 *  - in full: `<p>/<b>#<id>` -> `#integratedNodeId(b', id)`; the root rule applies per level
 *    (`<p>/<b>#<innerRoot>` -> `#b'`).
 * The inverse runs over the CARRIED source id lists, never over the current library
 * (node-identity rule 4: nothing is guessed — an address that cannot be mapped comes
 * back unchanged with a reason).
 *
 * ## Normalisation (documented, not a guess)
 * For a merged root, `<p>#<root>` and `#p` are the same node (the index lists the root as a forward
 * entry on the reference node). Both map to `#p`; the inverse writes `#p`. Likewise,
 * in full, `<p>/<b>#<innerRoot>` and `<p>#<b>` both map to `#b'`; the inverse writes `<p>#<b>`.
 */
import { integratedNodeId } from './rv-reference-integrate-ids';
import { ADDRESS_SEPARATOR, occurrenceSegments, parseNodeAddress } from './rv-node-id';

/** An integrated part INSIDE the content (rule 10): a root and the source list of its own earlier integration. */
export interface IntegratedInnerPart {
  /** The inner root node id as it stands in the part's file. */
  rootSourceId: string;
  /** The source ids of that inner integration (its carried `IntegratedSources` list). */
  innerSourceIds: string[];
  /** The carried root id already coincides with rootSourceId; it is not a separate derived node. */
  mergedRootSourceId?: string;
  /** Integrated parts inside that inner content, again. */
  integratedInner?: IntegratedInnerPart[];
}

/** One level of content: the library part (or the content of an inner reference that is integrated in full). */
export interface IntegrateLevel {
  /** The id of the content root in its file. */
  contentRootSourceId: string;
  /** True when the source root id maps to the placement id, including a seeded neutral wrapper. */
  rootMergesWithPlacement: boolean;
  /** Every node id of this level's content, the root included. */
  sourceIds: string[];
  /**
   * Inner REFERENCE nodes of this level (keys = their source ids). Every inner reference node of
   * this level MUST be listed, also for one level: an address through an unlisted node is refused
   * (`nested-level-unknown`, node-identity rule 4). A level value = the inner content, used when
   * integrating in full; `null` = it stays a reference (always the value for one level).
   */
  inner?: Record<string, IntegrateLevel | null>;
  /** Already integrated content inside this level (rule 10). */
  integratedInner?: IntegratedInnerPart[];
}

/** An integration as the map sees it. */
export interface IntegrateContext {
  /** The id `p` of the reference node. */
  placementId: string;
  /** true = integrate inner references too. */
  recursive: boolean;
  content: IntegrateLevel;
}

export type UnresolvedReason =
  | 'outside-placement' | 'unknown-source-id' | 'nested-level-unknown' | 'unknown-derived-id';

/** The result of a mapping: the address, plus the reason when it was returned UNCHANGED because it cannot be mapped. */
export interface MapResult { address: string; unresolved?: UnresolvedReason }

// ─── id plan ────────────────────────────────────────────────────────────

/**
 * Source id -> derived id for ONE level below `rootId`. The root coincides with `rootId` when
 * the level says so; already integrated inner parts are re-derived from their NEW inner root
 * (rule 10), never from `(rootId, oldDerivedId)`.
 */
export function deriveLevelIds(rootId: string, level: IntegrateLevel): Map<string, string> {
  const map = new Map<string, string>();
  for (const sid of level.sourceIds) {
    map.set(sid, sid === level.contentRootSourceId && level.rootMergesWithPlacement
      ? rootId : integratedNodeId(rootId, sid));
  }
  const apply = (parts: readonly IntegratedInnerPart[] | undefined): void => {
    for (const part of parts ?? []) {
      const newRoot = map.get(part.rootSourceId);
      if (newRoot === undefined) continue;
      for (const x of part.innerSourceIds) {
        if (x === part.mergedRootSourceId) continue;
        const oldId = integratedNodeId(part.rootSourceId, x);
        if (map.has(oldId)) map.set(oldId, integratedNodeId(newRoot, x));
      }
      apply(part.integratedInner);
    }
  };
  apply(level.integratedInner);
  return map;
}

// ─── forward ────────────────────────────────────────────────────────────

/** The forward map of one integration. */
export interface ForwardMap {
  /** An address into the placement, seen from the document. */
  map(address: string): MapResult;
  /** The three content-relative short forms (`#<id>`, `<inner>#<id>`): a change of form, not of prefix. */
  contentRelative(address: string): MapResult;
}

export function buildForwardMap(ctx: IntegrateContext): ForwardMap {
  const p = ctx.placementId;
  // One id table per (level, root id): the derivation (one hash per source id) never reruns per address.
  const tables = new Map<IntegrateLevel, Map<string, Map<string, string>>>();
  const tableOf = (rootId: string, level: IntegrateLevel): Map<string, string> => {
    let perRoot = tables.get(level);
    if (!perRoot) { perRoot = new Map(); tables.set(level, perRoot); }
    let ids = perRoot.get(rootId);
    if (!ids) { ids = deriveLevelIds(rootId, level); perRoot.set(rootId, ids); }
    return ids;
  };

  const map = (address: string): MapResult => {
    const { occurrence, nodeId } = parseNodeAddress(address);
    const segs = occurrenceSegments(occurrence);
    const fail = (unresolved: UnresolvedReason): MapResult => ({ address, unresolved });
    if (segs.length === 0) return nodeId === p ? { address: `${ADDRESS_SEPARATOR}${p}` } : fail('outside-placement');
    if (segs[0] !== p) return fail('outside-placement');

    let level = ctx.content;
    let rootId = p;
    let rest = segs.slice(1);
    for (;;) {
      const ids = tableOf(rootId, level);
      if (rest.length === 0) {
        const derived = ids.get(nodeId);
        return derived === undefined ? fail('unknown-source-id') : { address: `${ADDRESS_SEPARATOR}${derived}` };
      }
      const b = rest[0];
      const bPrime = ids.get(b);
      if (bPrime === undefined) return fail('unknown-source-id');
      // Node-identity rule 4: `b` must be a LISTED inner reference node, else the address is not valid.
      if (!level.inner || !Object.prototype.hasOwnProperty.call(level.inner, b)) return fail('nested-level-unknown');
      const inner = ctx.recursive ? level.inner[b] : null;
      if (inner === null) return { address: `${[bPrime, ...rest.slice(1)].join('/')}${ADDRESS_SEPARATOR}${nodeId}` };
      level = inner;
      rootId = bPrime;
      rest = rest.slice(1);
    }
  };

  const contentRelative = (address: string): MapResult => {
    const { occurrence, nodeId } = parseNodeAddress(address);
    return map(`${occurrence ? `${p}/${occurrence}` : p}${ADDRESS_SEPARATOR}${nodeId}`);
  };
  return { map, contentRelative };
}

/** Content-relative short form -> document address. */
export function mapContentRelative(address: string, ctx: IntegrateContext): MapResult {
  return buildForwardMap(ctx).contentRelative(address);
}

// ─── inverse ────────────────────────────────────────────────────────────

/** The inverse map of one integration, computed from the carried source id lists. */
export interface InverseMap {
  /** The ORIGINAL address (as before the integration) of an address of the integrated document. */
  originalOf(address: string): MapResult;
}

export function buildInverseMap(ctx: IntegrateContext): InverseMap {
  const p = ctx.placementId;
  const byDerived = new Map<string, string>([[p, `${ADDRESS_SEPARATOR}${p}`]]);
  /** derived id of an inner reference that stays a reference -> its chain of source ids below `p`. */
  const refChain = new Map<string, string[]>();

  const walk = (level: IntegrateLevel, rootId: string, chain: string[]): void => {
    const ids = deriveLevelIds(rootId, level);
    const occ = [p, ...chain].join('/');
    for (const [src, derived] of ids) {
      if (src === level.contentRootSourceId && level.rootMergesWithPlacement) {
        byDerived.set(derived, chain.length === 0
          ? `${ADDRESS_SEPARATOR}${p}`
          : `${[p, ...chain.slice(0, -1)].join('/')}${ADDRESS_SEPARATOR}${chain[chain.length - 1]}`);
      } else {
        byDerived.set(derived, `${occ}${ADDRESS_SEPARATOR}${src}`);
      }
    }
    for (const [b, inner] of Object.entries(level.inner ?? {})) {
      const bPrime = ids.get(b);
      if (bPrime === undefined) continue;
      if (ctx.recursive && inner) walk(inner, bPrime, [...chain, b]);
      else refChain.set(bPrime, [...chain, b]);
    }
  };
  walk(ctx.content, p, []);

  const originalOf = (address: string): MapResult => {
    const { occurrence, nodeId } = parseNodeAddress(address);
    const segs = occurrenceSegments(occurrence);
    if (segs.length === 0) {
      const original = byDerived.get(nodeId);
      return original === undefined ? { address, unresolved: 'unknown-derived-id' } : { address: original };
    }
    const chain = refChain.get(segs[0]);
    if (!chain) return { address, unresolved: 'unknown-derived-id' };
    return { address: `${[p, ...chain, ...segs.slice(1)].join('/')}${ADDRESS_SEPARATOR}${nodeId}` };
  };
  return { originalOf };
}

/** The source-file spelling used by a fresh integration's fingerprints. */
export function integrationSourceAddress(ctx: IntegrateContext): (address: string) => string {
  const inverse = buildInverseMap(ctx);
  return address => {
    const back = inverse.originalOf(address);
    if (back.unresolved) return address;
    const a = back.address;
    if (a === `#${ctx.placementId}`) return ctx.content.rootMergesWithPlacement ? `#${ctx.content.contentRootSourceId}` : address;
    return a.startsWith(`${ctx.placementId}#`) ? a.slice(ctx.placementId.length)
      : a.startsWith(`${ctx.placementId}/`) ? a.slice(ctx.placementId.length + 1) : a;
  };
}

// ─── classification ─────────────────────────────────────────────────────

export type NodeClass = 'integrated' | 'added-later' | 'removed' | 'gone-in-library';

/** The verdict on one node and/or one source id. */
export interface ClassifiedNode {
  kind: NodeClass;
  /** The id of the node under the root (absent for `removed`). */
  nodeId?: string;
  /** The source id (absent for `added-later`). */
  sourceId?: string;
  /** Does a node for this source id exist under the root? (`gone-in-library` can be either.) */
  nodePresent?: boolean;
}

export interface ClassifyInput {
  placementId: string;
  contentRootSourceId: string;
  rootMergesWithPlacement: boolean;
  /** The CARRIED source id list of the integrated state. */
  sourceIds: string[];
  integratedInner?: IntegratedInnerPart[];
  /** Ids of the nodes now under the integrated root (the root itself included). */
  nodeIds: string[];
  /** Ids of the newest library version; without it no `gone-in-library` is reported. */
  currentLibraryIds?: string[];
}

/**
 * `integrated` (source id and node), `removed` (source id without node), `added-later` (node of
 * no source id), `gone-in-library` (source id no longer in the library; takes precedence over
 * `integrated` / `removed`, `nodePresent` tells whether the node still exists). Never guesses:
 * a node that matches a source id is never `added-later`.
 */
export function classify(input: ClassifyInput): ClassifiedNode[] {
  const ids = deriveLevelIds(input.placementId, {
    contentRootSourceId: input.contentRootSourceId,
    rootMergesWithPlacement: input.rootMergesWithPlacement,
    sourceIds: input.sourceIds,
    integratedInner: input.integratedInner,
  });
  const nodes = new Set(input.nodeIds);
  const library = input.currentLibraryIds ? new Set(input.currentLibraryIds) : null;
  const matched = new Set<string>();
  const out: ClassifiedNode[] = [];
  for (const sid of input.sourceIds) {
    const derived = ids.get(sid) as string;
    const present = nodes.has(derived);
    if (present) matched.add(derived);
    const gone = library !== null && !library.has(sid);
    const entry: ClassifiedNode = { kind: gone ? 'gone-in-library' : present ? 'integrated' : 'removed', sourceId: sid, nodePresent: present };
    if (present) entry.nodeId = derived;
    out.push(entry);
  }
  for (const nodeId of input.nodeIds) if (!matched.has(nodeId)) out.push({ kind: 'added-later', nodeId });
  return out;
}

// ─── copy ───────────────────────────────────────────────────────────────

const STRING_TOKEN = /"(?:[^"\\]|\\.)*"/g;

/**
 * The ONE place that may change an archive (Gate round 2 rule 6): when a placement `fromId` is copied
 * as `toId`, the addresses in the archive text that point INTO it (`<from>#id`, `<from>/b#id`, `#<from>`)
 * follow the copy; addresses to anything else and all other text stay byte for byte. Only
 * the matching string tokens are re-serialised. An integration may additionally map document
 * values outside the occurrence through `mapOutside`; target keys always belong to the source.
 */
export function remapBindingForCopy(
  bindingText: string, fromId: string, toId: string,
  mapOutside?: (address: string) => string,
): string {
  if (fromId === toId && !mapOutside) return bindingText;
  return bindingText.replace(STRING_TOKEN, (token, offset: number, text: string) => {
    // Override target keys belong to the REFERENCED file, not the file holding this archive.
    // Its bare ids may equal fromId (node-identity 5); that is never a reference to this root.
    if (/^\s*:/.test(text.slice(offset + token.length))) return token;
    let value: unknown;
    try { value = JSON.parse(token); } catch { return token; }
    if (typeof value !== 'string' || !value.includes(ADDRESS_SEPARATOR)) return token;
    const { occurrence, nodeId } = parseNodeAddress(value);
    const segs = occurrenceSegments(occurrence);
    const outside = (): string => {
      const next = mapOutside?.(value as string);
      return next !== undefined && next !== value ? JSON.stringify(next) : token;
    };
    if (segs.length === 0) {
      return value.startsWith(ADDRESS_SEPARATOR) && nodeId === fromId ? JSON.stringify(`${ADDRESS_SEPARATOR}${toId}`) : outside();
    }
    if (segs[0] !== fromId) return outside();
    return JSON.stringify(`${[toId, ...segs.slice(1)].join('/')}${ADDRESS_SEPARATOR}${nodeId}`);
  });
}
