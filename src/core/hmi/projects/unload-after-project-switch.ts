// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * unload-after-project-switch — the one answer to "a project switch succeeded,
 * what happens to the model on screen?" (decision Thomas, 2026-11-13: unload it).
 *
 * Shared by the two switch surfaces — the Projects dashboard and the MCP tool
 * `web_project_open` — so the rule cannot drift between a click and an agent.
 *
 * The sequence ({@link switchProjectThenUnload}):
 *
 *  1. **Asset editor open?** Its exit guard is asked first — the usual
 *     unsaved-changes prompt (decision Thomas 2026-11-13). Cancel = no switch:
 *     project, editor and model stay. MCP skips the prompt (it refused unsaved
 *     work already, or discarded it under `force`).
 *  2. **Leave the editor** into its park mode, then wait for its way back
 *     (`whenEditorLifecycleSettled`) — the editor restores the scene it
 *     borrowed, and the old backend must still own that document.
 *  3. **The open**, with the store's own unsaved-work guard inside it. A
 *     cancelled or failed open keeps the old model and re-enters the editor
 *     while the original backend is still active.
 *  4. **Unload** the model of the project that was left.
 *
 * The folder view of the new project is untouched: a click on a project shows
 * the project (ruling 2026-09-25); only the document of the project that was
 * left goes away. Nothing is opened in its place — resuming into a document is
 * the boot's job, and a reload now resolves the new project's start because
 * `?doc=` is gone.
 */

import { prepareOpen, latestPreparedOpenId, type OpenRequest, assertOwns, owns, type DocumentOpenContext } from '../../engine/rv-document-open';
import type { ProjectSwitchUnloadOutcome } from '../scene/scene-store';
import { withOpenIntentMode } from '../../project/rv-project-recents-store';
import { handoffParkMode } from '../../project/rv-document-mode';
import { settleEditorSwitch, whenEditorLifecycleSettled } from '../../editor/rv-editor-lifecycle';

/** The slice of `SceneStore` this needs. */
export interface ProjectSwitchUnloadTarget {
  unloadForProjectSwitch(openContext?: DocumentOpenContext): Promise<ProjectSwitchUnloadOutcome>;
}

/** The slice of `ModeManager` the editor departure needs. */
export interface ProjectSwitchModes {
  activeMode?: string | null;
  list?(): readonly { id: string }[];
  available?(): readonly { id: string }[];
  /** Ask the exit guards of the active mode without switching. */
  runExitGuards?(to: string): boolean | Promise<boolean>;
  /** Lift the leaving document's mode restriction before the departure. */
  setRestriction?(restriction: null): void;
  switchMode?(id: string, context?: { current?: () => boolean }): boolean | Promise<boolean>;
  setModeAsync?(id: string, context?: { current?: () => boolean }): Promise<boolean>;
  setMode?(id: string, context?: { current?: () => boolean }): void;
}

/** The slice of `RVViewer` this needs. */
export interface ProjectSwitchViewerLike {
  modes?: ProjectSwitchModes | null;
}

/**
 * Has the open project changed? Identity is the BACKEND object the store
 * adopted: every adopt creates a new one, and an open that found the project
 * already open (the bundled re-publish) keeps the old one. The id alone is not
 * enough — DemoRealvirtual exists under one id as the bundled fallback and as a
 * linked folder, and that hop IS a switch.
 */
export function projectSwitched(before: unknown, after: unknown): boolean {
  return after != null && before !== after;
}

/**
 * Unload the previous project's model after a successful switch.
 *
 * Refused while the asset editor is STILL the active mode (its departure was
 * refused): the editor authors the tree on screen, and clearing it under the
 * editor would be the half-switch this step exists to end.
 */
export async function unloadAfterProjectSwitch(
  sceneStore: ProjectSwitchUnloadTarget | null | undefined,
  viewer: ProjectSwitchViewerLike | null | undefined,
  inherited?: DocumentOpenContext,
): Promise<ProjectSwitchUnloadOutcome> {
  if (!sceneStore) return { unloaded: false, previousDoc: null, reason: 'no-scene-store' };
  if (viewer?.modes?.activeMode === 'editor') {
    return { unloaded: false, previousDoc: null, reason: 'editor-open' };
  }
  if (inherited) assertOwns(inherited);
  return sceneStore.unloadForProjectSwitch(inherited);
}

/** Where the open project's identity is read before and after the open. */
export interface ProjectSwitchStoreLike {
  getBackend(): unknown;
  boundSceneDrafts?(): readonly unknown[];
  guardPlannerArrival?(): Promise<boolean>;
}

/**
 * What happened to an open asset editor on the way: `closed` after a switch,
 * `cancelled` when its own prompt was cancelled (nothing ran), `kept` when the
 * open itself was cancelled or failed (the editor was restored).
 */
export type ProjectSwitchEditorOutcome = 'not-open' | 'closed' | 'cancelled' | 'kept';

export interface ProjectSwitchOptions {
  /**
   * Ask the editor's exit guard (the unsaved-changes prompt) before anything
   * happens. The dashboard does; MCP does not — an agent cannot answer a
   * dialog, and its own refusal / `force` discard already settled the question.
   */
  askEditor?: boolean;
  openContext?: DocumentOpenContext | OpenRequest;
}

/** The mode the editor is left into: the one spelling the document handoff uses. */
function editorParkMode(modes: ProjectSwitchModes): string {
  return handoffParkMode({
    list: () => modes.list?.() ?? [],
    ...(modes.available ? { available: () => modes.available!() } : {}),
  });
}

/**
 * Run one project open and, ONLY when it succeeded AND changed the open
 * project, unload the model the editor returned before that open. The one
 * sequence every switch surface runs (dashboard row click, Add,
 * `web_project_open`) — see the module comment for the order and why.
 *
 * `succeeded` maps the open's own answer onto "the switch happened": `true` for
 * the store verbs, `'opened'` for `openProjectById`. `result` is null only when
 * the editor's prompt was cancelled and the open never ran.
 */
export async function switchProjectThenUnload<R>(
  store: ProjectSwitchStoreLike,
  open: (openContext: OpenRequest) => Promise<R>,
  succeeded: (result: R) => boolean,
  sceneStore: ProjectSwitchUnloadTarget | null | undefined,
  viewer: ProjectSwitchViewerLike | null | undefined,
  opts: ProjectSwitchOptions = {},
): Promise<{ result: R | null; unload: ProjectSwitchUnloadOutcome | null; editor: ProjectSwitchEditorOutcome }> {
  const request = prepareOpen('project-switch', 'project switch', opts.openContext);
  const modes = viewer?.modes ?? null;
  const editorOpen = modes?.activeMode === 'editor';
  const park = editorOpen && modes ? editorParkMode(modes) : null;
  const quiet = (result: R | null, editor: ProjectSwitchEditorOutcome) => ({ result, unload: null, editor });
  const unchanged = editorOpen ? 'kept' : 'not-open';
  let editor: ProjectSwitchEditorOutcome = unchanged;
  try {
    request.check();
    if (editorOpen && modes && park && opts.askEditor && modes.runExitGuards) {
      const allowed = await modes.runExitGuards(park);
      if (!request.current()) return quiet(null, unchanged);
      if (!allowed) return quiet(null, 'cancelled');
    }
    // Discard needs the bound draft frame while the editor still owns its stack.
    if (editorOpen && opts.askEditor && store.boundSceneDrafts?.().length && store.guardPlannerArrival) {
      const allowed = await store.guardPlannerArrival();
      if (!request.current()) return quiet(null, unchanged);
      if (!allowed) return quiet(null, 'cancelled');
    }
    const before = store.getBackend();
    if (editorOpen && modes && park) {
      // plan-2760 D15: reversible park before commitment
      if (!request.current()) return quiet(null, 'kept');
      const parked = await withOpenIntentMode(null, () => settleEditorSwitch(modes, park, request.current), request.current);
      if (!request.current()) return quiet(null, parked ? 'closed' : 'kept');
      if (!parked) return quiet(null, 'cancelled');
      editor = 'closed';
    } else await whenEditorLifecycleSettled();
    if (!request.current()) return quiet(null, editor);

    let result: R;
    try {
      result = await open(request);
    } finally {
      const canRestore = () => request.current() && request.openId === latestPreparedOpenId() && store.getBackend() === before;
      if (editorOpen && modes && canRestore()) {
        const restored = await withOpenIntentMode(null, () => settleEditorSwitch(modes, 'editor', canRestore), canRestore);
        if (canRestore() && restored) editor = 'kept';
      }
    }
    if (!request.current()) return quiet(result, editor);
    if (!succeeded(result) || !projectSwitched(before, store.getBackend())) return quiet(result, editor);
    const openContext = request.commit();
    try {
      const unload = await unloadAfterProjectSwitch(sceneStore, viewer, openContext);
      if (!owns(openContext)) return quiet(result, editor);
      return { result, unload, editor };
    } catch (error) {
      if (!owns(openContext)) return quiet(result, editor);
      throw error;
    }
  } catch (error) {
    if (!request.current()) return quiet(null, editor);
    throw error;
  }
}
