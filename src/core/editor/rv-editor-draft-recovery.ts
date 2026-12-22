// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-editor-draft-recovery — what the editor offers back after a crash.
 *
 * ## Why this exists as its own module
 *
 * plan-703 Phase 2 moved the draft WRITER onto a per-frame keyspace
 * (`rv-document-drafts`, one slot per stack frame, project-namespaced key) and
 * Phase 4 bound `AssetDocument` to it. The reader lagged behind in the single
 * legacy slot `drafts/current`, so this module was introduced to read BOTH and
 * lose nothing whichever one had written.
 *
 * Since plan-710 Phase 2 there is only one writer and only one keyspace: the
 * legacy slot is retired (its leftovers are discarded, not migrated — user
 * decision, §2.3), so what is left here is the part that never was about two
 * vocabularies — WHICH stack to offer, and what the offer has to admit it
 * cannot yet restore. Its choice rules are pure over the record type — no
 * React — and testable without storage. The read-only inventory added in
 * plan-2640 is the I/O entry point; it never mutates the records it enumerates.
 *
 * ## Why the root has to be SEARCHED rather than computed
 *
 * A frame key is `<projectId>:<rootDocumentId>:<occurrence>`, and
 * `rootDocumentId` is the *document instance* id — freshly random on every
 * `new AssetDocument`. At the moment the editor opens there is no document yet,
 * so its key cannot be computed; the leftovers have to be enumerated and the
 * root picked out of them. {@link chooseRecoveryRoot} is that pick, and its rule
 * is "the most recently written stack wins", because that is the session the
 * user was actually in when the tab went away.
 *
 * ## Intermediate frames are not drafts
 *
 * {@link planStackRecovery} reports `cleanAncestors` — occurrence chains a
 * recovered frame descends *from* that carry no draft of their own, because the
 * user only passed through them. A restore built on "one draft per level" would
 * skip those silently. {@link describeStackRecovery} keeps them in the offer's
 * own summary so the UI cannot omit what it was never told about.
 */

import type { AssetDraft } from './rv-asset-draft-storage';
import type { RvDocumentDraft, RvStackRecoveryPlan } from '../ops/rv-document-drafts';
import type { RvOp } from '../ops/rv-unified-ops';
import { unknownOpKinds, isLiveSessionDraft, peekAllDocumentDrafts, type RvDraftFrameKey } from '../ops/rv-document-drafts';

/**
 * Which keyspace a recovered draft came out of.
 *
 * One variant since plan-710 Phase 2 — the legacy slot is no longer read, and
 * plan-711 did not add a second keyspace: a shared document's record lives in
 * these same `frames`, under an identity-derived key, and is simply not the
 * editor's to offer ({@link assetDraftOfFrame} refuses it). Kept as a named
 * type because "where did this come from" is the question a genuinely second
 * store would re-open.
 */
export type EditorDraftSource = 'frame';

export interface EditorDraftChoice {
  draft: AssetDraft;
  source: EditorDraftSource;
  /**
   * The frames of the stack this draft is the ROOT of. Bottom first, root
   * included.
   */
  stack: RvDocumentDraft[];
  /** Occurrence chains in that stack with no draft — descended through, never edited. */
  cleanAncestors: string[];
}

// ─── Record conversion ──────────────────────────────────────────────────

/**
 * A per-frame record in the shape the editor's open path already speaks.
 *
 * Returns null for a base the editor cannot open — today that is exactly
 * `sceneGlbSlot`, the scene lineage's baked-bytes draft, which names a slot in
 * the scene-GLB store rather than an asset the editor can load. Refusing it here
 * is what keeps the editor from opening a scene draft as an asset; the scene
 * store remains its owner.
 *
 * The ops are carried over VERBATIM. Until plan-710 each one was pushed through
 * `downcastToAssetOp` and a rejected op dropped — a loop that existed only
 * because the frame keyspace and the editor's draft spoke two vocabularies. They
 * speak one now, so there is nothing left to convert and nothing left to drop.
 */
export function assetDraftOfFrame(record: RvDocumentDraft): AssetDraft | null {
  const base = record.shell.base;
  if (base.kind === 'sceneGlbSlot') return null;
  // …and a slot-addressed DOCUMENT for the same reason stated differently: the
  // editor cannot LOAD one from bytes (`_loadBase` has no branch for it,
  // deliberately — such a document enters the editor by being BOUND).
  //
  // Since plan-711 Phase 4 such records DO exist: a shared document writes its
  // op draft under an identity-derived frame key, in this same keyspace. It is
  // the SCENE's record — `SceneStore` recovers it on open and drops it when the
  // document is clean — and the refusal here is what keeps the editor from
  // offering somebody else's truth as an asset to open.
  //
  // plan-716 §2.6 narrows the test from a KIND to `path === ''`, which is the
  // same set: the collapse folded the former `projectDocument`/`libraryGlb`
  // into this kind, and those the editor has always been able to open. Testing
  // the kind alone here would start refusing every library asset's draft.
  if (base.kind === 'document' && !base.path) return null;

  return {
    shell: {
      id: record.shell.id,
      name: record.shell.name,
      base,
      createdAt: record.shell.createdAt,
    },
    ops: [...record.ops],
    savedAt: record.savedAt,
  };
}

/** Can the editor open this record's root at all? The one gate, asked twice. */
function canEditorOpen(record: RvDocumentDraft): boolean {
  return assetDraftOfFrame(record) !== null;
}

// ─── Choosing which stack to offer ──────────────────────────────────────

export interface RecoveryRoot {
  projectId: string | null;
  rootDocumentId: string;
}

/**
 * Which root document's stack to offer back, out of everything left behind.
 *
 * Scoped to `projectId` first: a leftover from another project is that
 * project's business, and offering it here would reopen the wrong document —
 * the very confusion the namespaced key was introduced to prevent.
 *
 * Among readable roots, the stack with the newest `savedAt` wins. Unreadable
 * roots remain available for reporting, after every readable root. Newest rather
 * than deepest: depth says how far the user had descended, `savedAt` says which
 * session was live, and after a crash it is the live session that has to come
 * back.
 */
export function chooseRecoveryRoot(
  drafts: readonly RvDocumentDraft[],
  projectId: string | null,
  libraryProjectIds: readonly string[] = [],
  preferredRoot?: RecoveryRoot | null,
): RecoveryRoot | null {
  const firstFrames = new Map<string, RvDocumentDraft>();
  const keyOf = (d: RvDocumentDraft) => JSON.stringify([d.frame.projectId ?? null, d.frame.rootDocumentId]);
  for (const d of drafts) {
    const first = firstFrames.get(keyOf(d));
    if (!first || d.depth < first.depth) firstFrames.set(keyOf(d), d);
  }
  const readableRoots = new Set([...firstFrames]
    .filter(([, first]) => unknownOpKinds(first.ops).length === 0).map(([key]) => key));
  const readable = (d: RvDocumentDraft) => readableRoots.has(keyOf(d));
  let best: RvDocumentDraft | null = null;
  for (const d of drafts) {
    if (preferredRoot && ((d.frame.projectId ?? null) !== (preferredRoot.projectId ?? null)
      || d.frame.rootDocumentId !== preferredRoot.rootDocumentId)) continue;
    if ((d.frame.projectId ?? null) !== (projectId ?? null) && !isLibraryDraftOf(d, libraryProjectIds)) continue;
    // A SHARED document's record lives in this same keyspace since plan-711
    // §2.4 — one frame for a document two projections take turns showing — and
    // it is the SCENE's to recover, not the editor's (`assetDraftOfFrame`
    // refuses it, deliberately). Skipping it here is not tidiness: "newest
    // wins" would otherwise let a scene record be picked as the root, come back
    // as null from `chooseEditorDraft`, and take the editor's own recoverable
    // draft down with it — a leftover that hides work rather than offering it.
    if (!canEditorOpen(d)) continue;
    if (!best || (readable(d) && !readable(best))
      || (readable(d) === readable(best) && (d.savedAt ?? 0) > (best.savedAt ?? 0))) best = d;
  }
  return best
    ? { projectId: best.frame.projectId ?? null, rootDocumentId: best.frame.rootDocumentId }
    : null;
}

export interface EditorDraftInventory {
  stamp?: string;
  root: RecoveryRoot | null;
  base: AssetDraft['shell']['base'] | null;
  name: string | null;
}

/**
 * Inventory before recovery: project, root and live ownership are filtered without
 * replaying, migrating or setting aside anything. Also usable before the editor loads.
 */
export async function inventoryEditorDrafts(
  projectId: string | null,
  libraryProjectIds: readonly string[],
  opts: { live?: RvDraftFrameKey | null; livingDoc?: object | null; preferredRoot?: RecoveryRoot } = {},
): Promise<EditorDraftInventory> {
  const records = (await peekAllDocumentDrafts()).filter(r =>
    (!opts.live || (r.frame.projectId ?? null) !== (opts.live.projectId ?? null)
      || r.frame.rootDocumentId !== opts.live.rootDocumentId)
    && !isLiveSessionDraft(r, opts.livingDoc ?? null));
  const root = chooseRecoveryRoot(records, projectId, libraryProjectIds, opts.preferredRoot);
  const stack = root ? records.filter(r => (r.frame.projectId ?? null) === (root.projectId ?? null)
    && r.frame.rootDocumentId === root.rootDocumentId).sort((a, b) => a.depth - b.depth) : [];
  const first = stack[0];
  const stamp = String(stack.reduce((max, r) => Math.max(max, r.savedAt ?? 0), 0));
  const draft = first ? assetDraftOfFrame(first) : null;
  return draft && root ? { root, stamp, base: draft.shell.base, name: draft.shell.name }
    : { root: null, base: null, name: null };
}

/**
 * A draft of a LIBRARY document (plan-778 Phase 5, Stab 4): its frame is keyed
 * by the library's project id, and it is offered while that library is one of
 * the open project's (`libraryProjectIds`). Base and key must agree — a stray
 * record of the library's own document (opened as a project) is not one.
 */
function isLibraryDraftOf(d: RvDocumentDraft, libraryProjectIds: readonly string[]): boolean {
  const base = d.shell.base;
  return base.kind === 'libraryDocument'
    && d.frame.projectId === base.libraryProjectId
    && libraryProjectIds.includes(base.libraryProjectId);
}

/**
 * Turn a recovery plan into the offer the editor opens from.
 *
 * The plan's ROOT frame is what opens; the deeper frames travel along in
 * {@link EditorDraftChoice.stack} so the caller can reinstate the descent once
 * the stack UI exists. Until then they are reported rather than silently
 * dropped, which is the difference between "not implemented yet" and "lost".
 *
 * Nothing is ever deleted here — this decides what to *offer*, and discarding is
 * a separate, explicit act. Null means either no plan or a root frame the editor
 * cannot open (a scene-lineage `sceneGlbSlot`, which {@link assetDraftOfFrame}
 * refuses).
 */
export function chooseEditorDraft(plan: RvStackRecoveryPlan | null): EditorDraftChoice | null {
  const root = plan?.frames[0] ?? null;
  const draft = root ? assetDraftOfFrame(root) : null;
  if (!draft || !plan) return null;
  return {
    draft,
    source: 'frame',
    stack: [...plan.frames],
    cleanAncestors: [...plan.cleanAncestors],
  };
}

// ─── What the offer says ────────────────────────────────────────────────

/**
 * One line describing a recovered stack, or null when there is nothing extra
 * to say (a plain single-document draft).
 *
 * Names the frames the user cannot see yet — the deeper ones and the clean
 * intermediates — because until the descent can actually be reinstated, saying
 * so is the whole of the honesty the plan asks for here.
 */
export function describeStackRecovery(choice: EditorDraftChoice): string | null {
  const deeper = Math.max(0, choice.stack.length - 1);
  const passed = choice.cleanAncestors.length;
  if (deeper === 0 && passed === 0) return null;

  const parts: string[] = [];
  if (deeper > 0) {
    parts.push(deeper === 1
      ? '1 further document below it also has unsaved changes'
      : `${deeper} further documents below it also have unsaved changes`);
  }
  if (passed > 0) {
    parts.push(passed === 1
      ? '1 level was descended through without edits'
      : `${passed} levels were descended through without edits`);
  }
  return `${parts.join('; ')}.`;
}

/**
 * The recovered stack in the shape the offer dialog renders.
 *
 * Pure and here rather than in the dialog store, because the interesting part
 * is not the markup — it is the decision of WHAT the offer has to mention, and
 * that is a property of the recovery plan. `savedAt` is the NEWEST timestamp in
 * the stack, not the root's: after a crash the user recognises the session by
 * when they last touched it, and the last touch may well have been three levels
 * down.
 */
export interface DraftRecoveryInfo {
  name: string;
  savedAt: number;
  opCount: number;
  deeperFrames: Array<{ name: string; depth: number; opCount: number }>;
  cleanAncestors: number;
  note: string | null;
}

export function describeDraftRecovery(choice: EditorDraftChoice): DraftRecoveryInfo {
  const deeperFrames = choice.stack.slice(1).map((f) => ({
    name: f.shell.name,
    depth: f.depth,
    opCount: f.ops.length,
  }));
  const savedAt = choice.stack.reduce(
    (newest, f) => Math.max(newest, f.savedAt ?? 0),
    choice.draft.savedAt,
  );
  return {
    name: choice.draft.shell.name,
    savedAt,
    opCount: choice.draft.ops.length,
    deeperFrames,
    cleanAncestors: choice.cleanAncestors.length,
    note: describeStackRecovery(choice),
  };
}

/**
 * Op kinds that neither remove nodes nor re-key them: the walk of
 * {@link draftCreatesExistingIds} may pass over them (plan-2401 Phase 0b).
 */
const ID_NEUTRAL_OP_KINDS: ReadonlySet<string> = new Set([
  'createNode', 'cloneNode', 'importCad', 'addComponent', 'removeComponent',
  'setField', 'reparentNode', 'renameNode', 'transformNode', 'setNodeTransform',
]);

/** Op kinds whose `idMap` values are ids the op assigned when it first ran. */
const ID_CREATING_OP_KINDS: ReadonlySet<string> = new Set(['createNode', 'cloneNode', 'importCad']);

/**
 * Ids a draft's creating ops would assign that the freshly loaded base already
 * holds (plan-2401 Phase 0b) - empty means no finding.
 *
 * The ops are walked in log order, composites flattened. Only `createNode`,
 * `cloneNode` and `importCad` contribute, with the values of their `idMap`. The
 * walk ENDS at the first op that is not id-neutral (a `deleteNode`, or any kind
 * outside the positive list): a regeneration or CAD re-import deletes first and
 * then re-creates the SAME ids, so from there on "the id exists in the base" is
 * no evidence. Better not to detect than to detect wrongly. Ops without an
 * `idMap` (written before plan-769) yield nothing. Pure: replays nothing, and
 * reads the base only through `hasId`.
 */
export function draftCreatesExistingIds(
  ops: readonly RvOp[],
  hasId: (id: string) => boolean,
): string[] {
  const hits: string[] = [];
  let stopped = false;
  const visit = (op: RvOp): void => {
    if (stopped) return;
    if (op.kind === 'composite') {
      for (const inner of op.ops) visit(inner);
      return;
    }
    if (!ID_NEUTRAL_OP_KINDS.has(op.kind)) { stopped = true; return; }
    if (!ID_CREATING_OP_KINDS.has(op.kind)) return;
    const idMap = (op as { idMap?: Record<string, string> }).idMap;
    if (!idMap) return;
    for (const id of Object.values(idMap)) {
      if (typeof id === 'string' && id !== '' && !hits.includes(id) && hasId(id)) hits.push(id);
    }
  };
  for (const op of ops) visit(op);
  return hits;
}
