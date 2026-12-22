// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * projects-auto-open — should the dashboard open by itself at startup?
 * (plan-372 §2.12)
 *
 * plan-345 hung this on "the scene list is empty". That condition can no longer
 * ever be true: every session now has a project, and every project has at least
 * the sample scenes (F3). So the gate is rebuilt around a different question —
 * *did the session already say what to show?*
 *
 * The dashboard opens only when nothing else was asked for. Concretely, every
 * one of these must hold:
 *
 *   - no `?project=`, `?scene=` or `?model=` in the URL
 *   - no `defaultModel` in settings.json
 *   - the active project's manifest names no start document (plan-726 F3)
 *   - the mode is not locked (kiosk)
 *   - `projects.suppress` is not set
 *   - the boot restored nothing (plan-2578 fix 10: the remembered last model of
 *     a bare `/` reload carries none of the signals above, and the dashboard
 *     used to open over it) — decided only once the boot reported its outcome
 *
 * A boot that CONFIRMED an empty start (`emptyConfirmed`) outranks the two
 * configuration hints (`defaultModel`, the project's start document): they
 * named something that did not come on screen. Routing parameters, `suppress`
 * and the mode lock still keep the dashboard shut.
 *
 * The practical consequence is the one that matters: **every delivered customer
 * build either sets `defaultModel` or runs kiosk-locked**, so none of them
 * change behaviour. A customer opening their HMI must land in their machine,
 * not in a file browser.
 *
 * Pure and synchronous on purpose — it takes the state it needs as arguments so
 * it can be reasoned about, and tested, without a viewer.
 */

/** Everything the gate needs to know. */
export interface AutoOpenInputs {
  /** URL query string, e.g. `window.location.search`. */
  search: string;
  /** `settings.json` `defaultModel`, if any. */
  defaultModel?: string | null | undefined;
  /**
   * The ACTIVE PROJECT's own start document (`project.settings.defaultModel`),
   * if it names one (plan-726 F3).
   *
   * The second way a session says what to show, and it had to become one: since
   * plan-726 the public demo carries no global `defaultModel` at all — its
   * `project.json` is the boot SSOT — so the `defaultModel` field above is
   * empty on precisely the deployment that must never open a file browser.
   *
   * Treated exactly like `defaultModel` and checked in the same place, because
   * it answers the same question. The consequence is deliberate and wider than
   * the demo: ANY active project whose manifest names a start document now
   * keeps the dashboard shut, and eight private project manifests set that
   * field. Internal dev and QA flows that relied on the dashboard appearing by
   * itself will need `projects.force` or the dashboard button instead.
   */
  projectStartDocument?: string | null | undefined;
  /** True when the workspace mode is locked (kiosk deployment). */
  modeLocked: boolean;
  /** `projects.suppress` — never auto-open. */
  suppress?: boolean | undefined;
  /** `projects.force` — auto-open even with a default model. */
  force?: boolean | undefined;
  /**
   * The last session's project could not be restored at boot (grant lapsed or
   * folder unreadable — plan-702 Punkt 3). It no longer forces the dashboard:
   * {@link shouldAutoOpenProjects} ignores it, {@link startupProjectsAction}
   * turns it into a notice when something else is already on screen, or into
   * the project LIST when nothing else was named.
   */
  restoreFailed?: boolean | undefined;
  /**
   * The boot restored a document or model the session asked for (plan-2578
   * fix 10, `boot-document-outcome.ts`): a deep link, the remembered session,
   * the active scene, the last model, a start document or a pending CONNECT
   * project restore. Thomas 2026-12-01: the dashboard opens by itself ONLY when
   * there is really nothing to show — so this beats `force` as well.
   */
  restored?: boolean | undefined;
  /**
   * The boot CONFIRMED that nothing is on screen (outcome `empty`, plan-2578
   * fix 10, Codex round 2 finding 2) — distinct from "no boot report"
   * (`unknown`), where this stays false and the URL/config verdict applies
   * unchanged. A confirmed empty start outranks the configuration hints
   * (`defaultModel`, the project's start document): a configured start document
   * that put nothing on screen (a CONNECT project without an active document,
   * a start model that failed) must not leave a blank viewer without the
   * dashboard. Explicit routing (deep links), `suppress` and the mode lock
   * still win.
   */
  emptyConfirmed?: boolean | undefined;
  /** The boot's start routing has not finished yet: decide later ({@link startupProjectsAction} answers `wait`). */
  restorePending?: boolean | undefined;
}

/**
 * URL parameters that mean "the session already knows what to show".
 * `doc` joined on 2026-09-05: a `?doc=<id>` deep link (and the reserved
 * `?doc=new`) names its document as clearly as `?scene=` does, and the
 * dashboard used to open over it anyway.
 */
const ROUTING_PARAMS = ['project', 'scene', 'model', 'doc'] as const;

/**
 * True when the Projects dashboard should open itself at startup.
 *
 * Order matters: `suppress` is checked before `force` so a contradictory
 * configuration resolves to *not* showing a window, and `modeLocked` beats
 * `force` because a kiosk must never be talked into a project browser by a
 * stale config file.
 */
export function shouldAutoOpenProjects(inputs: AutoOpenInputs): boolean {
  if (inputs.suppress) return false;
  if (inputs.modeLocked) return false;

  const params = new URLSearchParams(inputs.search);
  // `?doc=new` is an explicit "give me an empty editor" (2026-09-05). It
  // outranks even `force` and a failed restore: the boot has already put a
  // fresh document on screen, and a dashboard over it would undo the request.
  if ((params.get('doc') ?? '').trim() === 'new') return false;
  // Never over a restored model (plan-2578 fix 10): not even `force` puts the
  // dashboard in front of what the session came back to.
  if (inputs.restored) return false;

  if (inputs.force) return true;
  // A failed boot-restore (`restoreFailed`) is NOT a reason to open: when the
  // session named a document and it loaded, that document stays on screen and
  // the failure is reported as a notice instead (`startupProjectsAction`).

  if (ROUTING_PARAMS.some(p => (params.get(p) ?? '').trim() !== '')) return false;
  // Nothing on screen, confirmed by the boot: stale configuration hints below
  // must not keep a blank viewer without the dashboard (plan-2578 fix 10).
  if (inputs.emptyConfirmed) return true;

  if ((inputs.defaultModel ?? '').trim() !== '') return false;
  if ((inputs.projectStartDocument ?? '').trim() !== '') return false;

  return true;
}

/** What the startup gate does with the dashboard and a failed boot-restore. */
export type StartupProjectsAction =
  /** Open the dashboard as before (nothing named, nothing failed). */
  | 'open'
  /** Open the dashboard on the project LIST: nothing else was named and the last project did not come back. */
  | 'open-list'
  /** Leave the model alone; show the restore failure as a notice with a "Reopen project" action. */
  | 'notice'
  /** The boot is still restoring: ask again once it reported its outcome (plan-2578 fix 10). */
  | 'wait'
  | 'none';

/**
 * The startup decision including the failed-restore case.
 *
 * - dashboard opens, restore failed -> `open-list` (the demo's folder view would
 *   say nothing about the project that is missing)
 * - dashboard stays shut, restore failed -> `notice` (never over a kiosk or a
 *   suppressed dashboard: those must not offer a project browser at all)
 * - the boot is still restoring -> `wait` (plan-2578 fix 10): the verdict is
 *   taken once the restore outcome is known, never before it
 */
export function startupProjectsAction(inputs: AutoOpenInputs): StartupProjectsAction {
  if (inputs.restorePending) return 'wait';
  if (shouldAutoOpenProjects(inputs)) return inputs.restoreFailed ? 'open-list' : 'open';
  if (inputs.restoreFailed && !inputs.suppress && !inputs.modeLocked) return 'notice';
  return 'none';
}

/** The user-facing text for a boot-restore failure. */
export function restoreFailureMessage(
  failure: { projectId: string; projectName?: string | undefined; reason: 'permission' | 'unreadable'; connectRefusal?: string },
): string {
  const name = failure.projectName ?? failure.projectId;
  if (failure.connectRefusal) return `The project "${name}" could not be restored. ${failure.connectRefusal}`;
  return failure.reason === 'permission'
    ? `The project "${name}" could not be restored — the folder permission has expired. Open it again to re-grant access.`
    : `The project "${name}" could not be restored — its folder is missing or unreadable. Open it again from its current location.`;
}
