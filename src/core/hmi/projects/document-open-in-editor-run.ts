// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Lazy half of `document.openInEditor` (plan-2401 Phase 2): the open chain with the
 * explicit target mode `editor`. Never `runDecidedHandoff` directly — the dirty
 * question, the switch lock and the guards stay in `openProjectDocument`.
 */

import { CommandError, type CommandContext } from '../rv-command-registry';
import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from '../usage-gate';
import { ERR_DOCUMENT_CHANGED, ERR_EDITOR_UNAVAILABLE } from '../../editor/rv-editor-guard-core';
import { openProjectDocument, type OpenRecentResult } from './open-recent-entry';
import { chainDeps } from '../document-nav';
import { createDocumentNavHost } from '../document-nav-host';
import { getSceneStore } from '../scene/scene-store-singleton';
import {
  UNSAVED_SCENE, NO_OPEN_PROJECT, type OpenInEditorArgs,
} from './document-open-in-editor-command';
import { getOpenInEditorDirtyAsker } from './document-open-in-editor-asker';

export interface OpenInEditorResult {
  readonly status: Extract<OpenRecentResult, 'opened' | 'dirty-cancelled' | 'vetoed' | 'vetoed-after-open'>;
  readonly documentId: string;
}

const FAILURES: Partial<Record<OpenRecentResult, string>> = {
  busy: 'Another document is being opened — try again in a moment.',
  'document-missing': 'That document could not be found any more.',
};

export async function runOpenInEditor(ctx: CommandContext, args: OpenInEditorArgs): Promise<OpenInEditorResult> {
  if (needsTermsForAction() && !await requireTermsForAction('Open the editor')) throw new CommandError(TERMS_REFUSAL, undefined, 'disabled');
  if (ctx.isCurrent?.() === false) throw new CommandError(ERR_DOCUMENT_CHANGED);
  const documentId = args.documentId.trim();
  const host = createDocumentNavHost(ctx.viewer);
  const project = host.project();
  if (!project) throw new CommandError(NO_OPEN_PROJECT);
  // A headless caller has no dialog to ask the dirty question with: refuse instead of discarding.
  const registration = getOpenInEditorDirtyAsker();
  const ask = registration?.canAsk() ? registration.ask : null;
  if (!ask && getSceneStore()?.getSnapshot().dirty) throw new CommandError(UNSAVED_SCENE);
  const result = await openProjectDocument({
    projectId: project.id,
    backend: project.backend,
    documentId,
    projectName: project.name,
    targetMode: 'editor',
  }, { ...chainDeps(host), ...(ask ? { confirmDiscardDirtyScene: ask } : {}) });
  if (result === 'bad-target') {
    throw new CommandError(ctx.viewer?.modes?.has('editor')
      ? 'This document does not allow the editor.' : ERR_EDITOR_UNAVAILABLE, { status: result });
  }
  const failure = FAILURES[result];
  if (failure) throw new CommandError(failure, { status: result });
  return { status: result as OpenInEditorResult['status'], documentId };
}
