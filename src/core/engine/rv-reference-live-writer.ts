// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-live-writer.ts — the LIVE writer of reference values (setField from the
 * Inspector, MCP, mechanism authoring, any op) and its F21 unsaved-target check. Split
 * out of rv-reference-writer.ts (plan-2484): only field edits and the planner save need
 * it, never the load path, so it stays outside the eager startup graph; the save-time
 * writer (`storedFormFor`, `writeStoredReferences`) stays in rv-reference-writer.ts.
 */

import type { Object3D } from 'three';
import { fieldReferenceContext, type ReferenceResolutionContext } from './rv-reference-context';
import { visitReferences } from './rv-node-path-rewrite.mjs';
import type { NodeRegistry } from './rv-node-registry';
import { identityIdOf } from './rv-decode-identity';
import { ROOT_OCCURRENCE, fullNodeAddress, getNodeId, parseNodeAddress } from './rv-node-id';
import { SKIPPED_COMPONENTS, documentOccurrenceOfNode, relativeAddress, storedFormFor, storedValueAt, type StoredForm } from './rv-reference-writer';
import { RV_SYNTHETIC_KEY } from './rv-bake-chunk';
import { RV_ORIG_NAME_KEY } from './rv-authored-keys';
import { SAVE_IDENTITY_PROBLEM_CODES, reportProblem } from '../hmi/problems-store';
import { overrideTargetOf } from '../ops/rv-reference-guard';

/**
 * plan-2484 — THE storing document of a field edit on `owner` (contract-node-identity
 * model paragraph + rule 9): inside placed content the edit is an instance override
 * stored on the OUTERMOST placement below `boundary`, so every reference value of it is
 * an address read in that placement's document. `undefined` outside placed content (the
 * owner's own document stores the value). The scene and editor field executors and the
 * struct-list renderer all derive it here, so a row is addressed in the same document
 * the executor reads it in.
 */
export function storingContextFor(
  registry: NodeRegistry,
  owner: Object3D,
  boundary: Object3D | null | undefined,
): ReferenceResolutionContext | undefined {
  const target = overrideTargetOf(owner, boundary ?? null);
  const occurrence = target ? registry.docOccurrenceOf(target.referenceNode) : null;
  return occurrence === null ? undefined : { occurrence };
}

/**
 * `address` (relative to the document occurrence `from`) as an address relative to the
 * document occurrence `to` — pure arithmetic on the occurrence chain, no lookup, so a
 * missing target stays the same orphan by id. `null` when `to` does not contain it.
 */
export function rehomedAddress(address: string, from: string, to: string): string | null {
  const { occurrence, nodeId } = parseNodeAddress(address);
  const absolute = from === ROOT_OCCURRENCE ? occurrence : occurrence ? `${from}/${occurrence}` : from;
  return relativeAddress(to, fullNodeAddress(absolute, nodeId));
}

/**
 * A reference {@link addressedReferenceValue} could not address in the storing document:
 * an address-form one it could not re-address (`rehome`), or - inside placed content - a
 * path that names no node it can address there (`address` then carries that path).
 */
export interface NotRehomedReference { address: string; trail: ReadonlyArray<string | number> }

/**
 * plan-2484 - the node a path INPUT names EXACTLY, whatever document it lives in: its
 * canonical registry path (what `getPathForNode` and MCP callers hand over), else - when
 * `inputRoot` is given - the authored path below it (what the Inspector's reference
 * picker writes: `authoredAssetRelativePath(node, currentModelRoot)`), walked segment by
 * segment with every segment naming exactly ONE child (the inverse of that writer and of
 * its `authoredPathIsAmbiguous` check). Both are exact lookups, never a guess
 * (contract-node-identity rules 1, 4). A target in ANOTHER document of the storing one (a
 * sibling placement, content of a nested placement) needs this: the storing document's
 * scope-relative chain reads neither spelling exactly once the document root was renamed
 * by the loader (`AuxScene_1`) or is unnamed (a `//` segment in every path).
 */
export function exactInputNode(registry: NodeRegistry, path: string, inputRoot: Object3D | null | undefined): Object3D | null {
  const canonical = registry.getNodeExact(path);
  if (canonical && registry.getPathForNode(canonical) === path) return canonical;
  if (!inputRoot) return null;
  let node: Object3D = inputRoot;
  for (const segment of path.split('/')) {
    let hit: Object3D | null = null;
    for (const child of node.children) {
      const ud = child.userData as Record<string, unknown> | undefined;
      if (ud?.[RV_SYNTHETIC_KEY] === true) continue;
      const orig = ud?.[RV_ORIG_NAME_KEY];
      if ((typeof orig === 'string' && orig.length > 0 ? orig : child.name) !== segment) continue;
      if (hit) return null;
      hit = child;
    }
    if (!hit) return null;
    node = hit;
  }
  return node === inputRoot ? null : node;
}

/**
 * {@link exactInputNode}'s node as an address relative to the document occurrence
 * `docOcc`. `null` when the input names no node exactly, the node is synthetic, has no
 * indexed address (a node without an id is left to the ordinary writer, which mints one
 * where it can) or cannot be addressed from `docOcc` - the caller then reads the path
 * through the ordinary writer.
 */
function exactInputForm(registry: NodeRegistry, path: string, docOcc: string, inputRoot: Object3D | null | undefined): StoredForm | null {
  const node = exactInputNode(registry, path, inputRoot);
  if (!node || (node.userData as Record<string, unknown> | undefined)?.[RV_SYNTHETIC_KEY] === true) return null;
  const absolute = registry.getAddressForNode(node);
  const rel = absolute === null ? null : relativeAddress(docOcc, absolute);
  return rel ? { address: rel } : null;
}

/**
 * plan-769 Phase 3b — a LIVE writer's value (setField from the reference field, MCP,
 * mechanism authoring, any op): every ComponentReference in `value` that names a node
 * by an exact lookup becomes `{ type, address, componentType }` relative to `owner`'s
 * document; anything else stays as written (an unresolved path is the user's input, the
 * save keeps or reports it). PATH_FIELDS and NAME fields are left as strings — they are
 * plain string fields in the inspector; the save converts them. Returns `value` itself
 * when nothing changed (a copy otherwise).
 */
export function addressedReferenceValue(
  registry: NodeRegistry,
  owner: Object3D,
  componentType: string,
  fieldName: string,
  value: unknown,
  opts?: {
    context?: ReferenceResolutionContext;
    storingContext?: ReferenceResolutionContext;
    onUnsavedTarget?(t: UnsavedReferenceTarget): void;
    /**
     * plan-2484: the input's ADDRESS-form references are stored in `context` (absent:
     * the owner's own document), not yet in `storingContext` — they are re-addressed
     * into the storing document by {@link rehomedAddress} (never re-resolved, never
     * guessed). One that cannot be is left verbatim and handed to `onNotRehomed`.
     */
    rehome?: boolean;
    onNotRehomed?(r: NotRehomedReference): void;
    /**
     * plan-2484: with a `storingContext` (placed content) a path-form reference that
     * yields no address in the storing document is left verbatim and handed here - the
     * override would otherwise keep a raw path the save never converts (it skips
     * `AssetOverrides`). The caller must then write nothing (contract-node-identity
     * rules 1, 4).
     */
    onNotAddressed?(r: NotRehomedReference): void;
    /** plan-2484: the root the reference picker spells a path input below (`currentModelRoot`). */
    inputRoot?: Object3D | null;
  },
): unknown {
  if (value === null || typeof value !== 'object') return value;
  const bag: Record<string, unknown> = { [componentType]: { [fieldName]: JSON.parse(JSON.stringify(value)) } };
  let changed = false;
  const storing = opts?.storingContext;
  const rehomeFrom = opts?.rehome && storing
    ? (opts.context?.occurrence ?? documentOccurrenceOfNode(registry, owner)) : undefined;
  visitReferences(bag, (r) => {
    if (rehomeFrom !== undefined && r.kind === 'ref' && r.form === 'address' && typeof r.address === 'string') {
      const was = r.address;
      const address = rehomeFrom === null ? null : rehomedAddress(was, rehomeFrom, storing!.occurrence);
      if (address === null) { opts?.onNotRehomed?.({ address: was, trail: [...r.trail] }); return; }
      if (address !== was) { r.set({ ...(r.value as Record<string, unknown>), address }); changed = true; }
      return;
    }
    if (r.kind !== 'ref' || (r.form !== 'path' && !opts?.storingContext) || (r.form === 'path' && r.path.trim() === '')) return;
    const form = (storing && r.form === 'path' ? exactInputForm(registry, r.path, storing.occurrence, opts?.inputRoot) : null)
      ?? storedFormFor(registry, owner, r.value, { componentType: r.refComponentType, exactOnly: true, context: opts?.context ?? opts?.storingContext, storingContext: opts?.storingContext });
    if (!form || !('address' in form)) {
      if (storing && r.form === 'path') opts?.onNotAddressed?.({ address: r.path, trail: [...r.trail] });
      return;
    }
    r.set(storedValueAt(r, form));
    changed = true;
    const unsaved = unsavedTargetOf(registry, owner, form.address, opts?.storingContext ?? opts?.context);
    if (unsaved) opts?.onUnsavedTarget?.(unsaved);
  }, { skipComponent: (key) => SKIPPED_COMPONENTS.has(key) || SKIPPED_COMPONENTS.has(key.replace(/_\d+$/, '')) });
  return changed ? (bag[componentType] as Record<string, unknown>)[fieldName] : value;
}

/**
 * plan-2484 — a WHOLE-VALUE edit of `owner`'s field (a struct list, `IKPath.Path`) built
 * from the value the field holds now: references are addressed in the document that will
 * store the edit ({@link storingContextFor}) — new picks by lookup, the rows it already
 * holds by {@link rehomedAddress} from the document they are stored in now. Outside
 * placed content this is the plain {@link addressedReferenceValue}. `notRehomed` lists
 * the address-form references that could not be re-addressed and the path-form ones
 * that name no node addressable there; a caller must then write nothing
 * (contract-node-identity rules 1, 4).
 */
export function addressedForStoringDocument(
  registry: NodeRegistry,
  owner: Object3D,
  componentType: string,
  fieldName: string,
  value: unknown,
  boundary: Object3D | null | undefined,
): { value: unknown; notRehomed: NotRehomedReference[] } {
  const storingContext = storingContextFor(registry, owner, boundary);
  const notRehomed: NotRehomedReference[] = [];
  if (!storingContext) return { value: addressedReferenceValue(registry, owner, componentType, fieldName, value), notRehomed };
  const addressed = addressedReferenceValue(registry, owner, componentType, fieldName, value, {
    storingContext, context: fieldReferenceContext(owner, componentType, fieldName), rehome: true,
    onNotRehomed: (r) => { notRehomed.push(r); },
    onNotAddressed: (r) => { notRehomed.push(r); },
    inputRoot: boundary,
  });
  return { value: addressed, notRehomed };
}

/**
 * plan-2484 — {@link addressedForStoringDocument} for an MCP / tool write that has no
 * Problems row to show: unchanged outside placed content, re-addressed inside, and an
 * `{error}` (nothing written) when an entry cannot be re-addressed exactly (rule 4).
 */
export function placedWholeValueEdit(
  registry: NodeRegistry, owner: Object3D, componentType: string, fieldName: string, value: unknown,
  boundary: Object3D | null | undefined,
): { value: unknown } | { error: string } {
  if (!storingContextFor(registry, owner, boundary)) return { value };
  const r = addressedForStoringDocument(registry, owner, componentType, fieldName, value, boundary);
  if (r.notRehomed.length === 0) return { value: r.value };
  return { error: `${componentType}.${fieldName} holds ${r.notRehomed.map(n => `"${n.address}"`).join(', ')}, which cannot be `
    + 'addressed in the document that stores this override of placed content. Nothing was changed. Repair the '
    + 'reference in the placed asset and retry.' };
}

/**
 * plan-2484 — a field edit of placed content was REFUSED: `written` (a path, or an address
 * that cannot be re-addressed) names no node the document storing the override can address
 * (contract-node-identity rules 1, 4 — never stored as a raw path). Reports the Problems
 * entry and returns the message the refused op rejects with. Lives here (lazy) and not in
 * the eager problems store.
 */
export function reportReferenceNotAddressed(m: { nodePath: string; componentType: string; fieldName: string; written: string[] }): string {
  const list = m.written.map(w => `"${w}"`).join(', ');
  const detail = `${m.componentType}.${m.fieldName} on "${m.nodePath}" was set to ${list}, which names no node that can be `
    + 'addressed in the document that stores this override of placed content. The edit was not written; pick the target again.';
  reportProblem({
    id: `${SAVE_IDENTITY_PROBLEM_CODES.notRehomed}:${m.nodePath}:${m.componentType}.${m.fieldName}`,
    severity: 'error', code: SAVE_IDENTITY_PROBLEM_CODES.notRehomed, nodePath: m.nodePath,
    title: `Reference not addressed: ${m.written[0] ?? ''}`,
    detail,
  });
  return detail;
}

/** F21: a reference into ANOTHER document whose target id exists in no file yet. */
export interface UnsavedReferenceTarget {
  /** The relative address just written. */
  address: string;
  /** The target node (in a placement / frame of another document). */
  target: Object3D;
  /** The reference node whose document holds the target (the one to save first). */
  documentRoot: Object3D | null;
}

/** UUIDv4 — the id format of a node minted in the web (seeded file ids are UUIDv5). */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * plan-769 F21 — does `address` (relative to `owner`'s document) name a node of ANOTHER
 * document whose id only lives in this session (a runtime UUIDv4, no `NodeId` from a
 * file)? Then the reference resolves now, but not after a reload — until that document
 * is saved with the id. `null` when the target is in the owner's own document or its
 * id came from a file.
 */
export function unsavedTargetOf(registry: NodeRegistry, owner: Object3D, address: string, context?: ReferenceResolutionContext): UnsavedReferenceTarget | null {
  if (parseNodeAddress(address).occurrence === '') return null;
  const r = context ? registry.readStoredRef(owner, { address }, { context }) : registry.readStoredRef(owner, { address });
  if (r.status !== 'resolved') return null;
  const target = r.node;
  if (getNodeId(target)) return null;
  const id = identityIdOf(target);
  if (!id || !UUID_V4.test(id)) return null;
  let documentRoot: Object3D | null = null;
  for (let n: Object3D | null = target.parent; n; n = n.parent) if (registry.isReferenceNode(n)) { documentRoot = n; break; }
  return { address, target, documentRoot };
}
