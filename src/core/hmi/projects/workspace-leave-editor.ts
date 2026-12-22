// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * workspace-leave-editor — what `workspace.setMode` does when it leaves the
 * editor (LOP #450). Lazy half of the command (the open chain is heavy).
 *
 * The editor decides (`getEditorLeaveHandler`): nothing at stake → the plain
 * switch; an unbound dirty document is saved and then OPENED in the target
 * mode through the one open chain (`openProjectDocument`, the same call
 * `document.openInEditor` makes), so the agent's build is what the target mode
 * shows; a save that cannot happen refuses the switch. Never discards.
 */

import type { RVViewer } from '../../rv-viewer';
import { getEditorLeaveHandler } from '../../editor/rv-editor-leave-handler';
import { getSceneStore } from '../scene/scene-store-singleton';
import { openProjectDocument } from './open-recent-entry';
import { chainDeps } from '../document-nav';
import { createDocumentNavHost } from '../document-nav-host';

export interface SavedDocumentInfo { readonly name: string; readonly path?: string; readonly documentId?: string }

export type LeaveEditorResult =
  /** Nothing to open: the caller does the plain switch (`saved` set when a save happened anyway). */
  | { readonly kind: 'plain'; readonly saved?: SavedDocumentInfo }
  /** The switch is refused (or the open failed after the save): answer this. */
  | { readonly kind: 'answer'; readonly answer: Record<string, unknown> }
  /** The saved document was opened in the target mode. */
  | { readonly kind: 'opened'; readonly saved: SavedDocumentInfo };

export async function leaveEditorForCommand(viewer: RVViewer, target: string): Promise<LeaveEditorResult> {
  const handler = getEditorLeaveHandler();
  if (!handler) return { kind: 'plain' };
  const verdict = await handler();
  if (!verdict.ok) {
    return {
      kind: 'answer',
      answer: { error: verdict.error, remedy: verdict.remedy, mode: viewer.modes.activeMode, saved: false },
    };
  }
  const saved = verdict.saved;
  if (!saved) return { kind: 'plain' };
  const host = createDocumentNavHost(viewer);
  const project = host.project();
  if (!saved.documentId || !project || getSceneStore()?.getSnapshot().dirty) {
    // Saved, but opening it would replace a scene with unsaved work (or the document has
    // no id in this project): the SWITCH stays the plain one; the answer says what was saved.
    return { kind: 'plain', saved };
  }
  const result = await openProjectDocument({
    projectId: project.id,
    backend: project.backend,
    documentId: saved.documentId,
    projectName: project.name,
    targetMode: target,
  }, chainDeps(host));
  if (result === 'opened') return { kind: 'opened', saved };
  return {
    kind: 'answer',
    answer: {
      error: `"${saved.name}" was saved, but it could not be opened in mode "${target}" (${result}).`,
      remedy: 'The document is saved; open it with web_document_open once the editor is closed.',
      mode: viewer.modes.activeMode,
      saved: true,
      savedDocument: saved,
    },
  };
}
