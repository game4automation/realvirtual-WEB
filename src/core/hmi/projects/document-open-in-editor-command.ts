// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * document-open-in-editor-command — `document.openInEditor {documentId}` (plan-2401 Phase 2).
 *
 * One registry command; the dashboard's context menu and detail pane are views of it.
 * It is NAVIGATION: no undo step, no macro line. It opens a document of the open
 * project through the one open chain (`openProjectDocument`, with its dirty question,
 * switch lock and guards) with the explicit target mode `editor`.
 *
 * This module is the light half: descriptor, availability rule and the registration.
 * The dirty-question slot, chain and dependencies are imported on the first
 * run (`document-open-in-editor-run.ts`).
 */

import {
  commandRegistry,
  type CommandContext,
  type CommandDescriptor,
  type CommandEnabled,
  type CommandImpl,
  type CommandRegistry,
} from '../rv-command-registry';
import { getProjectStore } from '../../project/project-store';
import { getSceneStore } from '../scene/scene-store-singleton';
import { allowedModesOf, isModeAllowedForRow } from '../../project/rv-document-mode';
import { ERR_EDITOR_UNAVAILABLE } from '../../editor/rv-editor-guard-core';

export const OPEN_IN_EDITOR_COMMAND = 'document.openInEditor';

export interface OpenInEditorArgs {
  /** The manifest id of a document of the open project. */
  readonly documentId: string;
}

type RuleViewer = {
  modes?: { has(id: string): boolean; descriptor?(id: string): { runtime?: string } | undefined };
} | null | undefined;

export const NO_DOCUMENT_ID = 'Name the document to open in the editor (documentId).';
export const NO_OPEN_PROJECT = 'No project is open — open one with web_project_open.';
export const NO_SCENE = 'The scene store is not available.';
export const UNSAVED_SCENE = 'Save or discard your unsaved changes first.';
export const unknownDocument = (id: string): string => `Unknown document: ${id}.`;

/** THE availability rule — the menu item's tooltip and the tool's refusal. */
export function openInEditorEnabled(viewer: RuleViewer, args: OpenInEditorArgs | null | undefined): CommandEnabled {
  const id = typeof args?.documentId === 'string' ? args.documentId.trim() : '';
  if (!id) return { reason: NO_DOCUMENT_ID };
  const snap = getProjectStore().getSnapshot();
  if (!snap.project || !snap.backendKind) return { reason: NO_OPEN_PROJECT };
  const row = snap.documents.find(d => d.id === id);
  if (!row) return { reason: unknownDocument(id) };
  const modes = viewer?.modes;
  if (!modes?.has('editor')) return { reason: ERR_EDITOR_UNAVAILABLE };
  // The same check the open chain makes: authoring modes are never forbidden by `modes`.
  if (!isModeAllowedForRow(allowedModesOf(row), 'editor', m => modes.descriptor?.(m)?.runtime)) {
    return { reason: 'This document does not allow the editor.' };
  }
  return getSceneStore() ? true : { reason: NO_SCENE };
}

// ─── The command ────────────────────────────────────────────────────────

const impl: CommandImpl<OpenInEditorArgs, unknown> = {
  enabled: (ctx: CommandContext, args) => openInEditorEnabled(ctx.viewer, args),
  run: async (ctx, args) => (await import('./document-open-in-editor-run')).runOpenInEditor(ctx, args),
};

export function createOpenInEditorDescriptor(): CommandDescriptor<never, unknown> {
  return {
    id: OPEN_IN_EDITOR_COMMAND,
    label: 'Open in editor',
    readOnly: false,
    scope: 'none',
    available: true,
    unavailableReason: ERR_EDITOR_UNAVAILABLE,
    timeoutMs: 120_000,
    argsSchema: { documentId: 'string' },
    eagerImpl: impl as CommandImpl<never, unknown>,
    impl: () => Promise.resolve(impl as CommandImpl<never, unknown>),
  } as CommandDescriptor<never, unknown>;
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent registration (the dashboard host and the MCP bridge call it). */
export function ensureOpenInEditorCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register(createOpenInEditorDescriptor());
}
