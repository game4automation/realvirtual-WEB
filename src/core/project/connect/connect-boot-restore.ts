// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-boot-restore — reopen the CONNECT project folder of the last session, AFTER the boot
 * (plan-2394 M4, orchestrator decision 2026-11-25).
 *
 * The boot never waits for CONNECT. It resolves and loads the fallback project exactly as it does
 * for a browser folder whose grant lapsed (My Workspace or the deploy's project, with its start
 * model). Once that start model is ready, this module asks CONNECT for the link (bounded by the
 * discovery deadline) and switches to it through the existing lifecycle:
 *
 *  - the captured link id, or a ready link matching a failed browser target's project id, is opened
 *    (no dialog, no prompt), through the same dirty guard; the
 *    mutable last-project record is not read again;
 *  - `switchProjectThenUnload()` then unloads the model of the fallback project, exactly as a
 *    dashboard switch does (decision 2026-11-13), so nothing of the fallback project is shown, saved
 *    or cached as the CONNECT project's content;
 *  - the CONNECT project's document is then opened, resolved as the boot resolves it for a browser
 *    folder: the last document of this project, its active document, its start document — and the
 *    project's dashboard when none of them names a document (B2, stability test 2026-12-09).
 *
 * What the user sees: the fallback project during discovery (up to 3 s), then one metadata request,
 * followed by the CONNECT project with its active document. When the user has already started
 * work in the fallback project, or CONNECT does not answer or no longer lists the link, nothing is
 * switched; the Projects list shows the CONNECT row with its state. The same holds when the user
 * opened any project meanwhile (the open generation captured at scheduling changed): the restore
 * yields and is not tried again. It runs at most once per boot.
 */

import { prepareOpen, currentOpenIntent, owns, type DocumentOpenContext } from '../../engine/rv-document-open';
import { getProjectStore } from '../project-store';
import { getSceneStore } from '../../hmi/scene/scene-store-singleton';
import { switchProjectThenUnload } from '../../hmi/projects/unload-after-project-switch';
import { findStartDocument } from '../rv-project-documents';
import { projectStartDocumentCandidates, resolveResumeTarget, type RememberedSession, type ResumeInputs } from '../rv-project-open';
import { readRememberedSession } from '../rv-project-resume-store';
import type { RvDocumentEntry, RvProject } from '../rv-project-types';
import { connectFolderHandleFor, loadConnectProjectFolders, openConnectFolderHandle } from './connect-project-folders';
import type { RVViewer } from '../../rv-viewer';

export type ConnectBootRestoreResult = 'opened' | 'skipped-unsaved-work' | 'unavailable' | 'abandoned';

export interface ConnectBootRestoreDeps {
  /** Shows the dashboard when the restored project has nothing to open (the boot's own gate). */
  showDashboard?: () => void;
  scheduledId?: number;
  onSwitch?: (context: DocumentOpenContext) => void;
}

export async function restoreConnectProjectAfterBoot(
  viewer: Pick<RVViewer, 'modes'> & { whenSceneReady?: () => Promise<void> },
  target: string | { projectId: string },
  generation: number,
  deps: ConnectBootRestoreDeps = {},
): Promise<ConnectBootRestoreResult> {
  const store = getProjectStore();
  const scheduledId = deps.scheduledId ?? currentOpenIntent()?.id ?? 0;
  const userOpened = () => store.projectOpenGeneration !== generation || (currentOpenIntent()?.id ?? 0) !== scheduledId;
  if (userOpened()) return 'abandoned';
  await viewer.whenSceneReady?.().catch(() => undefined);
  if (userOpened()) return 'abandoned';
  if (store.hasUnsavedWork() || store.hasUnpersistedWork()) return 'skipped-unsaved-work';
  // Discovery is bounded by the 3 s list deadline; the user may open something meanwhile.
  const handle = await (async () => {
    if (typeof target === 'string') return connectFolderHandleFor(target);
    const listed = await loadConnectProjectFolders();
    const row = listed.status === 'available'
      ? listed.rows.find(r => r.projectId === target.projectId && r.state === 'ready') : null;
    return row ? openConnectFolderHandle(row) : null;
  })().catch(() => null);
  const hasManifest = handle ? await handle.getFileHandle('project.json').then(() => true, () => false) : false;
  if (userOpened()) return 'abandoned';
  if (!handle || !hasManifest) return 'unavailable';
  if (store.hasUnsavedWork() || store.hasUnpersistedWork()) return 'skipped-unsaved-work';
  const sceneStore = getSceneStore();
  const request = prepareOpen('project-switch', typeof target === 'string' ? target : target.projectId);
  let abandoned = false;
  const { result } = await switchProjectThenUnload(
    store,
    async openContext => {
      if (store.projectOpenGeneration !== generation) { abandoned = true; return false; }
      return store.openProjectFolder(handle, { skipPermissionRequest: true, connectRestore: true, openContext });
    },
    ok => ok === true,
    sceneStore,
    viewer as never,
    { askEditor: true, openContext: request },
  ).finally(() => { if (request.context) deps.onSwitch?.(request.context); });
  if (abandoned || !request.current()) return 'abandoned';
  const openContext = request.context;
  if (!result || !openContext) return 'unavailable';
  const project = store.getProject();
  const doc = connectRestoreDocument(project, readRememberedSession(project?.id), {
    modeLocked: (viewer.modes as { lockedMode?: string | null } | null | undefined)?.lockedMode != null,
  });
  if (doc && sceneStore) {
    await sceneStore.openDocument(doc.id, { openContext: { ...openContext, completeOnLoad: true } }).catch(async e => {
      const { reportOpenFailure } = await import('../../hmi/open-failure-report');
      reportOpenFailure(openContext, { kind: 'document', name: doc.name ?? doc.id, reason: e });
    });
  } else if (!doc) {
    // No target: the project's dashboard, never the empty scene the switch unloaded to.
    if (deps.showDashboard) deps.showDashboard();
    else { const dashboard = await import('../../hmi/projects/projects-dashboard-store'); if (owns(openContext)) dashboard.openProjectsDashboard(); }
  }
  return 'opened';
}

/**
 * Which document the restored CONNECT project opens (stability test 2026-12-09, B2).
 *
 * The boot's own resolution (`resolveResumeTarget`), not a second one: the document this
 * project was last left on in this browser (the remembered pair), then the project's
 * `activeSceneId`, then its start document (`settings.start.document`, else
 * `settings.defaultModel`). The URL is not consulted — the address bar belonged to the fallback
 * project and the switch has already taken `?doc=` out of it. A stage that names no document of
 * this manifest falls through to the next one; null means "show the dashboard".
 *
 * Before, only `activeSceneId` was tried, which a CONNECT project usually does not carry, so a
 * start without an address after a CONNECT session ended on the empty scene.
 */
export function connectRestoreDocument(
  project: RvProject | null | undefined,
  remembered: RememberedSession | null,
  opts: { modeLocked?: boolean } = {},
): RvDocumentEntry | null {
  if (!project) return null;
  const projectActive = typeof project.activeSceneId === 'string' ? project.activeSceneId : null;
  // `settings.start.document` and `settings.defaultModel` are two start candidates, each tried
  // on its own (as `resolveHostedBoot` does): a dead start document must not hide a valid
  // `defaultModel`, and in a kiosk (where the start comes first) neither may hide `activeSceneId`.
  const starts = projectStartDocumentCandidates(project);
  const stages: Array<Pick<ResumeInputs, 'remembered' | 'projectActive'>> = [
    { remembered, projectActive },
    { remembered: null, projectActive },
    { remembered: null, projectActive: null },
  ];
  for (const stage of stages) {
    for (const defaultModel of starts) {
      const target = resolveResumeTarget({
        search: '',
        ...stage,
        defaultModel,
        modeLocked: opts.modeLocked === true,
        demoProject: project.kind === 'demo',
      });
      const doc = findStartDocument(project, target.asset);
      if (doc) return doc;
    }
  }
  return null;
}
