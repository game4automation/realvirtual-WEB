// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * useStartupProjectsOpen — the Projects dashboard's one automatic open per
 * session (plan-372 §2.12, plan-702 Punkt 3), moved out of
 * `ProjectsDashboardHost` so it can be tested with the real dashboard in a
 * browser (plan-2578 fix 10).
 *
 * Thomas 2026-12-01 (binding): the dashboard opens by itself ONLY when there is
 * really nothing to show; after a reload, a deep link, a session restore or a
 * document switch it opens only on an explicit click or command. So the verdict
 * waits for the boot's restore outcome (`boot-document-outcome.ts`) instead of
 * being taken at mount, and a restored document keeps it shut
 * (`startupProjectsAction`). A document switch never reaches here: the decision
 * is taken once per session and never again.
 */

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { isInteractionLocked, subscribeUsageGate } from '../usage-gate';
import { isUseCaseEntry } from '../../rv-entry-intent';
import { getAppConfig } from '../rv-app-config';
import { isRecordingMode } from '../../recording-mode';
import { openProjectsDashboard } from './projects-dashboard-store';
import { restoreFailureMessage, startupProjectsAction } from './projects-auto-open';
import {
  getBootDocumentOutcome, hasBootProjectsOpenRequest, isStartupProjectsDecided, markStartupProjectsDecided,
  subscribeBootDocumentOutcome, takeRestoreFailurePresentation,
} from './boot-document-outcome';

export interface StartupRestoreFailure {
  projectId: string;
  projectName?: string | undefined;
  reason: 'permission' | 'unreadable';
  connectRefusal?: string;
}

export interface StartupProjectsOpenOptions {
  /** Workspace mode is locked (kiosk). */
  modeLocked: boolean;
  /** The boot-restore failure of the last session's project, read once when the verdict is taken. */
  readRestoreFailure(): StartupRestoreFailure | null;
  /** The active project's own start document, read once when the verdict is taken. */
  readProjectStartDocument(): string | null | undefined;
  /** A document is on screen and the restore failed: show the failure as a notice. */
  onRestoreNotice(notice: { projectId: string; text: string }): void;
  /** The dashboard opens after a failed restore: show the failure in it. */
  onRestoreWarning(warning: { projectId: string; text: string }): void;
}

export function useStartupProjectsOpen(opts: StartupProjectsOpenOptions): void {
  const usageLocked = useSyncExternalStore(subscribeUsageGate, isInteractionLocked, isInteractionLocked);
  const outcome = useSyncExternalStore(subscribeBootDocumentOutcome, getBootDocumentOutcome, getBootDocumentOutcome);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const { modeLocked } = opts;

  useEffect(() => {
    if (usageLocked) return;
    const o = optsRef.current;
    const cfg = getAppConfig();
    if (hasBootProjectsOpenRequest()) {
      // The boot routing asked for the dashboard itself: its waiter
      // (`openProjectsWhenBootSettled`) takes the open/shut verdict once every
      // restore settled and opens exactly when nothing was restored. The
      // restore-failure presentation stays here, independent of that verdict
      // (Codex round 3, finding 3): the warning and the LIST when the dashboard
      // opens, the notice when a model keeps it shut. Once per session.
      if (outcome === 'pending' || isRecordingMode() || isUseCaseEntry()) return;
      const failed = o.readRestoreFailure();
      if (!failed || !takeRestoreFailurePresentation()) return;
      const text = restoreFailureMessage(failed);
      if (outcome !== 'restored') {
        o.onRestoreWarning({ projectId: failed.projectId, text });
        openProjectsDashboard({ kind: 'projects' });
      } else if (!cfg.projects?.suppress && !modeLocked) {
        o.onRestoreNotice({ projectId: failed.projectId, text });
      }
      return;
    }
    // Once per boot, not once per mount: the host unmounts in Viewer mode and
    // a remount after an empty start must not open the dashboard again.
    if (isStartupProjectsDecided()) return;
    // Boot-restore failure (plan-702 Punkt 3): the last session's project did
    // not come back. It never forces the dashboard over a document that
    // loaded: with nothing named the LIST opens (one click re-grants), with a
    // document on screen the failure is a notice with a "Reopen project" action.
    const failure = o.readRestoreFailure();
    const action = startupProjectsAction({
      search: window.location.search,
      defaultModel: cfg.defaultModel,
      projectStartDocument: o.readProjectStartDocument(),
      modeLocked,
      suppress: cfg.projects?.suppress,
      force: cfg.projects?.force,
      restoreFailed: failure !== null,
      restored: outcome === 'restored',
      // Confirmed by the boot, unlike `unknown` (no boot report): it outranks
      // stale configuration hints (Codex round 2, finding 2).
      emptyConfirmed: outcome === 'empty',
      restorePending: outcome === 'pending',
    });
    // Still restoring: this effect runs again when the boot reports its outcome.
    if (action === 'wait') return;
    markStartupProjectsDecided();
    if (isRecordingMode() || isUseCaseEntry() || action === 'none') return;
    if (action === 'notice') {
      if (failure) o.onRestoreNotice({ projectId: failure.projectId, text: restoreFailureMessage(failure) });
      return;
    }
    if (failure) o.onRestoreWarning({ projectId: failure.projectId, text: restoreFailureMessage(failure) });
    if (action === 'open-list') openProjectsDashboard({ kind: 'projects' });
    else openProjectsDashboard();
  }, [modeLocked, usageLocked, outcome]);
}
