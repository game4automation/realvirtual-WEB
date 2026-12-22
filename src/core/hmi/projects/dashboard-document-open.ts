// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { documentOpenContext, assertOwns, owns, type DocumentOpenContext } from '../../engine/rv-document-open';
import type { TieredDocumentEntry } from '../../project/rv-project-tiers';
import { needsTermsForAction, requireTermsForAction } from '../usage-gate';
import { documentBase, sceneDocumentBase, setOpenDocumentBase } from '../../editor/active-asset-store';
import * as pendingOpen from '@rv-private/plugins/asset-editor/shared/pending-open-store';
import { whenEditorLifecycleSettled } from '../../editor/rv-editor-lifecycle';
import { markEditorSceneOpen } from '../scene/scene-store-open-owner';
import { withOpenIntentMode } from '../../project/rv-project-recents-store';
import { handoffParkMode } from '../../project/rv-document-mode';
import { documentById } from './dashboard-documents';

/** What {@link openDocumentAsWorkingScene} needs of the viewer — the mode manager. */
export interface WorkingSceneOpenModes {
  activeMode: string | null;
  list(): readonly { id: string }[];
  /** The modes the open document allows (`ModeManager.available`). Optional for test doubles. */
  available?(): readonly { id: string }[];
  /**
   * Lift the LEAVING document's mode restriction (`documents[].modes`) before a
   * switch made on the way to another document - see case (a) of
   * `runHandoff`. The load installs the new document's own restriction.
   */
  setRestriction?(restriction: null): void;
  setMode(id: string, context?: { current?: () => boolean }): void;
  /**
   * The awaited switch (plan-652): resolves once the mode is committed, after its
   * on-demand feature loaded. Optional so test doubles without it keep working.
   */
  setModeAsync?(id: string, context?: { current?: () => boolean }): Promise<boolean>;
  /** Sync when nothing has to load, a promise otherwise (plan-652 Phase 4). Optional like setModeAsync. */
  switchMode?(id: string, context?: { current?: () => boolean }): boolean | Promise<boolean>;
  /** A caller may own a switch token. Recents release theirs before loading. */
  readonly isSwitchLocked?: boolean;
  holdsSwitch?(token?: symbol): boolean;
  subscribe?(listener: () => void): () => void;
  requestMode(id: string, token?: symbol, current?: () => boolean): unknown;
}

/** Wait only for a foreign switch. The caller must recheck ownership on wakeup. */
function whenSwitchUnlocked(modes: WorkingSceneOpenModes, token?: symbol): Promise<void> | undefined {
  if (!modes.isSwitchLocked || modes.holdsSwitch?.(token) !== false) return;
  const subscribe = modes.subscribe;
  if (!subscribe) return;
  return new Promise<void>(resolve => {
    const unsubscribe = subscribe.call(modes, () => {
      if (modes.isSwitchLocked) return;
      unsubscribe();
      // Let the caller of an awaited exit guard commit its accepted open first.
      queueMicrotask(resolve);
    });
  });
}

/**
 * `setMode` that WAITS for the switch (plan-652 section 2.4.4). The handoff's next step -
 * `openScene`, or the pending asset the editor's activation reads - assumes the
 * mode has changed; a lazy target (the Editor) would otherwise switch later, outside
 * the `withOpenIntentMode` scope (plan-478 F1b).
 */
function setModeAwaited(modes: WorkingSceneOpenModes, id: string, context: DocumentOpenContext): Promise<unknown> | undefined {
  assertOwns(context);
  const admission = { current: () => owns(context) };
  const checked = (result: Promise<unknown>) => result.then(value => { assertOwns(context); return value; });
  // An ordinary switch (no feature to load) stays SYNCHRONOUS - no promise, so the caller
  // adds no turn between leaving the editor and `openScene` (plan-478 ordering,
  // recent-documents-open-chain R3-3/4). Only a lazy target hands back a promise.
  if (typeof modes.switchMode === 'function') {
    const result = modes.switchMode(id, admission);
    assertOwns(context);
    return result === true ? undefined : checked(Promise.resolve(result));
  }
  if (typeof modes.setModeAsync === 'function') return checked(modes.setModeAsync(id, admission));
  modes.setMode(id, admission);
  assertOwns(context);
  return undefined;
}

/**
 * Open a document row as the working scene — including the EDITOR handoff.
 *
 * Exported (and separated from the host's `openDocumentRow` callback) so the handoff
 * contract is testable; the host wraps it in its dirty guard and dashboard
 * dismissal, which stay UI concerns.
 *
 * A double-click with the EDITOR active must put the clicked document INTO the
 * editor. The editor resolves what it shows only on mode activation
 * (`_resolveOpenPlan`), so with the mode already active the load would swap
 * the viewport model while the editor kept its old document — header, op log
 * and edits all pointing at the previous asset. Leave before the load
 * (releases the old binding) and re-enter after the identity is published, so
 * the open plan binds the document this click names — the same
 * leave-and-re-enter `web_editor_open` uses. The re-entry carries the identity
 * as an EXPLICIT pending open (same as `openAssetInEditor`): a plain re-entry
 * lets a recoverable crash draft of ANOTHER document silently open instead of
 * the document this click names; with the pending set, a conflicting draft is
 * asked about instead of winning by default.
 *
 * After the load the identity is published exactly as `openModel` does
 * (plan-711 F1): `SceneStore._loadIntoWorkspace` already recorded the same
 * identity on the way through — this is the call site the plan names, written
 * through the SAME constructor so the two can only agree. The name comes from
 * the row the user clicked, read off THE one list since plan-716 Phase 5 (F8);
 * without a row the funnel's write stands rather than being overwritten with a
 * guess. The resume pair is NOT written here (plan-702 Phase 3): the
 * `SceneStore.openDocument` funnel writes it itself, with alias tolerance this
 * call site never had.
 */
/**
 * Which mode the handoff parks in while the load runs.
 *
 * Exported because a caller that must clear the exit guards BEFORE the handoff
 * runs (the recents chain, plan-478) has to name the mode the handoff will
 * depart to — and two spellings of "the first non-editor mode" is how the
 * guard check and the actual departure start to disagree.
 */
export function handoffExitTarget(modes: {
  list(): readonly { id: string }[];
  available?: () => readonly { id: string }[];
}): string {
  // The one spelling lives beside the chain's guard rule (plan-513).
  return handoffParkMode(modes);
}

/** What the handoff needs of the scene store. */
export interface WorkingSceneStore {
  documentProjectId?(): string | null;
  openScene(id: string, opts?: { modeDecidedByCaller?: boolean; openContext?: DocumentOpenContext }): Promise<void>;
  openDocument?: WorkingSceneStore['openScene'];
}

/**
 * Handoffs run ONE AT A TIME (plan-478 R3-2).
 *
 * Two overlapping handoffs interleave three shared things — the mode manager,
 * the scene store's single workspace, and the recents ring's intent scope — and
 * the second one to START is routinely the first to FINISH (a small document
 * loads while a large one is still decoding). Serialising them is cheaper than
 * making each of those three safe against interleaving, and it is what the
 * user already believes is happening: a double-click means "open this instead",
 * never "open both".
 *
 * A failed handoff must not poison the queue, so the tail is the SETTLED
 * promise; the caller still gets the rejection through `run`.
 */
let handoffQueue: Promise<unknown> = Promise.resolve();

/**
 * `targetMode` (plan-513) is the mode the open chain has DECIDED this open ends
 * in, with its exit guards already asked. A refusal returns false. An open
 * superseded while queued or running rejects with OpenSupersededError.
 */
export function openDocumentAsWorkingScene(
  viewer: { modes: WorkingSceneOpenModes },
  sceneStore: WorkingSceneStore,
  documents: readonly TieredDocumentEntry[],
  id: string,
  switchToken?: symbol,
  targetMode?: string,
  inherited?: DocumentOpenContext,
): Promise<boolean> {
  const context = documentOpenContext(id, inherited);
  if (viewer.modes.activeMode !== 'editor' && targetMode !== 'editor') {
    return openOwnedWorkingScene(viewer.modes, sceneStore, documents, id, targetMode, context);
  }
  markEditorSceneOpen(context);
  const run = handoffQueue.then(() =>
    runHandoff(viewer.modes, sceneStore, documents, id, context, switchToken, targetMode));
  handoffQueue = run.then(() => undefined, () => undefined);
  return run;
}

/** One intent spans departure, the editor's teardown, the load and any re-entry. */
async function runHandoff(
  modes: WorkingSceneOpenModes,
  sceneStore: WorkingSceneStore,
  documents: readonly TieredDocumentEntry[],
  id: string,
  context: DocumentOpenContext,
  switchToken?: symbol,
  target?: string,
): Promise<boolean> {
  assertOwns(context);
  const wasEditor = modes.activeMode === 'editor';
  const enterEditor = target === 'editor' || (target === undefined && wasEditor);
  if (enterEditor && needsTermsForAction()) {
    const allowed = await requireTermsForAction('Open the editor');
    assertOwns(context);
    if (!allowed) return false;
  }

  const current = () => owns(context);
  let owned: ReturnType<typeof pendingOpen.setPendingAssetOpen> | undefined;
  let completed = false;
  try {
    const result = await withOpenIntentMode(target ?? (wasEditor ? 'editor' : null), async () => {
      if (wasEditor) {
        if (target !== undefined && target !== 'editor') {
          // (a) Leave straight into the new document's mode. Its restriction
          // replaces the old one during the load.
          modes.setRestriction?.(null);
          const pending = setModeAwaited(modes, target, context); if (pending && await pending === false) return false;
        } else {
          // (c) Park before reloading the editor, including an undecided open.
          const pending = setModeAwaited(modes, handoffExitTarget(modes), context); if (pending && await pending === false) return false;
        }
        assertOwns(context);
      }
      await whenEditorLifecycleSettled();
      assertOwns(context);
      await sceneStore.openScene(id, { modeDecidedByCaller: target !== undefined, openContext: context });
      assertOwns(context);
      const row = documentById(documents, id);
      if (row) {
        const projectId = sceneStore.documentProjectId?.();
        assertOwns(context);
        setOpenDocumentBase(sceneDocumentBase(id, row.name, projectId));
        if (enterEditor) {
          assertOwns(context);
          owned = pendingOpen.setPendingAssetOpen(documentBase(id, row.name, row.path, projectId));
        }
      }
      assertOwns(context);
      if (enterEditor && wasEditor) {
        // A newer dialog can still be cancelled, leaving this handoff in charge.
        for (;;) {
          const wait = whenSwitchUnlocked(modes, switchToken);
          if (!wait) break;
          await wait;
          assertOwns(context);
        }
        // Re-entry asks the park mode's guard and must finish inside the intent scope.
        const allowed = await modes.requestMode('editor', switchToken, current);
        assertOwns(context);
        return allowed !== false;
      }
      if (enterEditor) {
        // (b) Activation consumes the pending asset published above.
        const pending = setModeAwaited(modes, 'editor', context); if (pending && await pending === false) return false;
      } else if (target && modes.activeMode !== target) {
        // Settle (a) again if a store notification reinstalled the old restriction,
        // or switch after loading if the editor was already parked at queue entry.
        const pending = setModeAwaited(modes, target, context); if (pending && await pending === false) return false;
      }
      assertOwns(context);
      return true;
    }, current);
    assertOwns(context);
    completed = result;
    return result;
  } finally {
    if (owned && (!completed || !current())) pendingOpen.takePendingAssetOpen(owned);
  }
}

async function openOwnedWorkingScene(
  modes: WorkingSceneOpenModes, sceneStore: WorkingSceneStore, documents: readonly TieredDocumentEntry[],
  id: string, target: string | undefined, context: DocumentOpenContext,
): Promise<boolean> {
  return withOpenIntentMode(target ?? null, async () => {
    assertOwns(context);
    await whenEditorLifecycleSettled();
    assertOwns(context);
    const row = documentById(documents, id);
    const modeDecidedByCaller = target !== undefined;
    const options = { modeDecidedByCaller, openContext: context };
    if (row && sceneStore.openDocument) await sceneStore.openDocument(id, options);
    else await sceneStore.openScene(id, options);
    assertOwns(context);
    if (row) setOpenDocumentBase(sceneDocumentBase(id, row.name, sceneStore.documentProjectId?.()));
    if (target && modes.activeMode !== target) {
      const pending = setModeAwaited(modes, target, context); if (pending && await pending === false) return false;
      assertOwns(context);
    }
    return true;
  }, () => owns(context));
}

