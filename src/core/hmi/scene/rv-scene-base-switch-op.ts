// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-base-switch-op — the TYPES of the base-switch markers
 * (`integrateReference`, plan-2492; `editorReturn`, plan-2624;
 * contract-node-identity 12).
 *
 * Integrating a placement makes its content OWN content of the document. The op
 * is a MARKER in the one op log: the effective base of the document is the
 * bytes the last marker in the log stands for, and only the ops AFTER it are
 * baked onto them (`opsAfterBaseSwitch` in `rv-scene-edits.ts`). Undo takes the
 * marker out of the log, so the previous base and the log on it are the truth
 * again. The bytes a marker stands for are a cache next to it
 * (`scene-base-switch.ts`), never a second history. One op may carry several
 * references ("integrate all") and is still ONE marker.
 *
 * Types only, imported with `import type`: nothing here is on the start path.
 */

import type { RvBaseSwitchOp } from '../../ops/rv-unified-ops';
import type { SceneOpHeader } from './rv-scene-edits';

/** One placement an {@link IntegrateReferenceOp} integrates. */
export interface IntegrateReferenceTarget {
  /** Same-file address of the reference node (`#<NodeId>` = the placement id). */
  address: string;
  /** sha256 of the integration payload the op is replayed from (plan 2.3). */
  payloadSha256: string;
  /** sha256 of the library bytes the placement was integrated from. */
  sourceSha256: string;
}

/** Make one or several placements own content of the document — a base switch. */
export interface IntegrateReferenceOp extends SceneOpHeader {
  kind: 'integrateReference';
  references: IntegrateReferenceTarget[];
  /** `false` = one level (inner references stay references), `true` = completely. */
  recursive: boolean;
  /** ISO date of the integration — part of the op, so a redo bakes the same bytes. */
  integratedAt: string;
  /** Set by "integrate all references"; only changes the history label. */
  all?: true;
}

/**
 * plan-2624: the return from a bound editor session ("Return from editor") — a
 * base switch of its own kind. The bytes it stands for are the editor's authored
 * export: the scene ops and the editor ops before it are IN those bytes and are
 * never resolved by path again (contract-node-identity 4 and 12). No bake of the
 * log can produce these bytes, so a redo or a replay needs the held/stored bytes
 * (keyed by the op id, like every marker) and is refused without them.
 *
 * Deliberately no node path and no reference: the op names nothing in the tree.
 * Its own kind, not a flag on `integrateReference`: a reader that does not know
 * it must not mistake it for an (empty) integration.
 */
export interface EditorReturnOp extends SceneOpHeader {
  kind: 'editorReturn';
}

/** Every base-switch marker kind. */
export type BaseSwitchOp = IntegrateReferenceOp | EditorReturnOp;

/**
 * One entry of `MaterialisedEdits.integratedReferences` (Gate rules 4a/4b):
 * a placement whose content becomes OWN content of the file in this bake. The
 * category forces the bake's full path. Only the bake of the marker itself sees
 * an entry: every later bake starts from the marker's bytes and folds the ops
 * after it.
 */
export interface IntegratedReferenceEdit {
  /** `NodeId` of the reference node (= the planner's placement id). */
  placementId: string;
  /** `restore` is plan-2494 and refused by the bake until then (Gate rule 4a). */
  state: 'integrate' | 'restore';
  payloadSha256: string;
  sourceSha256: string;
  recursive: boolean;
  integratedAt: string;
}

/**
 * Applies a base-switch marker. The scene store's `SceneBaseSwitch` implements
 * it; a document without a planner session has none and refuses the op.
 *
 * A base switch reloads the document from bytes. It is NOT wrapped like the
 * other scene kinds: a failure must reject, so the document neither records the
 * marker nor moves its stacks — a marker that did not switch the base would
 * make every later bake start from bytes that do not exist.
 */
export interface BaseSwitchExecutor {
  applyBaseSwitch(op: RvBaseSwitchOp, direction: 'forward' | 'inverse'): Promise<void>;
}

/**
 * plan-2624 (R2): a return from the editor the planner's document still owes itself.
 * Held by the scene store (so the lock stands even when the base-switch module
 * cannot be loaded); everything that acts on it is `SceneBaseSwitch.settleReturn`.
 */
export interface OwedEditorReturn {
  /** The editor's authored export; null when the export itself failed. */
  bytes: ArrayBuffer | null;
  startedAt: number;
  /** Why the document has not taken it (the last attempt). */
  why: string;
  /** The marker is in the log; the scene does not show its bytes yet. */
  recorded?: boolean;
  /** The scene shows the returned state; its draft is not written yet. */
  shown?: boolean;
}