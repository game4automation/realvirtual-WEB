// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Hierarchy expand memory (LOP #900): the scene tree keeps its open branches
 * and its scroll position across a scene REBUILD.
 *
 * The tree's own expand set is keyed on Object3D uuids (plan-754), and a uuid
 * lives exactly as long as its object. Entering or leaving the Editor, or going
 * into a LayoutObject's document and back, builds new objects for the same
 * nodes, so every open branch collapsed. This module keeps a second key per
 * open row and re-opens the rows of a rebuilt tree whose key was open before.
 *
 * Key = the node's name chain from the model root (`@model/A/B[1]/C`, `[i]`
 * for the i-th of same-named siblings). NOT NodeIds: a Unity export carries ids
 * only after the Editor has migrated it in memory, so the same node has no id
 * in the first HMI load and one after an Editor visit — a key mixing the two
 * never matches.
 *
 * Contract node-identity rules 1, 4 and 13: the memory is TRANSIENT UI state.
 * It lives in module memory for the page session only — never in localStorage,
 * a project or a document — and it resolves no reference: it only compares the
 * keys of rows already on screen to decide whether to open them. A rename only
 * means that branch opens collapsed once.
 *
 * Rows are reconciled as they appear on screen: a row seen for the FIRST time
 * (a new object) is opened when its stable key is remembered; a row seen before
 * reports the user's current choice (open or closed) back into the memory. So a
 * user's collapse is never undone, and branches hidden under a collapsed
 * ancestor keep their remembered state.
 */

import type { Object3D } from 'three';
import { isChunkFoldRow, isRowExpanded, type SceneTreeNode } from './hierarchy-rows';
import type { TreeNode } from './hierarchy-utils';

/** Documents remembered at most per page session (least recently used dropped first). */
const MAX_SCOPES = 24;
/** Scope used when the viewer names no document (blob/data URL, no model). */
export const DEFAULT_EXPAND_SCOPE = 'default';

/**
 * The stable key of `object`: its occurrence chain below `modelRoot`
 * (`@model/<seg>/<seg>…`), `@model` for the model root itself, or null for a
 * node outside the model.
 *
 * Outside is deliberately not remembered: while a document reloads, its new
 * rows are on screen a moment BEFORE the viewer names the new model root, and
 * a key taken then would mark the row as seen under a wrong key — it would
 * never be re-opened. The scene root is opened by default anyway.
 */
export function stableExpandKey(object: Object3D, modelRoot: Object3D | null): string | null {
  if (!modelRoot) return null;
  if (object === modelRoot) return '@model';
  const segments: string[] = [];
  for (let node: Object3D | null = object; node; node = node.parent) {
    if (node === modelRoot) return `@model/${segments.reverse().join('/')}`;
    segments.push(nameSegment(node));
  }
  return null;
}

/** `name`, or `name[i]` for the i-th (i ≥ 1) of several siblings with that name. */
function nameSegment(node: Object3D): string {
  const siblings = node.parent?.children;
  if (!siblings) return node.name;
  let index = 0;
  for (const s of siblings) {
    if (s === node) break;
    if (s.name === node.name) index++;
  }
  return index > 0 ? `${node.name}[${index}]` : node.name;
}

/** One expandable row as the memory sees it. */
export interface ExpandRowView {
  /** The key the tree's expand set uses for this row (uuid, or a fold key). */
  readonly expandKey: string;
  /** The row's stable key ({@link stableExpandKey}, plus a suffix for fold rows). */
  readonly stableKey: string;
  /** Is the row open in the tree right now? */
  readonly expanded: boolean;
}

/** Stable-key memory of open rows for one document (scope). */
export class HierarchyExpandMemory {
  private readonly _open = new Set<string>();
  private readonly _seen = new Set<string>();

  /** Remembered open stable keys (for tests). */
  get openKeys(): ReadonlySet<string> { return this._open; }

  /**
   * Compare the rows on screen with the memory. Returns the expand keys the
   * tree must open (rows seen for the first time whose stable key was open
   * before). Rows already seen write their current state into the memory.
   */
  reconcile(rows: readonly ExpandRowView[]): string[] {
    const toOpen: string[] = [];
    for (const row of rows) {
      if (!this._seen.has(row.expandKey)) {
        this._seen.add(row.expandKey);
        if (row.expanded) this._remember(row.stableKey, true);
        else if (this._open.has(row.stableKey)) toOpen.push(row.expandKey);
        continue;
      }
      this._remember(row.stableKey, row.expanded);
    }
    return toOpen;
  }

  private _remember(stableKey: string, open: boolean): void {
    if (open) this._open.add(stableKey); else this._open.delete(stableKey);
  }
}

// ─── Session store (one memory per document, page lifetime, LRU-capped) ───

const memoryByScope = new Map<string, HierarchyExpandMemory>();

/**
 * The memory of one document for this page session. Held in module memory
 * only — never persisted (no localStorage, no project, no document): a name
 * chain is not an identity and must not outlive the session (see the header).
 */
export function expandMemoryFor(scope: string): HierarchyExpandMemory {
  let memory = memoryByScope.get(scope);
  if (memory) memoryByScope.delete(scope); // re-insert: most recently used last
  else memory = new HierarchyExpandMemory();
  memoryByScope.set(scope, memory);
  while (memoryByScope.size > MAX_SCOPES) memoryByScope.delete(memoryByScope.keys().next().value!);
  return memory;
}

// ─── Scroll position (session only, one value per document) ──────────────

const scrollByScope = new Map<string, number>();

/** Remember the tree's scroll offset for a document. */
export function rememberTreeScroll(scope: string, scrollTop: number): void {
  scrollByScope.set(scope, scrollTop);
}

/** The remembered scroll offset of a document, if any. */
export function recallTreeScroll(scope: string): number | undefined {
  return scrollByScope.get(scope);
}

// ─── Adapter: the tree's visible rows → memory views ─────────────────────

/**
 * The expandable rows among `rows` as {@link ExpandRowView}s. Fold rows (baked
 * geometry) take their boundary's stable key plus `#baked`; rows without
 * children are skipped (nothing to open).
 */
export function expandRowViews(
  rows: readonly { readonly node: TreeNode }[],
  expanded: ReadonlySet<string>,
  modelRoot: Object3D | null,
): ExpandRowView[] {
  const views: ExpandRowView[] = [];
  for (const { node } of rows) {
    if (isChunkFoldRow(node)) {
      const key = stableExpandKey(node.boundary, modelRoot);
      if (key) views.push({ expandKey: node.expandKey, stableKey: `${key}#baked`, expanded: expanded.has(node.expandKey) });
      continue;
    }
    const object = (node as Partial<SceneTreeNode>).object;
    if (!object || !node.hasChildren) continue;
    const key = stableExpandKey(object, modelRoot);
    if (key) views.push({ expandKey: object.uuid, stableKey: key, expanded: isRowExpanded(node as SceneTreeNode, expanded) });
  }
  return views;
}
