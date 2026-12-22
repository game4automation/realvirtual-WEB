// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * open-in-editor-view — the dashboard's view of `document.openInEditor` (plan-2401 Phase 2).
 *
 * `ProjectsDashboardHost` calls {@link useOpenInEditor} once and spreads its result into
 * a document row's menu and the detail pane; the rule is `open-in-editor-menu.ts`, the
 * command is `document-open-in-editor-command.ts`. Keeps the host to thin call sites.
 */

import { useCallback, useEffect, useRef } from 'react';
import type { CommandRef } from '../rv-command-view';
import { closeProjectsDashboard } from './projects-dashboard-store';
import { ensureOpenInEditorCommandRegistered, OPEN_IN_EDITOR_COMMAND } from './document-open-in-editor-command';
import { dispatchOpenInEditor } from './document-open-in-editor-dispatch';
import { registerOpenInEditorDirtyAsker } from './document-open-in-editor-asker';
import { openInEditorItem } from './open-in-editor-menu';

// At import, not while a menu renders: a first registration notifies the
// registry's subscribers, which must not happen inside a render.
ensureOpenInEditorCommandRegistered();

type Viewer = Parameters<typeof dispatchOpenInEditor>[1];
type Doc = Parameters<typeof openInEditorItem>[0];

/** One entry in the shape of both a card-menu action and a detail-pane action. */
export interface OpenInEditorAction {
  key: string;
  label: string;
  command: CommandRef;
  onClick: () => void;
}

/**
 * Returns `(doc, options?) => [action] | []`. `ask` is the host's unsaved-changes
 * dialog, handed to the command so the one open chain can ask it; `report` shows a refusal.
 */
export function useOpenInEditor(
  viewer: Viewer,
  project: { id: string } | null | undefined,
  ask: () => Promise<boolean>,
  report: (message: string) => void,
  canAsk: () => boolean,
): (doc: Doc, options?: { isRefFile?: boolean; isInert?: boolean }) => OpenInEditorAction[] {
  const current = useRef({ ask, canAsk });
  current.current = { ask, canAsk };
  useEffect(() => registerOpenInEditorDirtyAsker(
    () => current.current.ask(), () => current.current.canAsk(),
  ), []);
  return useCallback((doc, options) => {
    const item = openInEditorItem(doc, project, () => true, options);
    if (!item) return [];
    const invoke = () => {
      // Dispatched in the click's tick; the chain asks its own questions.
      void dispatchOpenInEditor(item.documentId, viewer).then(r => {
        if (!r.ok) report(r.reason);
        else if ((r.value as { status?: string })?.status === 'opened') closeProjectsDashboard();
      });
    };
    return [{
      key: item.key, label: item.label,
      command: {
        id: OPEN_IN_EDITOR_COMMAND, viewer,
        args: () => ({ documentId: item.documentId }), invoke,
      },
      onClick: invoke,
    }];
  }, [viewer, project, report]);
}
