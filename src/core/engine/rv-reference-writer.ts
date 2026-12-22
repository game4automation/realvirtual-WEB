// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-writer — THE writer of stored references (plan-769 Phase 3, F1/F6/F17).
 *
 * Everything a file stores names a node by ADDRESS (`#<id>`, `<p>#<id>`, `<p>/<b>#<id>`,
 * relative to the document that holds the reference — plan § 2.3), never by path. This
 * module turns what a reader of the live scene sees ({@link NodeRegistry.readStoredRef})
 * into that stored form:
 *
 *  - a reference that resolves → `{ address }` relative to the referrer's document;
 *  - a reference its file judged unresolved → `{ unresolvedPath, reason }` (D7, kept,
 *    never guessed), an address whose target is gone stays that address (an orphan by id);
 *  - a path the web wrote this session (`legacy`) → the exact / alias / space lookup in the
 *    referrer's scope first (what Phase 2's copies write), then {@link NodeRegistry.findNodeForUser}
 *    (runtime → authored → legacy Three spelling); a guessed hit stays unresolved
 *    verbatim and is reported as `reference-unresolved` (plan-2648 D13/D16);
 *  - a target without a persistent id gets one (F17): in the export the id its clone is
 *    written with (`idOf`, the live tree stays untouched), elsewhere {@link ensureNodeId}.
 *
 * The positions are the ones {@link visitReferences} knows: every `ComponentReference`
 * at any depth, every declared path field ({@link PATH_FIELDS}) and every declared NAME
 * field (`Source.ThisObjectAsMU`: its target's address replaces the name — an empty name
 * means "the owner itself" and stays). Not written here: the override KEYS of
 * `AssetOverrides` (relative to another asset — Phase 4).
 *
 * {@link ensureUniqueNodeIds} is the save half of F2: every exported node carries its id
 * under `realvirtual.NodeId` (seeded `_rvNodeId` promoted, a missing one minted, a
 * duplicate re-minted with `node-id-duplicate-reminted`).
 */

import { fieldReferenceContext, referenceContextOf, type ReferenceResolutionContext } from './rv-reference-context';
import type { Object3D } from 'three';
import {
  storedReferenceForm,
  visitReferences,
  type StoredUnresolvedReason,
  type VisitedReference,
} from './rv-node-path-rewrite.mjs';
import { NodeRegistry } from './rv-node-registry';
import { identityIdOf, ensureRuntimeIdentity, getDecodeIdentity } from './rv-decode-identity';
import { seedNodeId } from './rv-node-id-seed.mjs';
import { ADDRESS_SEPARATOR, ROOT_OCCURRENCE, fullNodeAddress, getNodeId, parseNodeAddress, setNodeId } from './rv-node-id';
import { RV_ORIG_NAME_KEY, RV_SEEDED_NODE_ID_KEY } from './rv-authored-keys';
import { RV_SYNTHETIC_KEY } from './rv-bake-chunk';
import { referenceTargetForWrite, SAVE_REFUSAL_REASON } from './rv-reference-write-target';
export { referenceTargetForWrite, type WriteTarget, type WriteVia } from './rv-reference-write-target';

/**
 * F17: the node's persistent id — its identity, else a fresh UUIDv4 minted as its
 * runtime identity and indexed in its document (so the reference written now resolves
 * in this session too). `null` when the node lies in no registered document.
 */
export function ensureNodeId(registry: NodeRegistry, node: Object3D): string {
  const occ = documentOccurrenceOfNode(registry, node);
  const id = ensureRuntimeIdentity(node);
  if (occ !== null && registry.getAddressForNode(node) === null) registry.registerNodeId(node, occ);
  return id;
}

/**
 * The occurrence of the document `node` belongs to: its own address, else the nearest
 * registered ancestor's ({@link NodeRegistry.docOccurrenceOf}); the root of the main
 * document counts even before it has an id of its own.
 */
export function documentOccurrenceOfNode(registry: NodeRegistry, node: Object3D): string | null {
  const occ = registry.docOccurrenceOf(node);
  if (occ !== null) return occ;
  // No indexed ancestor: the main document still holds the node when its root does.
  const root = registry.rootOfOccurrence(ROOT_OCCURRENCE);
  for (let n: Object3D | null = node; n; n = n.parent) {
    if (n === root) return ROOT_OCCURRENCE;
    // Content of a reference node is another file — never the main document's.
    if (n !== node && registry.isReferenceNode(n)) return null;
  }
  return null;
}

/**
 * `absolute` (`<occ>#<id>`) relative to the document occurrence `docOcc` (§ 2.3): the
 * same occurrence → `#<id>`; an occurrence below it → `<rest>#<id>`. `null` when the
 * target lies outside the referrer's document (not expressible relative to it).
 */
export function relativeAddress(docOcc: string, absolute: string): string | null {
  const { occurrence, nodeId } = parseNodeAddress(absolute);
  if (occurrence === docOcc) return `${ADDRESS_SEPARATOR}${nodeId}`;
  if (docOcc === ROOT_OCCURRENCE) return `${occurrence}${ADDRESS_SEPARATOR}${nodeId}`;
  if (occurrence.startsWith(`${docOcc}/`)) return `${occurrence.slice(docOcc.length + 1)}${ADDRESS_SEPARATOR}${nodeId}`;
  return null;
}

/** The stored form of one reference: an address, or a kept path with its reason. */
export type StoredForm =
  | { address: string }
  | { unresolvedPath: string; reason: StoredUnresolvedReason };

/** Options of {@link storedFormFor}. */
export interface StoredFormOptions {
  /** Where the input value is stored; omitted for ordinary references. */
  context?: ReferenceResolutionContext;
  /** Where the emitted address will be stored (an instance override). */
  storingContext?: ReferenceResolutionContext;
  componentType?: string;
  /** `'name'` for a NAME field (`Source.ThisObjectAsMU`): read by its owner's rule. */
  kind?: 'path' | 'name';
  /**
   * Is a target of the referrer's OWN document part of what is written? (the export
   * drops runtime helpers; a reference to one would name a node the file lacks).
   */
  survives?(target: Object3D): boolean;
  /** Legacy callback, retained for callers; guessed targets are never written. */
  onGuess?(target: Object3D, path: string, stage: string | undefined): void;
  /** A non-empty slot kept unresolved, including its non-persisted save diagnostic. */
  onUnresolved?(reason: StoredUnresolvedReason, saveRefusedReason?: string): void;
  /**
   * The id a target WITHOUT an indexed id is written with. The export passes the id of
   * the target's clone (the file's id, live tree untouched); default: {@link ensureNodeId}.
   */
  idOf?(target: Object3D): string | null;
  /** Exact lookups only for a path written this session — never `findNodeForUser`'s guess. */
  exactOnly?: boolean;
}

/**
 * THE writer: the stored form of `value` (a raw reference / path-field leaf / path) of
 * `referrer`. `null` = no reference at this position (an empty value) — leave it.
 */
export function storedFormFor(
  registry: NodeRegistry,
  referrer: Object3D,
  value: unknown,
  opts?: StoredFormOptions,
): StoredForm | null {
  const form = storedReferenceForm(value);
  if (!form) return null;
  if (form.form === 'path' && form.path.trim() === '') return null;
  const written = form.form === 'path' ? form.path : form.form === 'unresolved' ? form.unresolvedPath : form.address;
  const keep = (reason: StoredUnresolvedReason, path?: string, saveRefusedReason?: string): StoredForm => {
    if (form.form === 'address') return { address: form.address };
    opts?.onUnresolved?.(reason, saveRefusedReason);
    return { unresolvedPath: path ?? written, reason };
  };
  if (form.form === 'unresolved') return keep(form.reason, form.unresolvedPath);

  const context = opts?.context ?? referenceContextOf(referrer, value);
  const docOcc = opts?.storingContext?.occurrence ?? context?.occurrence ?? documentOccurrenceOfNode(registry, referrer);
  if (docOcc === null) return keep('missing');
  const target = referenceTargetForWrite(registry, referrer, value, {
    context, componentType: opts?.componentType, kind: opts?.kind, ...(opts?.exactOnly ? { exactOnly: true } : {}),
  });
  if (target.status === 'pending') {
    const rel = relativeAddress(docOcc, target.address);
    return rel ? { address: rel } : keep('missing');
  }
  if (target.status === 'unresolved') {
    // An address whose target is gone stays the address (an orphan BY ID — an undo
    // brings the node back under the same id); a path keeps its written spelling.
    return keep(target.reason, target.path, target.saveRefusedReason ?? SAVE_REFUSAL_REASON);
  }
  const node = target.node;
  if ((node.userData as Record<string, unknown> | undefined)?.[RV_SYNTHETIC_KEY] === true) return keep('synthetic-target');
  let absolute = target.address ?? registry.getAddressForNode(node);
  if (absolute === null) {
    // F17: a target without an indexed id — the caller's id for it (the export: the id
    // its clone is written with), else a minted one (`ensureNodeId`).
    const occ = documentOccurrenceOfNode(registry, node);
    const id = opts?.idOf ? opts.idOf(node) : (occ !== null ? ensureNodeId(registry, node) : null);
    absolute = occ !== null && id ? fullNodeAddress(occ, id) : null;
  }
  if (absolute === null) return keep('missing');
  // A node of the referrer's own document that the file does not contain (a runtime
  // helper the export drops) cannot be addressed by the file.
  if (parseNodeAddress(absolute).occurrence === docOcc && opts?.survives && !opts.survives(node)) {
    return keep('missing');
  }
  const rel = relativeAddress(docOcc, absolute);
  return rel ? { address: rel } : keep('missing');
}

/**
 * The value written in place of `value` at a reference position: a ComponentReference
 * keeps its `type` / `componentType` / `componentIndex` and drops `path`; a path-field
 * leaf (string or record) becomes the stored record itself.
 */
export function storedValueAt(position: Pick<VisitedReference, 'kind' | 'value'>, form: StoredForm): unknown {
  if (position.kind !== 'ref') return { ...form };
  const v = position.value as Record<string, unknown>;
  const out: Record<string, unknown> = { type: 'ComponentReference', ...form };
  if (typeof v.componentType === 'string') out.componentType = v.componentType;
  if (typeof v.componentIndex === 'number' && 'address' in form) out.componentIndex = v.componentIndex;
  return out;
}

/** What one {@link writeStoredReferences} pass did. */
export interface ReferenceWriteReport {
  references: number;
  addresses: number;
  unresolved: number;
  guessed: Array<{ referrer: Object3D; componentType: string; field: string; path: string; target: Object3D; stage?: string }>;
  /** Complete unresolved slots. Optional for existing report initializers. */
  refused?: ReferenceWriteRefusal[];
}

export interface ReferenceWriteRefusal {
  referrer: Object3D;
  componentType: string;
  field: string;
  index?: number;
  subPath?: string;
  writtenPath: string;
  targetComponentType?: string;
  reason: StoredUnresolvedReason;
  saveRefusedReason?: string;
}

/** Same slot spelling as the audit: top-level array index, then nested segments. */
function referenceSlot(r: VisitedReference): { index?: number; subPath?: string } {
  let rest: ReadonlyArray<string | number> = r.record ? [...r.trail, 'path'] : r.trail;
  const out: { index?: number; subPath?: string } = {};
  if (typeof rest[0] === 'number') { out.index = rest[0]; rest = rest.slice(1); }
  let sub = '';
  for (const s of rest) sub += typeof s === 'number' ? `[${s}]` : (sub === '' ? s : `.${s}`);
  if (sub) out.subPath = sub;
  return out;
}

/** Component records whose content is relative to ANOTHER asset (override keys — Phase 4). */
export const SKIPPED_COMPONENTS: ReadonlySet<string> = new Set(['AssetOverrides']);

/**
 * Rewrite every stored reference of `extras` (one node's `realvirtual` bag, IN PLACE —
 * the caller owns it: an export clone) into its stored form. `referrer` is the LIVE node
 * the extras belong to (whose document the references are relative to).
 */
export function writeStoredReferences(
  registry: NodeRegistry,
  referrer: Object3D,
  extras: Record<string, unknown>,
  report: ReferenceWriteReport,
  opts?: Pick<StoredFormOptions, 'survives' | 'idOf'>,
): void {
  visitReferences(extras, (r) => {
    // `r.value`: the ComponentReference, the path-field leaf (string / record), or the
    // name of a NAME field (its target's address is written in its place).
    const form = storedFormFor(registry, referrer, r.value, {
      context: fieldReferenceContext(referrer, r.componentKey, r.field),
      componentType: r.refComponentType,
      ...(r.kind === 'name' ? { kind: 'name' as const } : {}),
      survives: opts?.survives,
      ...(opts?.idOf ? { idOf: opts.idOf } : {}),
      onUnresolved: (reason, saveRefusedReason) => {
        (report.refused ??= []).push({
          referrer, componentType: r.componentKey, field: r.field, ...referenceSlot(r),
          writtenPath: r.form === 'unresolved' ? r.unresolvedPath ?? r.path : r.path,
          ...(r.refComponentType ? { targetComponentType: r.refComponentType } : {}),
          reason, ...(saveRefusedReason ? { saveRefusedReason } : {}),
        });
      },
    });
    if (!form) return;
    report.references++;
    if ('address' in form) report.addresses++; else report.unresolved++;
    r.set(storedValueAt(r, form));
  }, { skipComponent: (key) => SKIPPED_COMPONENTS.has(key) || SKIPPED_COMPONENTS.has(key.replace(/_\d+$/, '')) });
}

// ─── Ids on save ──────────────────────────────────────────────────────

/** One re-minted duplicate of {@link ensureUniqueNodeIds}. */
export interface RemintedDuplicate {
  /** The id two (or more) exported nodes carried. */
  id: string;
  /** The new id the later node is written with. */
  reminted: string;
  /** The live node behind the re-minted clone node (the clone node when unknown). */
  node: Object3D;
}

/** What {@link ensureUniqueNodeIds} did. */
export interface NodeIdReport {
  nodes: number;
  promoted: number;
  minted: number;
  reminted: RemintedDuplicate[];
}

/**
 * The save half of F2: every node of the EXPORT clone `clone` carries a unique
 * `realvirtual.NodeId` — its identity (an authored id stays, a seeded `_rvNodeId` is
 * promoted), a missing one is minted, a duplicate (every node of one id but the one the
 * address index holds — stored references to that id resolve to it — else the first in
 * preorder) is re-minted.
 *
 * Only the CLONE is written: the export never mutates the live tree. Minted and
 * re-minted ids are therefore DETERMINISTIC (UUIDv5 of the node's name path in the clone,
 * resp. of the duplicated id and its rank, ` n` retry like the seed) — two saves of
 * one session write the same file, and the reload persists exactly those ids. A node an
 * op created carries its id already (Phase 2); what is minted here is a node nothing
 * gave an identity (a hand-built tree, a runtime node that survived the prune).
 * Synthetic bake objects get no id (they never reach an editor export).
 */
export function ensureUniqueNodeIds(
  clone: Object3D,
  liveOf: (cloneNode: Object3D) => Object3D | undefined,
  registry: NodeRegistry | null,
): NodeIdReport {
  const report: NodeIdReport = { nodes: 0, promoted: 0, minted: 0, reminted: [] };
  const isSynthetic = (n: Object3D): boolean => (n.userData as Record<string, unknown>)[RV_SYNTHETIC_KEY] === true;
  // Pass 1 — who KEEPS a duplicated id, and every id that is taken.
  const keeper = new Map<string, Object3D>();
  const taken = new Set<string>();
  clone.traverse((node) => {
    if (isSynthetic(node)) return;
    const id = identityIdOf(node);
    if (!id) return;
    taken.add(id);
    if (!keeper.has(id)) { keeper.set(id, node); return; }
    const live = liveOf(node);
    const own = live && registry ? registry.getAddressForNode(live) : null;
    if (own !== null && parseNodeAddress(own).nodeId === id) keeper.set(id, node);
  });
  const fresh = (base: string): string => {
    let id = seedNodeId(base);
    for (let n = 1; taken.has(id); n++) id = seedNodeId(`${base} ${n}`);
    taken.add(id);
    return id;
  };
  const rank = new Map<string, number>();
  const visit = (node: Object3D, path: string): void => {
    if (isSynthetic(node)) return;
    report.nodes++;
    const ud = node.userData as Record<string, unknown>;
    let id = identityIdOf(node);
    if (id && keeper.get(id) !== node) {
      const k = (rank.get(id) ?? 0) + 1;
      rank.set(id, k);
      const next = fresh(` reminted ${id} ${k}`);
      report.reminted.push({ id, reminted: next, node: liveOf(node) ?? node });
      id = next;
    } else if (!id) {
      id = fresh(` minted ${path}`);
      report.minted++;
    } else if (!getNodeId(node)) {
      report.promoted++;
    }
    setNodeId(node, id);
    delete ud[RV_SEEDED_NODE_ID_KEY];
    for (const c of node.children) visit(c, `${path}/${c.name}`);
  };
  visit(clone, '');
  return report;
}

// ─── The document registry of an unregistered tree ─────────────────────

/**
 * A registry for a tree the live viewer does not hold (an export of a hand-built or
 * detached tree): every node under its registry path, the authored aliases of loader
 * renames, the root as the reference scope, the document under occurrence `''` with the
 * tree's decode identity (when it came from a decode). The SAME reader then judges its
 * references — no second implementation.
 */
export function documentRegistryFor(root: Object3D): NodeRegistry {
  const reg = new NodeRegistry();
  root.traverse((node) => {
    const path = NodeRegistry.computeNodePath(node);
    if (node !== root || path !== '') reg.registerNode(path, node);
    const orig = (node.userData as Record<string, unknown>)[RV_ORIG_NAME_KEY];
    if (typeof orig === 'string' && orig.length > 0 && orig !== node.name && node !== root) {
      const parentPath = node.parent ? NodeRegistry.computeNodePath(node.parent) : '';
      reg.registerAlias(parentPath ? `${parentPath}/${orig}` : orig, node);
    }
  });
  reg.registerScopeNames(root, [root.name, (root.userData as Record<string, unknown>)[RV_ORIG_NAME_KEY] as string | undefined]);
  reg.registerDocument(root, ROOT_OCCURRENCE, getDecodeIdentity(root));
  return reg;
}

/** The registry that holds `root` as a document: `registry` when it does, else a fresh one. */
export function registryForDocument(root: Object3D, registry: NodeRegistry | null | undefined): NodeRegistry {
  if (registry && registry.docOccurrenceOf(root) !== null) return registry;
  return documentRegistryFor(root);
}
