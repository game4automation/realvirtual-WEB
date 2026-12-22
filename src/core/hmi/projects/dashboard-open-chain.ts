// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { prepareOpen, OpenSupersededError, type OpenRequest } from '../../engine/rv-document-open';
import { hasReportedOpenFailure } from '../open-failure-report';
import type { OpenRecentResult } from './open-recent-entry';
import { closeProjectsDashboard } from './projects-dashboard-store';
import { isEditorSceneOpen } from '../scene/scene-store-open-owner';

/** Reserve click order before lookup. A refused dialog must leave the running load in charge. */
export function dashboardOpenContext(label: string, modes: { readonly isSwitchLocked?: boolean },
  dialog: boolean): OpenRequest | undefined {
  return dialog || modes.isSwitchLocked ? undefined : prepareOpen('document', label);
}

export async function pickAndAddFolder(
  pickFolder: (key: string) => Promise<FileSystemDirectoryHandle | null>,
  add: (dir: FileSystemDirectoryHandle) => Promise<void>,
): Promise<void> {
  const dir = await pickFolder('rv-project-pick');
  if (!dir) return;                // cancelled, or already explained by pickFolder
  await add(dir);
}

export type DashboardOpen = (request: OpenRequest, lastMode?: string | null) => Promise<OpenRecentResult>;

// Busy covers the mode lookup too. A row opened via trySwitch never takes it over.
const latestChain = new WeakMap<object, OpenRequest>();

export function runDashboardOpenChain(run: DashboardOpen, lookup: (() => Promise<string | null | undefined>) | undefined,
  label: string, viewer: { modes: { activeMode: string | null; readonly isSwitchLocked?: boolean } },
  setRecentBusy: (busy: boolean) => void, setMessage: (message: string) => void, dialog = false,
): void {
  const request = dashboardOpenContext(label, viewer.modes, dialog);
  if (!request) return;
  latestChain.set(viewer.modes, request);
  setRecentBusy(true);
  void (async () => {
    try {
      const lastMode = lookup ? await lookup() : undefined;
      if (viewer.modes.isSwitchLocked || !request.current()) return;
      const result = await run(request, lastMode);
      if (!request.current()) return;
      if (result === 'opened') {
        closeProjectsDashboard();
      } else if (result === 'project-denied') {
        setMessage('Access to that project folder was not granted.');
      } else if (result === 'project-missing') {
        if (hasReportedOpenFailure(request)) return;
        setMessage('That project folder could not be found.');
      }
      // `busy`, `vetoed`, `vetoed-after-open`, `dirty-cancelled`,
      // `project-cancelled`, `project-failed` and `document-missing` are silent here: each is
      // either the user's own answer to a prompt they just saw, or already
      // reported by the chain.
    } catch (error) {
      if (error instanceof OpenSupersededError || !request.current() || hasReportedOpenFailure(request)) return;
      const openContext = request.context;
      if (!openContext || isEditorSceneOpen(openContext)) setMessage(String(error));
      else {
        const { failCurrentDocumentOpen } = await import('../scene/scene-store-open-failure');
        await failCurrentDocumentOpen(openContext, label, error);
      }
    } finally {
      if (latestChain.get(viewer.modes) === request) {
        latestChain.delete(viewer.modes);
        setRecentBusy(false);
      }
    }
  })();
}
