// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * scene-base-switch — the bytes behind the base-switch markers of a scene
 * document's op log (plan-2492, Gate rule 4b; contract-node-identity 12).
 *
 * `integrateReference` (and, since plan-2624, `editorReturn`: the return from a
 * bound editor, whose bytes are the editor's authored export) is an op in the
 * ONE op log. It is a MARKER: the effective
 * base of the document is the bytes the last marker in the log stands for, and a
 * bake folds only the ops AFTER it (`opsAfterBaseSwitch`). Undo takes the marker
 * out of the log, so the previous base and the log on it are the truth again;
 * redo puts it back. Which integrations exist, and in which order, is read from
 * the log alone.
 *
 * What lives HERE is a cache, not a history: the bytes of a marker (the bake of
 * the state before it plus the insert step) are kept next to the marker's op id
 * so undo and the next bake do not have to produce them again. An entry whose
 * marker is in neither the log nor the redo branch is dropped.
 *
 * Where the bytes are (Phase 2 step 2): every marker's bytes are written ONCE
 * into the body store (`scene-base-store.ts`), which is also what the draft
 * autosave then refers to instead of baking the body again. In memory stays
 * only the effective base, the bytes of the LAST marker of the log; the bases
 * before it, kept for undo, are read back from the store when an undo needs
 * them. Where the store cannot keep a marker's bytes (no OPFS, quota), they stay
 * in memory as before and the autosave bakes. What is kept beside the last
 * marker is bounded ({@link heldBaseLimits}); a marker whose previous base is no
 * longer held cannot be undone and says so in the Problems panel.
 *
 * Nothing here inserts a subtree into the live baked model. The view changes
 * only by loading bytes through the one recipe (contract-bake-picking 1 and 2).
 * The work itself (bake, reload, payload decode) is in
 * `scene-base-switch-apply.ts`. Both files are loaded with the first use
 * (`SceneStore.baseSwitch()`), not on the start path.
 */

import type { RVViewer } from '../../rv-viewer';
import type { RvDocument } from '../../ops/rv-document';
import type { RvBaseSwitchOp, RvEditorReturnOp, RvOp } from '../../ops/rv-unified-ops';
import { MAX_OP_HISTORY, freshOpId } from '../../ops/rv-op-utils';
import type { SceneEditsSettings } from './rv-scene-edits';
import { componentsInBase, isBaseSwitchOp, type SceneBaseComponentKeys } from './scene-component-guard';
import type { BaseSwitchExecutor, OwedEditorReturn } from './rv-scene-base-switch-op';
import type { SceneStore } from './scene-store';
import { SceneBaseStore, reportUndoUnavailable, type BaseStoreIo } from './scene-base-store';
import { getProjectStore } from '../../project/project-store';
import { copyIntegrationInput, isIntegrationBase, recordIntegrationBase } from '../../engine/rv-integration-base-origin';
import { markLocalInputBytes } from '../../engine/rv-script-trust';
import { IntegrationRefusal, reportIntegrationRefusal } from '../../engine/rv-reference-integrate-refusals';
import { isVariantInScene } from '../rv-run-lease';
import { componentMutationRefusal } from '../../rv-view-lock-policy';
import { announceProblems, clearProblem, reportProblem } from '../problems-store';
import { sameDocumentBase } from '../../editor/active-asset-store';
import type { AssetBase } from '../../editor/rv-asset-document';
import { DocumentLockedError, documentLockedMessage, type DocumentLockOwner } from '../../editor/rv-document-lock';
import { recomposeProjection } from '../../ops/rv-document-projection';
import { needsTermsForAction } from '../usage-gate';

/** Shared synchronous admission for the command, entry and history. No source reads. */
export function integrationDocumentRefusal(viewer: RVViewer, store: SceneStore): IntegrationRefusal | null {
  if (store.document.transactionOpen) return new IntegrationRefusal('integration-transaction');
  if (store.projectionSuspended) return new IntegrationRefusal('integration-editor-open');
  if (!store.getSnapshot().draft) return new IntegrationRefusal('integration-no-document');
  if (store.isTransient()) return new IntegrationRefusal('integration-transient-document');
  if (viewer.currentModelScope || viewer.modelProvenance?.trusted === false) return new IntegrationRefusal('integration-foreign-document');
  if (componentMutationRefusal() || getProjectStore().getBackend()?.writable === false) return new IntegrationRefusal('integration-read-only-document');
  if (isVariantInScene()) return new IntegrationRefusal('integration-variant-active');
  if (viewer.logicRunState === 'gated') return new IntegrationRefusal('integration-logic-gated', 'open document');
  return null;
}

/**
 * What a document keeps BESIDE the bytes of its last marker (which are the
 * effective base and are never dropped): the bases before it, for undo, and
 * the bytes of undone markers, for redo. Decision of 2026-11-19, from the
 * large-scene measurement (one base of the measured hall is 97 MB).
 */
export const HELD_PREBASE_MAX_COUNT = 3;
/** Sum of the bytes kept beside the last marker. */
export const HELD_PREBASE_MAX_BYTES = 512 * 1024 * 1024;
/** The same bound on a device that reports little memory. */
export const HELD_PREBASE_MAX_BYTES_LOW_MEMORY = 128 * 1024 * 1024;
/** `navigator.deviceMemory` (GB) at or below which the low-memory bound applies. */
export const LOW_MEMORY_DEVICE_GB = 4;

/** The bound on what is kept beside the last marker. */
export interface HeldBaseLimits { maxCount: number; maxBytes: number }

/** The limits for this device. */
export function heldBaseLimits(): HeldBaseLimits {
  const gb = (globalThis.navigator as { deviceMemory?: number } | undefined)?.deviceMemory;
  const low = typeof gb === 'number' && gb <= LOW_MEMORY_DEVICE_GB;
  return { maxCount: HELD_PREBASE_MAX_COUNT, maxBytes: low ? HELD_PREBASE_MAX_BYTES_LOW_MEMORY : HELD_PREBASE_MAX_BYTES };
}

/** What a {@link SceneBaseSwitch} needs from its scene store beyond the public surface. */
export interface SceneBaseSwitchHost {
  /** The bytes the log STARTS on (the file, or a resumed draft body). */
  rootBytes(): Promise<ArrayBuffer | null>;
  /** The same, only when already in memory. */
  rootBytesNow(): ArrayBuffer | null;
  settings(): SceneEditsSettings;
  cancelAutosave(): void;
  /** The body IO of the scene store. */
  io(): Promise<BaseStoreIo>;
  /** The draft slot of the open workspace; null when it writes no drafts. */
  draftSlot(): string | null;
  /** The slot of the stored base the log's ROOT stands on (a resumed delta draft), or null. */
  rootBaseSlot(): string | null;
  /** What the store's open projection handover was taken on; null when no editor holds the document. */
  handoverBase(): AssetBase | null;
  /** plan-2624: the return the document still owes itself — the state lives in the store. */
  returnOwed(): OwedEditorReturn | null;
  setReturnOwed(owed: OwedEditorReturn | null): void;
  /** Announce a change so the debounced draft write is due (what every committed op does). */
  scheduleAutosave(): void;
  /** The store's last autosave if it succeeded — slot, written revision, the `changeSeq` it started on — else null. */
  draftWritten(): { slot: string; revision: string; seq: number } | null;
}

/** Diagnostics of the cache — for tests and the memory measurement. */
export interface SceneBaseSwitchStats {
  /** Markers whose bytes are held — in memory or in the body store. */
  held: number;
  /** Sum of the held bytes. */
  bytes: number;
  /** Markers whose bytes are in memory / in the body store. */
  inMemory: number;
  stored: number;
  /** Sum of the bytes in memory. */
  memoryBytes: number;
  /** Markers in the log / in the redo branch. */
  inLog: number;
  inRedo: number;
}

/** Why an undo is refused when the bytes it would show are gone. */
export const PREBASE_GONE = 'the base before this integration is no longer held.';

// ─── The return from a bound editor (plan-2624) ──────────────────────────

/** Problem code of a refused or failed "Return from editor" (Problems panel, tests). */
export const PROBLEM_EDITOR_RETURN = 'editor-return';
/** The user message when undo of a "Return from editor" has no previous state (A3). */
export const EDITOR_RETURN_UNDO_GONE =
  'This return from the editor cannot be undone, because the state before it is no longer held in memory.';
/** The user message when redo of a "Return from editor" has no returned state (A3). */
export const EDITOR_RETURN_REDO_GONE =
  'This return from the editor cannot be redone, because the state returned from the editor is no longer held in memory.';
/** R1: the scene shows another document than the one the editor was bound to. */
export const EDITOR_RETURN_OTHER_DOCUMENT =
  'The scene now shows another document; the editor\'s work was not given to it.';
/** The title of the Problems entry of a return the scene did not take (R2). */
export const EDITOR_RETURN_FAILED = 'Return from editor failed';
/** R2: what happens to the editor's work while its return is owed. */
export const EDITOR_RETURN_PENDING =
  'The editor\'s work is kept. It is given to the scene again with the next save or when a document is opened; '
  + 'until then the scene cannot be edited, saved or replaced.';
/** R2: the editor's tree could not be exported, so this session has nothing to give back. */
export const EDITOR_RETURN_NOT_EXPORTED =
  'The editor\'s tree could not be exported, so the scene cannot take it back in this session. '
  + 'The editor\'s changes are in the recovery draft: reload the page to continue with them.';
/** R2: the returned work is shown but its draft could not be written; a load would lose it. */
export const EDITOR_RETURN_DRAFT_NOT_WRITTEN =
  'The editor\'s work could not be written to the draft of this document, so the document was not replaced. '
  + 'Save the document, or try again.';

/**
 * Tell the user about a refused or failed return from the editor: a Problems
 * entry plus the one-line announcement (the toast). Never throws — a message
 * that cannot be shown must not break the work it is about.
 */
export function reportEditorReturnProblem(subject: string, title: string, detail: string, severity: 'warning' | 'error' = 'warning'): void {
  const id = `${PROBLEM_EDITOR_RETURN}:${subject}`;
  try {
    reportProblem({ id, code: PROBLEM_EDITOR_RETURN, severity, title, detail });
    announceProblems({ key: id, message: `${title}: ${detail}`, code: PROBLEM_EDITOR_RETURN });
  } catch { /* see above */ }
}

/** The placement id of a same-file address `#<NodeId>`. */
export function placementIdOfAddress(address: string): string {
  return address.startsWith('#') ? address.slice(1) : address;
}

/** Store-internal adapter, called after the store's existing lazy import. */
export function sceneBaseSwitchFor(viewer: RVViewer, store: SceneStore, io: SceneBaseSwitchHost['io']): SceneBaseSwitch {
  return store['_baseSwitch'] ??= new SceneBaseSwitch(viewer, store, {
    rootBytes: () => store['_ensureRootBytes'](),
    rootBytesNow: () => store['_baseBytes']?.bytes ?? null,
    settings: () => ({ ...store['_settings'] }),
    cancelAutosave: () => store['_cancelAutosave'](),
    io,
    draftSlot: () => (store['_workspace'] && !store['_workspace'].transient ? store['_bodySlots']().draft : null),
    rootBaseSlot: () => store['_deltaRoot']?.slot ?? null,
    handoverBase: () => store['_handoverBase'],
    returnOwed: () => store['_returnOwed'],
    setReturnOwed: (owed) => { store['_returnOwed'] = owed; },
    scheduleAutosave: () => store['_afterOpsChanged'](),
    draftWritten: () => store['_draftWritten'],
  });
}

export class SceneBaseSwitch implements BaseSwitchExecutor {
  /** Trial state is held only until its queued executor accepts it. */
  readonly prepared = new Map<string, () => boolean>();
  /** Diagnostics belong to a marker; undo retracts them and redo publishes them again. */
  readonly integrationProblems = new Map<string, import('../problems-store').ProblemInput[]>();
  /**
   * Marker op id → the bytes that marker stands for, IN MEMORY. A cache: the log
   * decides what exists. Once a marker's bytes are stored ({@link bases}), only
   * the last marker of the log keeps them here.
   */
  readonly held = new Map<string, ArrayBuffer>();
  /** Source membership remains available when a stored marker's bytes leave memory. */
  private readonly componentKeys = new Map<string, SceneBaseComponentKeys>();
  /** The same bytes in the body store, written once per marker. */
  readonly bases: SceneBaseStore;
  /** The bound on what is kept beside the last marker; a test may narrow it. */
  limits: HeldBaseLimits = heldBaseLimits();
  /** The root of the log was to become a marker's bytes and could not: no undo may fall back onto it. */
  private rootLost = false;
  /**
   * A marker whose bytes were just adopted and which the document has not
   * recorded yet (the executor returns first). A store write that settles in
   * between must not take it for a marker no log names.
   */
  private fresh: string | null = null;
  /** A front marker whose bytes are being read to become the root (history cap). */
  private folding: { markerId: string; done: Promise<void> } | null = null;
  /**
   * The serialised integration payloads of this session, by `payloadSha256`: an
   * ACCELERATOR in front of the content-addressed cache, where the truth is
   * (`rv-integrate-payload.ts`). Nothing needs an entry here — a bake, a redo and the
   * replay of a restored log read the cache when it is absent.
   */
  readonly payloadBytes = new Map<string, ArrayBuffer>();
  /**
   * The root bytes a marker at the front of a FULL log replaced (see
   * {@link reconcile}); put back when that marker is undone after all.
   */
  folded: { markerId: string; bytes: ArrayBuffer | null } | null = null;
  /** Commands that have registered payloads and not yet queued their marker. */
  preparing = 0;

  readonly document: RvDocument;

  constructor(
    readonly viewer: RVViewer,
    readonly store: SceneStore,
    readonly host: SceneBaseSwitchHost,
  ) {
    const document = store.document;
    this.document = document;
    this.bases = new SceneBaseStore({
      io: () => host.io(),
      draftSlot: () => host.draftSlot(),
      name: () => store.getSnapshot().draft?.name ?? 'this document',
      onSettled: () => this.reconcile(true),
    });
    this.bases.key = host.draftSlot();
    // A marker is a top-level entry: inside a transaction it would be buried in
    // a composite, where "the last marker of the log" cannot see it.
    document.addOpGuard((op) => {
      const buried = op.kind === 'composite' && op.ops.some((child) => isBaseSwitchOp(child));
      if (buried || (isBaseSwitchOp(op) && document.foldsIntoTransaction)) {
        return new IntegrationRefusal('integration-transaction');
      }
      // plan-2624 (R2): while a return is pending only the marker itself enters the
      // log. Any other op would land BEFORE it and so be covered by bytes that do
      // not contain it — lost without a word once the return is recorded.
      const owner = this.returnLockOwner;
      if (owner && !isBaseSwitchOp(op)) {
        return new DocumentLockedError(owner, documentLockedMessage(owner, 'Applying an edit'));
      }
      return null;
    });
    document.addHistoryGuard((op, direction) => {
      if (this.returnLockOwner) {
        console.warn(`[scene-base-switch] ${direction} refused: a return from the editor is pending.`);
        return false;
      }
      if (!isBaseSwitchOp(op)) return true;
      const refusal = this.historyRefusal(op, direction);
      if (refusal) {
        console.warn(`[scene-base-switch] ${direction} refused: ${refusal}`);
        if (op.kind === 'editorReturn') {
          // plan-2624 (A3): a clear message, never a path fallback.
          const detail = refusal !== PREBASE_GONE ? refusal
            : direction === 'undo' ? EDITOR_RETURN_UNDO_GONE : EDITOR_RETURN_REDO_GONE;
          reportEditorReturnProblem(`${direction}:${op.id}`,
            direction === 'undo' ? 'Undo of "Return from editor" refused' : 'Redo of "Return from editor" refused', detail);
          return false;
        }
        if (direction === 'undo' && refusal === PREBASE_GONE) reportUndoUnavailable(op.id, refusal);
        if (direction === 'redo') {
          const error = this.refusalError();
          reportIntegrationRefusal(error ?? new Error(refusal), op.id, error?.code ?? 'integration-history-refused');
        }
      }
      return refusal === null;
    });
    const executor = document.executor as { sceneBaseSwitch?: BaseSwitchExecutor | null };
    executor.sceneBaseSwitch = this;
  }

  /**
   * The bytes the ops after the last marker of `ops` are baked onto: that
   * marker's bytes, else the root's. `null` when a marker's bytes are not held —
   * the caller then refuses rather than bake onto the wrong base.
   */
  async effectiveBase(ops: readonly RvOp[] = this.document.ops): Promise<ArrayBuffer | null> {
    if (this.folding) await this.folding.done;
    for (let i = ops.length - 1; i >= 0; i--) {
      const marker = ops[i];
      if (!isBaseSwitchOp(marker)) continue;
      const bytes = await this.bytesOf(marker.id);
      // LOP #939: The first return reloads the effective base without an override.
      // Give only the owned workspace's copy local provenance. The held bytes
      // must still pass the workspace check if replayed elsewhere.
      const workspace = this.store['_workspace'];
      if (marker.kind === 'editorReturn' && bytes && isIntegrationBase(bytes)
        && workspace?.documentId && !workspace.transient) {
        return markLocalInputBytes(copyIntegrationInput(bytes));
      }
      return bytes;
    }
    return this.rootLost ? null : this.host.rootBytes();
  }

  /** Are the bytes of `markerOpId` held, in memory or in the store? */
  has(markerOpId: string): boolean {
    return this.held.has(markerOpId) || this.bases.has(markerOpId);
  }

  /** The bytes of `markerOpId`: from memory, else read back from the store. */
  async bytesOf(markerOpId: string): Promise<ArrayBuffer | null> {
    const bytes = this.held.get(markerOpId) ?? await this.bases.read(markerOpId);
    if (bytes) this.componentKeys.set(markerOpId, componentsInBase(bytes));
    return bytes;
  }

  /** Synchronous provenance for the same marker selected by effectiveBase. */
  componentKeysOf(markerOpId: string): SceneBaseComponentKeys | null {
    const bytes = this.held.get(markerOpId);
    if (bytes) this.componentKeys.set(markerOpId, componentsInBase(bytes));
    return this.componentKeys.get(markerOpId) ?? null;
  }

  /** The bytes of `markerOpId` are the effective base now: keep them in memory and store them once. */
  adopt(markerOpId: string, bytes: ArrayBuffer): void {
    this.held.set(markerOpId, bytes);
    this.componentKeys.set(markerOpId, componentsInBase(bytes));
    this.fresh = markerOpId;
    void this.bases.persist(markerOpId, bytes);
  }

  /**
   * `bytes` are the new state of the document's effective base (the editor's
   * handback). True when a marker owns that base; false = the root does.
   */
  adoptEffective(bytes: ArrayBuffer): boolean {
    const ops = this.document.ops;
    for (let i = ops.length - 1; i >= 0; i--) {
      if (!isBaseSwitchOp(ops[i])) continue;
      // Other bytes than the stored ones: the entry is replaced.
      this.bases.drop(ops[i].id);
      this.adopt(ops[i].id, bytes);
      return true;
    }
    return false;
  }

  /** Why this document cannot switch its base right now, or null. */
  refusal(): string | null {
    return this.refusalError()?.message ?? null;
  }

  /** One typed reason, also exposed as text to history and future command views. */
  refusalError(): IntegrationRefusal | null {
    return integrationDocumentRefusal(this.viewer, this.store);
  }

  /** Show `bytes` with `ops` folded on top, without touching the op log. */
  reproject(bytes: ArrayBuffer, ops: readonly RvOp[]): Promise<void> {
    return this.store.reprojectFromBaseBytes({ bytes, ops });
  }

  /**
   * plan-2624: why an `editorReturn` marker cannot move (be recorded, undone or
   * redone) right now. Narrower than {@link refusal} (D10 Q3): the way back from
   * the editor is a round trip of the SAME scene, not an integration, so
   * transient, foreign or read-only documents do not refuse it — it only lands
   * where the binding already was (A6). Refused: an open transaction (a marker
   * must be a top-level entry) and an editor that still has the document (the
   * base belongs to the other projection while it does).
   */
  editorReturnRefusal(): string | null {
    if (this.document.transactionOpen) return new IntegrationRefusal('integration-transaction').message;
    if (this.store.projectionSuspended && !this.returning) return new IntegrationRefusal('integration-editor-open').message;
    return null;
  }

  /** True while a return is being recorded for the binding that is leaving. */
  private returning = false;

  /**
   * plan-2624 (R2, D28): the return the document did not take, or null. The state
   * itself is the store's (`_returnOwed`), set before this module is asked. While
   * it is set the document is locked (`SceneStore.replaceLockOwner`), and the
   * next save or load gives it to the document again ({@link settleReturn}).
   */
  get pendingReturn(): OwedEditorReturn | null { return this.host.returnOwed(); }

  /** One completion at a time: a save and a load that meet the owed return share it. */
  private settling: Promise<{ refusal: string | null; secured: boolean; dropped?: boolean }> | null = null;

  /**
   * The lock on the LOG while the marker is not in it: any other op would land
   * before the marker. Once it is recorded the log is open again (the reload of
   * the returned state may write into it); the store's entries stay locked.
   */
  get returnLockOwner(): DocumentLockOwner | null {
    const owed = this.pendingReturn;
    return owed && !owed.recorded ? { kind: 'editor-return', startedAt: owed.startedAt } : null;
  }

  /** Is `base` still what the editor holds, and still the scene's document? (R1) */
  private isBound(base: AssetBase | null): boolean {
    return base !== null && this.host.handoverBase() === base && sameDocumentBase(this.store.documentIdentity(), base);
  }

  /**
   * plan-2624 (A7, B1/B2): the way back of a bound editor, BEFORE the binding is
   * let go (`RvSceneProjectionHandover.returnAuthored`). Records the marker while
   * the editor still holds the document and resolves only once the document
   * confirmed the recording. `null` = recorded: the binder may now release the
   * binding (without bytes). A string = refused or not recorded: nothing changed,
   * the binder keeps the binding and the bytes, and tells the user.
   *
   * @param onRecorded  runs inside the document's queue slot, right after the
   *   marker was recorded — where {@link returnFromHandover} releases the binding.
   */
  async returnAuthored(authored: ArrayBuffer, isCurrent: () => boolean = () => true, onRecorded?: () => void): Promise<string | null> {
    // R1: the document that was bound, up to the recording — checked here and
    // again inside the document queue (`isCurrent` of the op).
    if (!isCurrent()) return EDITOR_RETURN_OTHER_DOCUMENT;
    const refusal = this.editorReturnAdmission();
    if (refusal) return refusal;
    this.returning = true;
    this.editorReturnArmed = true;
    try {
      await this.recordEditorReturn(authored, isCurrent, onRecorded);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    } finally {
      this.returning = false;
    }
  }

  /**
   * Set by {@link returnAuthored}, consumed by {@link recordEditorReturn}: an
   * `editorReturn` exists only at the end of a binding (A6, 9.6), never from a
   * direct call.
   */
  private editorReturnArmed = false;

  /**
   * plan-2624 (A7): the admission of the return from a bound editor, checked by
   * {@link returnAuthored} BEFORE anything is recorded or unbound. While the editor holds the document `projectionSuspended` is true by
   * definition, so it is the precondition here, not a refusal; what refuses is
   * what would refuse the marker itself.
   */
  editorReturnAdmission(): string | null {
    if (!this.store.projectionSuspended) return 'No editor holds this document.';
    // `transactionOpen`, not `inTransaction`: an ended transaction whose commit still waits in
    // the queue would fold an op recorded now into itself, and a marker must be a top-level entry.
    if (this.document.transactionOpen) return 'An edit is still in progress. Finish it, then leave the editor again.';
    return null;
  }

  /**
   * plan-2624 (B1, R2): the scene store's release WITH the editor's export
   * (`endProjectionHandover`; the document is still the one that was bound, and
   * the store has noted the return as owed). The marker is queued synchronously,
   * so it lands BEFORE a recompose the caller queues next. The store stays
   * suspended meanwhile: the binding is released from inside the document's
   * confirmation of the marker, never before it (B1). No fallback (A7): a refusal
   * adopts nothing behind the log's back — the return stays owed, and the user is told.
   */
  returnFromHandover(): void {
    const owed = this.pendingReturn;
    if (!owed) return;
    // Kept, so a save or load that arrives meanwhile waits for THIS attempt instead of
    // starting a second one beside it ({@link finishReturn}).
    const attempt = this.takeBack(owed, false).finally(() => { if (this.firstAttempt === attempt) this.firstAttempt = null; });
    this.firstAttempt = attempt;
  }

  /** The first attempt of {@link returnFromHandover} while it runs. */
  private firstAttempt: Promise<unknown> | null = null;

  /**
   * Give `owed` to the document: record its marker and, from inside the
   * document's confirmation, release the binding. A first attempt then owes
   * nothing more (the binder shows the result); a `retry` stays owed as
   * `recorded` until {@link finishReturn} has shown it. Refused: it stays owed,
   * reported. Never rejects.
   */
  private async takeBack(owed: OwedEditorReturn, retry: boolean): Promise<{ taken: boolean; refusal: string | null }> {
    const subject = `${PROBLEM_EDITOR_RETURN}:record`;
    const base = this.host.handoverBase();
    let taken = false;
    const refusal = owed.bytes
      ? await this.returnAuthored(owed.bytes, () => this.isBound(base), () => {
        taken = true;
        this.host.setReturnOwed(retry ? { ...owed, recorded: true } : null);
        if (!retry) clearProblem(subject);
        this.store.endProjectionHandover();
      })
      : owed.why;
    if (taken) return { taken, refusal: null };
    // Only a scene that shows ANOTHER document drops the return: these bytes are not
    // its base (the "new name, old content" defect), as with a release that arrives
    // late. A binding that is merely gone is no proof of that — it stays owed.
    if (owed.bytes && base !== null && !sameDocumentBase(this.store.documentIdentity(), base)) {
      console.warn('[scene-base-switch] the return from the editor met another document — its authored bytes were dropped.');
      this.host.setReturnOwed(null);
      clearProblem(subject);
      if (this.host.handoverBase() === base) this.store.endProjectionHandover();
      return { taken: false, refusal: null };
    }
    const why = refusal ?? 'The scene did not record the return from the editor.';
    this.host.setReturnOwed({ ...owed, why });
    console.error('[scene-base-switch] the return from the editor could not be recorded:', why);
    reportEditorReturnProblem('record', EDITOR_RETURN_FAILED,
      `${why} ${owed.bytes ? EDITOR_RETURN_PENDING : EDITOR_RETURN_NOT_EXPORTED}`, 'error');
    return { taken: false, refusal: why };
  }

  /**
   * plan-2624 (R2, D28): the gate of a save, a load and an editor entry. An owed
   * return is given to the document again first — no command of its own. Taken:
   * the scene shows the returned state and the caller goes on. Still refused:
   * `what` is refused with the lock's message.
   *
   * @param needsDraft  the caller may replace the document (a load, an editor
   *   entry): it goes on only when the returned work is proven to be in the
   *   document's draft. A save goes on without that — it writes the work itself —
   *   and the return stays owed until a later call finds it saved or drafted.
   *
   * Called OUTSIDE the document's queue (R3): the marker and the reload are queue
   * work, and a caller that held the queue would wait for work behind itself.
   */
  async settleReturn(what: string, needsDraft = false): Promise<void> {
    const owed = this.pendingReturn;
    if (!owed) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.settling ??= this.finishReturn().finally(() => { this.settling = null; });
      const { refusal, secured, dropped } = await this.settling;
      if (refusal !== null) {
        const owner: DocumentLockOwner = { kind: 'editor-return', startedAt: owed.startedAt };
        throw new DocumentLockedError(owner, documentLockedMessage(owner, what));
      }
      if (!secured) break;
      // The shared completion resolved in an earlier tick (F-3): the proof is asked again
      // here, synchronously, and only then is the return no longer owed. A log that moved
      // in between is written and proven once more.
      if (dropped || this.currentDraft() !== null) {
        this.clearOwed();
        return;
      }
    }
    if (needsDraft) throw new Error(EDITOR_RETURN_DRAFT_NOT_WRITTEN);
  }

  /** Nothing is owed any more: the lock and the failure entry go. */
  private clearOwed(): void {
    this.host.setReturnOwed(null);
    clearProblem(`${PROBLEM_EDITOR_RETURN}:record`);
  }

  /**
   * The whole completion of an owed return, in steps that each leave a state the
   * next attempt continues from: record the marker (once — `recorded`), show its
   * bytes (`shown`), have the work in the draft. A step that throws or fails
   * keeps the return owed; nothing is recorded twice. One run at a time, shared
   * by every caller, and never beside a first attempt that is still running.
   */
  private async finishReturn(): Promise<{ refusal: string | null; secured: boolean; dropped?: boolean }> {
    if (this.firstAttempt) await this.firstAttempt;
    let owed = this.pendingReturn;
    if (owed && !owed.recorded) {
      const { taken, refusal } = await this.takeBack(owed, true);
      if (refusal !== null) return { refusal, secured: false };
      // Dropped with the document it belonged to: nothing is owed, nothing to secure.
      if (!taken) return { refusal: null, secured: true, dropped: true };
      owed = this.pendingReturn;
    }
    if (owed && !owed.shown) {
      // What the binder's recompose does on an ordinary way back: the scene
      // projection, reloaded from the marker's bytes — they ARE both halves of the log.
      await recomposeProjection({
        doc: this.document, projection: 'scene', replay: 'none',
        label: this.store.getSnapshot().draft?.name ?? '',
        reload: () => this.store.reprojectFromBaseBytes(),
      });
      this.host.setReturnOwed({ ...owed, shown: true });
    }
    // Also after a first attempt that succeeded meanwhile (nothing owed any more):
    // the caller that waited for it may be a load.
    // Not cleared here: each caller asks the proof once more in its own tick ({@link settleReturn}).
    return { refusal: null, secured: await this.draftHoldsLog() };
  }

  /**
   * Write the draft of the open document now and PROVE that it holds the log.
   * True only when: nothing is unsaved (a save wrote it), or the workspace keeps
   * no draft by design (transient, terms not accepted), or the store's last
   * autosave succeeded, was started on exactly the document's current
   * `changeSeq`, and the slot still holds the revision it wrote (F-1: not
   * another tab's). The sequence number moves with every change of the log —
   * a coalesced edit, an undo, a different op of the same count — so a draft that
   * was started before such a change never passes. A change that arrives during
   * the write is written again; a write that fails or does not happen is not proof.
   */
  private async draftHoldsLog(): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const started = this.document.changeSeq;
      this.host.scheduleAutosave();
      await this.store.flushAutosave();
      const written = this.currentDraft();
      // No draft is kept or needed: nothing to compare.
      if (written === 'none-needed') return true;
      if (written) {
        // ...and the slot still holds exactly that write: another tab may have written it since.
        const io = await this.host.io();
        const stored = io.sceneGlbBodyRevision
          ? await io.sceneGlbBodyRevision(written.slot)
          : (await io.readSceneGlbBody(written.slot))?.revision ?? null;
        // The questions above gave way (F-3): the answer counts only for the write that was
        // asked about, on a log that has not moved since. Otherwise write again.
        if (this.currentDraft() !== written) continue;
        return stored === written.revision;
      }
      // Nothing changed meanwhile, so the write itself failed: another attempt would fail alike.
      if (this.document.changeSeq === started) return false;
    }
    return false;
  }

  /**
   * SYNCHRONOUS half of the proof, asked again wherever an `await` lies between the
   * proof and its use: nothing is unsaved, or the workspace keeps no draft by design,
   * or the store's last autosave succeeded for this slot on the current `changeSeq`
   * (that write is returned; the store makes a new object for every write).
   */
  private currentDraft(): { slot: string; revision: string; seq: number } | 'none-needed' | null {
    const slot = this.host.draftSlot();
    if (!slot || needsTermsForAction() || !this.store.getSnapshot().dirty) return 'none-needed';
    const written = this.host.draftWritten();
    return written !== null && written.slot === slot && written.seq === this.document.changeSeq ? written : null;
  }
  /**
   * plan-2624: record the return from a bound editor as the base-switch marker
   * `editorReturn` ("Return from editor") whose bytes are `authored`. Queued on
   * the document like any op, so it lands BEFORE the binder's scene recompose
   * (which queues behind it) and that recompose reloads from these bytes.
   *
   * Refused synchronously (rejects, records nothing, swaps no base) when no
   * {@link returnAuthored} armed it, or {@link editorReturnRefusal} answers.
   * Resolves with the marker id, or rejects when the document refused the op.
   * There is no fallback: the caller reports the rejection (A7).
   */
  recordEditorReturn(authored: ArrayBuffer, isCurrent?: () => boolean, onRecorded?: () => void): Promise<string> {
    const armed = this.editorReturnArmed;
    this.editorReturnArmed = false;
    if (!armed) return Promise.reject(new Error('A return from the editor is only recorded when a bound editor gives the document back.'));
    const refusal = this.editorReturnRefusal();
    if (refusal) return Promise.reject(new Error(refusal));
    const op: RvEditorReturnOp = { id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'editorReturn' };
    // LOP #939: Like a marker bake, the editor export is the app's own output
    // for an owned document. Reprojection still checks workspace ownership.
    this.held.set(op.id, recordIntegrationBase(authored));
    this.componentKeys.set(op.id, componentsInBase(authored));
    this.prepared.set(op.id, () => true);
    // B2: a document that refuses ops right now (`canApply`) resolves WITHOUT
    // recording — only the explicit confirmation counts as recorded.
    let recorded = false;
    const confirm = (): void => {
      recorded = true;
      // Inside the queue slot. The marker IS recorded; a release that throws must not undo that.
      try { onRecorded?.(); } catch (e) { console.error('[scene-base-switch] releasing the binding after the return failed:', e); }
    };
    // R1: `isCurrent` is asked again inside the queue slot, before anything applies.
    const applied = this.document.applyOp(op, { onRecorded: confirm, ...(isCurrent ? { isCurrent } : {}) });
    return applied.then(
      () => {
        if (recorded) return op.id;
        this.held.delete(op.id);
        this.componentKeys.delete(op.id);
        throw new Error('The scene did not record the return from the editor (it is loading or being replaced).');
      },
      (error: unknown) => { this.held.delete(op.id); this.componentKeys.delete(op.id); throw error; },
    ).finally(() => {
      this.prepared.delete(op.id);
      this.reconcile();
    });
  }
  /** Why the marker `op` cannot be undone / redone right now, or null. */
  historyRefusal(op: RvBaseSwitchOp, direction: 'undo' | 'redo'): string | null {
    if (op.kind === 'editorReturn') {
      const refusal = this.editorReturnRefusal();
      if (refusal) return refusal;
      // Redo needs the returned bytes; nothing can bake them again.
      if (direction === 'redo') return this.has(op.id) ? null : PREBASE_GONE;
    } else {
      const refusal = this.refusal();
      if (refusal) return refusal;
    }
    if (direction === 'redo' && op.kind === 'integrateReference') {
      if (this.has(op.id)) return null;
      // Whether the payload is still in the cache is asked by the bake itself (it is async and
      // refuses with IntegratePayloadMissingError); only an op that never had one is refused here.
      const missing = op.references.find((ref) => !ref.payloadSha256);
      return missing ? `the payload of ${missing.address} is not recorded.` : null;
    }
    const ops = this.document.ops;
    const at = ops.findIndex((entry) => entry.id === op.id);
    for (let i = at - 1; i >= 0; i--) {
      if (!isBaseSwitchOp(ops[i])) continue;
      return this.has(ops[i].id) ? null : PREBASE_GONE;
    }
    if (this.folded?.markerId === op.id) return this.folded.bytes ? null : PREBASE_GONE;
    return this.rootLost ? PREBASE_GONE : null;
  }

  /**
   * Bring the cache in step with the log. Called after every committed change
   * of the log, after a document was loaded, and when a store write settled.
   *
   *  - another document is open (the draft slot changed): this session's cache
   *    is forgotten; the stored entries stay, the draft that was left names one;
   *  - an entry whose marker is in neither the log nor the redo branch goes,
   *    from memory and from the store;
   *  - an entry no undo can reach any more (its successor lies below the undo
   *    floor) goes — "integrate, save" keeps one base, not two;
   *  - a marker at the FRONT of a full log is about to be dropped by the history
   *    cap (`MAX_OP_HISTORY`): its bytes become the root, so the ops after it
   *    keep their base when it is gone;
   *  - the bound {@link limits} on what is kept beside the last marker of the
   *    log: redo-branch entries go first, then the oldest in the log;
   *  - memory keeps only the last marker of the log once the others are stored.
   *
   * @param fromStore  a store write settled; the log itself did not change.
   */
  reconcile(fromStore = false): void {
    // A change of the log has recorded the marker that was being applied, or dropped it.
    if (!fromStore) this.fresh = null;
    const key = this.host.draftSlot();
    if (key !== this.bases.key) {
      // Only the registry: what memory holds is judged by the log below (a
      // document that keeps its log under a new id keeps its marker bytes).
      this.bases.rebind(key);
    }
    const ops = this.document.ops;
    const redo = this.document.redoBranch();
    const inLog = ops.filter(isBaseSwitchOp);
    const inRedo = redo.filter(isBaseSwitchOp);
    const live = new Set<string>();
    const payloads = new Set<string>();
    for (const marker of [...inLog, ...inRedo]) {
      live.add(marker.id);
      if (marker.kind === 'integrateReference') for (const ref of marker.references) payloads.add(ref.payloadSha256);
    }
    if (this.fresh) live.add(this.fresh);
    for (const id of this.prepared.keys()) live.add(id);
    for (const id of this.knownIds()) if (!live.has(id) && id !== this.folding?.markerId) this.release(id);
    if (this.preparing === 0) {
      for (const sha of [...this.payloadBytes.keys()]) if (!payloads.has(sha)) this.payloadBytes.delete(sha);
    }
    if (this.folded && !live.has(this.folded.markerId)) this.folded = null;
    if (inLog.length === 0 && !this.folded && !this.folding) this.rootLost = false;

    const floor = this.document.baselineFloor;
    for (let k = 0; k + 1 < inLog.length; k++) {
      if (ops.indexOf(inLog[k + 1]) < floor) this.release(inLog[k].id);
    }

    const front = ops[0];
    if (ops.length >= MAX_OP_HISTORY && isBaseSwitchOp(front) && this.folded?.markerId !== front.id && this.folding?.markerId !== front.id) {
      this.fold(front.id, floor === 0 ? this.host.rootBytesNow() : null);
    }

    const last = this.fresh ?? (inLog.length > 0 ? inLog[inLog.length - 1].id : null);
    const order = [...inRedo, ...inLog].map((marker) => marker.id).filter((id) => id !== last && this.has(id));
    const sizeOf = (id: string): number => this.held.get(id)?.byteLength ?? this.bases.sizeOf(id);
    let bytes = order.reduce((sum, id) => sum + sizeOf(id), 0);
    while (order.length > 0 && (order.length > this.limits.maxCount || bytes > this.limits.maxBytes)) {
      const id = order.shift()!;
      bytes -= sizeOf(id);
      this.release(id);
      console.info(`[scene-base-switch] dropped the held bytes of ${id} (more than ${this.limits.maxCount} entries or ${this.limits.maxBytes} bytes kept beside the last marker).`);
    }
    // plan-2624: the bytes of an `editorReturn` cannot be baked again, and a save
    // drops the draft slot's stored entries — so they stay in memory too (within
    // the bound above), or a redo after "undo, save" would find nothing.
    const unbakeable = new Set([...inLog, ...inRedo].filter((m) => m.kind === 'editorReturn').map((m) => m.id));
    for (const id of [...this.held.keys()]) {
      if (id !== last && !unbakeable.has(id) && this.bases.has(id)) {
        this.componentKeysOf(id);
        this.held.delete(id);
      }
    }
  }

  /** Every marker id this cache knows bytes (or a failed store attempt) for. */
  private knownIds(): string[] {
    return [...new Set([...this.held.keys(), ...this.bases.entries.keys(), ...this.bases.failed])];
  }

  /** Let go of the bytes of `markerOpId`, in memory and in the store. */
  private release(markerOpId: string): void {
    this.held.delete(markerOpId);
    this.componentKeys.delete(markerOpId);
    this.integrationProblems.delete(markerOpId);
    // The entry a resumed draft stands on is the ROOT of this log, not a leftover.
    if (this.bases.entries.get(markerOpId)?.slot === this.host.rootBaseSlot()) this.bases.entries.delete(markerOpId);
    else this.bases.drop(markerOpId);
  }

  /** Make the bytes of the front marker `markerOpId` the root of the log (history cap). */
  private fold(markerOpId: string, previousRoot: ArrayBuffer | null): void {
    const done = (bytes: ArrayBuffer | null): void => {
      if (bytes) {
        this.folded = { markerId: markerOpId, bytes: previousRoot };
        this.store.adoptProjectedBaseBytes(bytes, true);
      } else {
        // The ops after this marker have no base once it leaves the log.
        this.rootLost = true;
      }
    };
    const inMemory = this.held.get(markerOpId);
    if (inMemory || !this.bases.has(markerOpId)) return done(inMemory ?? null);
    const reading = this.bases.read(markerOpId).then(done, () => done(null)).finally(() => {
      this.folding = null;
      this.reconcile();
    });
    this.folding = { markerId: markerOpId, done: reading };
  }

  stats(): SceneBaseSwitchStats {
    const ids = [...new Set([...this.held.keys(), ...this.bases.entries.keys()])];
    let bytes = 0;
    let memoryBytes = 0;
    for (const id of ids) bytes += this.held.get(id)?.byteLength ?? this.bases.sizeOf(id);
    for (const held of this.held.values()) memoryBytes += held.byteLength;
    return {
      held: ids.length,
      bytes,
      inMemory: this.held.size,
      stored: this.bases.entries.size,
      memoryBytes,
      inLog: this.document.ops.filter(isBaseSwitchOp).length,
      inRedo: this.document.redoBranch().filter(isBaseSwitchOp).length,
    };
  }

  /**
   * Apply a marker — the executor's entry (forward = integrate or redo, inverse =
   * undo). Rejects when the switch did not happen; the document then neither
   * records the op nor moves its stacks.
   * IMPLEMENTS BaseSwitchExecutor::applyBaseSwitch
   */
  async applyBaseSwitch(op: RvBaseSwitchOp, direction: 'forward' | 'inverse'): Promise<void> {
    const apply = await import('./scene-base-switch-apply');
    if (direction === 'forward') await apply.applyBaseSwitchForward(this, op);
    else await apply.applyBaseSwitchInverse(this, op);
  }

  /**
   * Integrate the placements `placementIds` (reference-node ids) as ONE marker.
   * Internal scene-projection entry used by `reference.integrate` and
   * `document.integrateReferences`. Resolves once the view shows the new base.
   * Core, persistence and projection tests may exercise this entry directly;
   * user actions dispatch through the command registry.
   */
  async integrate(placementIds: readonly string[], opts: { recursive?: boolean; all?: boolean } = {}): Promise<void> {
    const apply = await import('./scene-base-switch-apply');
    await apply.integrateReferences(this, placementIds, opts);
  }
}
