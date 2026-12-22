// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * open-recent-entry — the one chain behind a deliberate open of a document
 * (plan-478 F3, generalised by plan-509 and plan-513).
 *
 * ONE awaitable function, in this order and no other:
 *
 *   0. **the workspace switch lock** — shared with `requestMode`, so a click
 *      that arrives while a guarded switch is mid-dialog answers `'busy'`
 *      instead of starting a second switch behind it (R3-2);
 *   0.5 **unsaved scene work** — the same dialog every other document switch
 *      raises, asked before ANY mutation, same-project included (R3-1);
 *   1. **exit guards, before the project** — a FOREIGN project only, and only
 *      for what cannot be stale: the stored last mode (plan-513 SOL R2 F2);
 *   2. **project** — opened through `openProjectById`, awaited, with a real
 *      result contract;
 *   3. **the target mode, decided once** — from the live row, the demo status
 *      and the stored last mode (`effectiveOpenMode`), with the exit guards
 *      asked for exactly that transition unless step 1 already asked it;
 *   4. **document** — through the EXISTING editor handoff
 *      (`openDocumentAsWorkingScene`), which is handed the target and carries
 *      it out without asking again.
 *
 * ## One mode decision per open (plan-513)
 *
 * Until plan-513 three places decided in turn: `SceneStore.openDocument`
 * applied the row's declared mode, the editor handoff parked and came back,
 * and this chain set its target LAST. Each of those moves was a bare `setMode`
 * the chain had to predict (`firstDeparture`), and between them the workspace
 * passed through modes nobody asked for. Now the chain decides the target once,
 * after the project is open, and everything below it only executes: the
 * handoff opens with `modeDecidedByCaller`, so the row's mode is not applied a
 * second time.
 *
 * **The target is still reached through the promise, not an effect.** It may
 * be `viewer`, and `mode:viewer` unmounts the dashboard host
 * (`HMIShell.tsx:69`); a promise survives its caller's unmount, an effect keyed
 * on a pending ref does not (SOL R2 F2/F3 of plan-478).
 *
 * ## Which departure is asked about
 *
 * {@link plannedDeparture}: the target itself when it differs from the active
 * mode; when both are the editor, the handoff's PARK mode — an editor → editor
 * open leaves the editor to reload it, and the editor's guard must be asked
 * about that (plan-478 SOL R2 F1). Every real transition is asked exactly once.
 *
 * ## The in-flight lock
 *
 * Only questions hold the workspace switch lock. The opening set survives a
 * dashboard unmount and tracks activity, while the committed request owns the
 * load and any deferred mode switch.
 *
 * ## The re-check after the project open
 *
 * For a FOREIGN project the chain knows before the open only what the caller
 * stored — the last mode. The row's declared mode (and whether the project is
 * a demo) is read LIVE once the project is open; a transition step 1 did not
 * ask about gets its own ask then. A veto there answers `vetoed-after-open`:
 * the project is already switched and stays open, the document is not loaded,
 * the mode is left alone. The search index's copy of the declared mode never
 * enters a guard decision — it may be stale (plan-513 SOL R2 F2).
 */

import { prepareOpen, latestPreparedOpenId, type OpenRequest, owns, OpenSupersededError, type DocumentOpenContext } from '../../engine/rv-document-open';
import { type RecentBackend, type RecentDocumentEntry } from '../../project/rv-project-recents';
import {
  allowedModesOf,
  canPreferEmptyEditor,
  effectiveOpenMode,
  handoffParkMode,
  isModeAllowedForRow,
  plannedDeparture,
  restrictedOpenTarget,
} from '../../project/rv-document-mode';
import { openProjectById, preferredProjectTarget, type OpenProjectDeps, type OpenProjectTarget } from './open-project-by-id';
import { settleEditorSwitch, whenEditorLifecycleSettled } from '../../editor/rv-editor-lifecycle';
import { withOpenIntentMode } from '../../project/rv-project-recents-store';
import { relocatedBundledTarget } from '../../project/rv-relocated-documents';
import { isEditorSceneOpen } from '../scene/scene-store-open-owner';

export type OpenRecentResult =
  | 'opened'
  | 'superseded'
  | 'failed'
  | 'busy'
  | 'dirty-cancelled'
  | 'vetoed'
  /**
   * A veto AFTER the project open: the re-check vetoed, or the editor refused
   * its re-entry at the end of an editor → editor open. The project stays open.
   */
  | 'vetoed-after-open'
  | 'project-cancelled'
  | 'project-denied'
  | 'project-missing'
  | 'project-failed'
  | 'bad-target'
  | 'document-missing';

export interface OpenRecentModes {
  activeMode: string | null;
  readonly isSwitchLocked?: boolean;
  lockedMode?: string | null;
  has(id: string): boolean;
  list(): readonly { id: string }[];
  /** The modes the OPEN document allows (`ModeManager.available`). Optional for headless fakes. */
  available?(): readonly { id: string }[];
  /** A mode's descriptor - its `runtime` marks authoring modes, which no restriction forbids. */
  descriptor?(id: string): { runtime?: string } | undefined;
  setMode(id: string): void;
  switchMode?(id: string): boolean | Promise<boolean>;
  runExitGuards(to: string, token?: symbol): Promise<boolean>;
  /** The shared workspace switch lock (plan-478 R3-2). Null when held. */
  acquireSwitchLock(): symbol | null;
  releaseSwitchLock(token: symbol): void;
}

/**
 * What the chain opens — a recent, a model-search hit (plan-509), or a card of
 * the open project (plan-513).
 *
 * `lastMode` is the document's stored last-used mode (`rv-document-modes`),
 * resolved by the caller; it is the ONE input that may decide a guard question
 * before a foreign project is open. `indexedDeclaredMode` is the row's declared
 * mode as the caller's search index knows it — display only, never a guard
 * input, because the index may be stale (plan-513 SOL R2 F2).
 */
export interface OpenDocumentTarget {
  projectId: string;
  backend: RecentBackend;
  documentId: string;
  projectName: string;
  /** Stored last mode (from rv-document-modes), resolved by the caller. */
  lastMode?: string;
  /** Declared row mode as the caller knew it (search index); only a pre-open guess. */
  indexedDeclaredMode?: string;
  /** Explicit target mode ("Open in editor"); wins over the decision. */
  targetMode?: string;
  /** plan-2394 M5: the source a recent recorded (`handle:` / `connect:`); absent: a browser folder (rework 2). */
  sourceKey?: string;
}

/** Everything the chain needs except how a gone document is forgotten. */
export interface OpenChainBaseDeps extends OpenProjectDeps {
  modes: OpenRecentModes;
  openContext?: DocumentOpenContext | OpenRequest;
  /**
   * Is the project that is open right now a DEMO deployment?
   *
   * Asked AFTER the open, and asked of `project.kind`, not of the entry's
   * backend: `bundled` is not the same thing as demo — a deploy root carrying
   * a customer manifest is bundled too (`project-store.ts:1374-1402`,
   * SOL R2 F6a).
   */
  isDemoProject(): boolean;
  /** Live backend capability; absent means no automatic editor preference. */
  isProjectWritable?(): boolean;
  /** Read-only inspection, only asked when emptiness can affect the target. */
  isEmptyDocument?(documentId: string): Promise<boolean>;
  /** Already-known emptiness for a read-only hint, without another read. */
  knownEmptyDocument?(documentId: string): boolean;
  /**
   * The open project's documents — read from the STORE, not from React.
   *
   * `mode` is the row's own declared workspace mode — one of the inputs of the
   * target decision (plan-513), read live after the project open.
   */
  documents(): readonly { id: string; mode?: string; modes?: unknown }[];
  /**
   * `openDocumentAsWorkingScene` bound to the live viewer + scene store.
   *
   * Takes the chain's released token, decided target and committed context.
   * A refused editor re-entry returns false.
   */
  openDocument(documentId: string, switchToken?: symbol, targetMode?: string, openContext?: DocumentOpenContext): Promise<void | boolean>;
  /**
   * Ask about UNSAVED SCENE work before anything moves (plan-478 R3-1).
   *
   * The dashboard's own `trySwitch` sits in the host and wraps only the host's
   * own verbs; this chain calls the handoff directly, so without this
   * dependency a recents click walked straight past the unsaved-changes dialog
   * that every other document switch raises. Resolves `false` when the user
   * cancels. Optional, so a headless caller (MCP, a test) is not forced to
   * model a dialog it has no screen for.
   */
  confirmDiscardDirtyScene?(): Promise<boolean>;
  /** Surface a message to the user. */
  notify(message: string): void;
}

export interface OpenDocumentDeps extends OpenChainBaseDeps {
  /** Drop the caller's record of a document that has gone (F7 / plan-509 F6). */
  forget(projectId: string, documentId: string): void;
}

export interface OpenRecentDeps extends OpenChainBaseDeps {
  /** Drop a recent whose document has gone (F7), in the entry's own source (plan-2394). */
  forgetRecent(projectId: string, documentId: string, source: string | null | undefined): void;
}

/** `mode` when this build registers it, else null — an unknown mode is no target. */
function registered(mode: string | undefined, modes: OpenRecentModes): string | null {
  return mode && modes.has(mode) ? mode : null;
}

/** The target row's `modes` restriction (live, after the project open), or null. */
function liveRowAllowedOf(target: OpenDocumentTarget, deps: OpenChainBaseDeps): string[] | null {
  return allowedModesOf(deps.documents().find(d => d.id === target.documentId));
}

/** The mode the open project's own row for the target declares, or null. */
function liveRowModeOf(target: OpenDocumentTarget, deps: OpenChainBaseDeps): string | null {
  const row = deps.documents().find(d => d.id === target.documentId);
  return typeof row?.mode === 'string' && row.mode ? row.mode : null;
}

const opening = new Set<OpenRequest>();

/** Is a recents open running right now? This reports activity without blocking a new open. */
export function isOpeningRecent(): boolean {
  return opening.size > 0;
}

/**
 * A recent, through the shared chain — the wrapper the recents UI calls.
 *
 * The entry's own `mode` is history, not a target (plan-513): the caller reads
 * the document's last mode from `rv-document-modes` and hands it in.
 */
export async function openRecentEntry(
  entry: RecentDocumentEntry,
  deps: OpenRecentDeps,
  opts: { lastMode?: string | null; openContext?: DocumentOpenContext | OpenRequest } = {},
): Promise<OpenRecentResult> {
  const { forgetRecent, ...base } = deps;
  const openContext = opts.openContext ?? deps.openContext;
  return openProjectDocument({
    projectId: entry.projectId,
    backend: entry.backend,
    documentId: entry.documentId,
    projectName: entry.projectName,
    ...(opts.lastMode ? { lastMode: opts.lastMode } : {}),
    ...(entry.sourceKey ? { sourceKey: entry.sourceKey } : {}),
  }, { ...base, openContext, forget: (projectId, documentId) => forgetRecent(projectId, documentId, entry.sourceKey) });
}

/**
 * The chain: guards, project, target decision, document (plan-478, generalised
 * by plan-509, one mode decision since plan-513). Shared by recents, the model
 * search and the open project's cards.
 */
export async function openProjectDocument(
  entry: OpenDocumentTarget,
  deps: OpenDocumentDeps,
): Promise<OpenRecentResult> {

  const request = prepareOpen('document', entry.documentId, deps.openContext);
  if (!request.current()) return 'superseded';
  const { modes } = deps;
  const token = modes.acquireSwitchLock();
  if (token === null) return 'busy';
  // Keep the chain's token for the handoff, but hold a lock only while asking.
  modes.releaseSwitchLock(token);
  opening.add(request);
  const ask = async (to: string) => {
    request.check();
    const guardToken = modes.acquireSwitchLock();
    if (guardToken === null) return false;
    try {
      const allowed = await modes.runExitGuards(to, guardToken);
      request.check();
      return allowed;
    } finally { modes.releaseSwitchLock(guardToken); }
  };
  try {
    const recordedConnectId = entry.sourceKey?.startsWith('connect:') ? entry.sourceKey.slice('connect:'.length) : undefined;
    let projectTarget: OpenProjectTarget = {
      projectId: entry.projectId, backend: entry.backend,
      ...(recordedConnectId ? { connectFolderId: recordedConnectId } : entry.backend === 'folder' ? { browserFolder: true } : {}),
    };
    if (entry.backend === 'folder' && !entry.sourceKey?.startsWith('connect:') && deps.readyConnectFolderId !== undefined) {
      projectTarget = await preferredProjectTarget(projectTarget, deps);
      request.check();
    }
    const current = deps.currentProject();
    // Browser recents (including legacy entries) use ready CONNECT for the same project id.
    const currentConnect = current?.sourceKey?.startsWith('connect:') ? current.sourceKey : null;
    const sameSource = projectTarget.connectFolderId
      ? currentConnect === `connect:${projectTarget.connectFolderId}`
      : currentConnect === null;
    let sameProject = current !== null
      && current.id === entry.projectId
      && current.backend === entry.backend
      && sameSource;

    // (0.5) Unsaved SCENE work — before the mode guards and before any
    // mutation, including the same-project/same-mode case in which nothing
    // else in this chain would have asked the user anything at all.
    if (deps.confirmDiscardDirtyScene) {
      const dialogToken = modes.acquireSwitchLock();
      if (dialogToken === null) return 'busy';
      try {
        const allowed = await deps.confirmDiscardDirtyScene();
        request.check();
        if (!allowed) return 'dirty-cancelled';
      } finally { modes.releaseSwitchLock(dialogToken); }
    }

    // Resolve the requested demo before guards and missing checks. A remote
    // project already open under the same id still keeps its own manifest.
    if (entry.backend === 'bundled' && deps.store.getBundledRegistry && deps.store.getReadProvider) {
      const registry = deps.store.getBundledRegistry();
      if (entry.projectId === registry.demo().projectId) {
        const backend = sameProject ? deps.store.getReadProvider() : registry.demo().backend;
        const moved = await relocatedBundledTarget(backend, entry.documentId, registry);
        request.check();
        if (moved) {
          entry = { ...entry, ...moved };
          sameProject = current?.id === entry.projectId && current.backend === entry.backend;
        }
      }
    }

    const park = handoffParkMode(modes);
    const lastMode = registered(entry.lastMode, modes);
    /** The transition already asked about, so it is never asked twice. */
    let asked: string | null = null;

    const initialMode = modes.activeMode;
    if (!sameProject) {
      // (1) Before anything moves — but only from what cannot be stale: the
      // stored last mode. The index's declared mode stays out (SOL R2 F2): a
      // stale index must not veto an open the live row would have allowed.
      const guess = lastMode ?? modes.activeMode;
      const early = guess ? plannedDeparture(modes.activeMode, guess, park) : null;
      if (early !== null && !(await ask(early))) return 'vetoed';
      request.check();
      asked = early;

      // (2) The old editor's restore belongs to the old backend. Parking is
      // part of this open, so it must not retag the previous recent.
      const before = deps.store.getBackend?.();
      let parked = false;
      if (initialMode === 'editor') {
        // plan-2760 D15: reversible park before commitment
        if (!request.current()) return 'superseded';
        parked = await withOpenIntentMode(null, () => settleEditorSwitch(modes, park, request.current), request.current);
        if (!request.current()) return 'superseded';
        if (!parked) return 'vetoed';
      } else {
        await whenEditorLifecycleSettled();
        request.check();
      }
      // Project.
      const result = await openProjectById({
        ...projectTarget,
        projectId: entry.projectId,
        backend: entry.backend,
      }, deps, request);
      request.check();
      if (result === 'superseded') return 'superseded';
      if (result !== 'opened' && result !== 'already-open') {
        // No target was activated yet. Undo the temporary park if the project
        // could not open, keeping the previous document in its original mode.
        const canRestore = () => request.current() && request.openId === latestPreparedOpenId()
          && deps.store.getBackend?.() === before;
        if (parked && canRestore()) {
          await withOpenIntentMode(null, () => settleEditorSwitch(modes, 'editor', canRestore), canRestore);
          request.check();
        }
        if (result === 'cancelled') return 'project-cancelled';
        if (result === 'denied') return 'project-denied';
        if (result === 'missing') return 'project-missing';
        return 'project-failed';
      }
    }

    // (3) The ONE decision: the live row and the project's kind are readable
    // now. A demo takes no last mode (plan-478 stays).
    // The row's mode restriction (`documents[].modes`) is part of that decision:
    // a last mode the document forbids is no target, and when nothing names one
    // the active mode is kept only if the document allows it.
    const declaredMode = liveRowModeOf(entry, deps);
    const allowed = liveRowAllowedOf(entry, deps);
    const isAllowed = (m: string) =>
      isModeAllowedForRow(allowed, m, (id) => modes.descriptor?.(id)?.runtime);
    const isDemo = deps.isDemoProject();
    const mayPreferEditor = !entry.targetMode && modes.lockedMode === null
      && canPreferEmptyEditor({ lastMode, declaredMode, isDemo, has: m => modes.has(m), isAllowed });
    const writable = deps.isProjectWritable?.() === true;
    const emptyDocument = mayPreferEditor && writable
      ? await deps.isEmptyDocument?.(entry.documentId).catch(() => false) ?? false : false;
    request.check();
    if (mayPreferEditor && !writable && deps.knownEmptyDocument?.(entry.documentId)) {
      deps.notify('This document is empty; it is read-only, so it opens in the viewer.');
    }
    const decided = effectiveOpenMode({
      lastMode,
      declaredMode,
      isDemo,
      emptyDocument,
      has: (m) => modes.has(m),
      isAllowed,
    });
    const t = entry.targetMode;
    if (t && !(modes.has(t) && isAllowed(t))) return 'bad-target';
    const target = t ?? decided ?? restrictedOpenTarget({
      active: initialMode,
      declaredMode,
      allowed,
      has: (m) => modes.has(m),
      isAllowed,
    });
    const departure = target ? plannedDeparture(modes.activeMode, target, park) : null;
    if ((sameProject || initialMode !== 'editor') && departure !== null && departure !== asked
      && !(await ask(departure))) {
      // D16: a foreign project already adopted before this veto stays open.
      return sameProject ? 'vetoed' : 'vetoed-after-open';
    }

    request.check();
    // (4) Document — through the existing handoff, read off the STORE's
    // document list. The host's React snapshot is a frame behind at this point
    // and would still be describing the previous project.
    if (!deps.documents().some(d => d.id === entry.documentId)) {
      deps.forget(entry.projectId, entry.documentId);
      deps.notify('That document could not be found any more.');
      return 'document-missing';
    }
    // The handoff carries the target out — no mode step after it. Its only
    // way to say no is the editor refusing its own re-entry (editor → editor).
    const context = request.commit();
    const done = await deps.openDocument(entry.documentId, token, target ?? undefined, context);
    request.check();
    return done === false ? 'vetoed-after-open' : 'opened';
  } catch (error) {
    if (error instanceof OpenSupersededError || !request.current()) return 'superseded';
    const context = request.context;
    if (!context || isEditorSceneOpen(context)) throw error;
    const { failCurrentDocumentOpen } = await import('../scene/scene-store-open-failure');
    await failCurrentDocumentOpen(context, entry.documentId, error);
    return owns(context) ? 'failed' : 'superseded';
  } finally {
    opening.delete(request);
  }
}

/** Tests only. */
export function __resetOpenRecentInFlight(): void {
  opening.clear();
}
