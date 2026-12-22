// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-thumbnail-regenerate-commands — regenerate a project's thumbnails or a
 * selection of documents through registry commands (plan-776 #20, plan-2355).
 *
 * | Command                         | UI view                                   | MCP                                  |
 * |---------------------------------|-------------------------------------------|--------------------------------------|
 * | `project.regenerateThumbnails`  | project row ⋮ → "Regenerate thumbnails"   | `web_execute("project.regenerateThumbnails", {"projectId": …})` |
 *
 * #4 says nothing renders a thumbnail but a save; #20 adds exactly one
 * explicit exception: the user asks for every document of a project to be
 * re-rendered. It renders through the SAME path as a save — each document is
 * opened in the viewer the way every open opens it (placements materialised),
 * and the one writer (`rv-thumbnail-write.ts`) renders, writes and points the
 * row at the picture. Browsing still never loads a GLB (#2, guard 9.4).
 *
 * ## Why this module is light
 *
 * The dashboard registers the command and reads its `enabled()` rule for the
 * menu item (disabled + tooltip). The dashboard is the thumbnail READ side and
 * may not reach the renderer, the writer, the model cache or GLTFLoader — not
 * even lazily (guard 9.5). So this module holds the descriptor, the rule and
 * the project-open step only; the loop that loads documents and calls the
 * writer is `rv-thumbnail-regenerate.ts`, imported on the first run.
 *
 * ## The order inside `run()`
 *
 * A linked folder is resolved first, requesting permission in the click's
 * activation window. Document-scoped runs read its manifest and validate ids
 * without switching projects, then open it using that same handle. Only after
 * the open do we import the loop. Refused access aborts with a message.
 */

import {
  commandRegistry,
  CommandError,
  type CommandContext,
  type CommandDescriptor,
  type CommandEnabled,
  type CommandImpl,
  type CommandRegistry,
  type ExecuteResult,
} from '../hmi/rv-command-registry';
import { getProjectStore } from '../project/project-store';
import { getSceneStore } from '../hmi/scene/scene-store-singleton';
import { readLinkedProjects } from '../project/rv-project-linked';
import { DEMO_PROJECT_ID } from '../project/backends/bundled-backend';
import { openProjectById, type OpenProjectResult } from '../hmi/projects/open-project-by-id';
import { resolveLinkedOpen } from '../hmi/projects/linked-project-verbs';
import { readManifest } from '../project/rv-project-storage';
import { documentsOf } from '../project/rv-project-documents';
import type { RvProject } from '../project/rv-project-types';
import type { RecentBackend } from '../project/rv-project-recents';
import { getActiveAssetContext } from '../editor/active-asset-store';
import type { RegenerateResult, RegenerateViewer } from './rv-thumbnail-regenerate';
import {
  beginRegenerateProgress,
  finishRegenerateProgress,
  isRegenerateRunning,
} from './rv-thumbnail-regenerate-progress';

export const REGENERATE_THUMBNAILS_COMMAND = 'project.regenerateThumbnails';
export const REGENERATE_DOCUMENT_THUMBNAILS_COMMAND = 'project.regenerateDocumentThumbnails';

export interface RegenerateThumbnailsArgs {
  /** The project's id, as the project list and `web_project_list` name it. */
  readonly projectId: string;
}

export interface RegenerateDocumentThumbnailsArgs extends RegenerateThumbnailsArgs {
  /** Manifest row ids, 1..500 entries; duplicates are rendered once. */
  readonly documentIds: readonly string[];
}

/** Restoration is reported in the value, or in CommandError.details when the run fails. */
export type RegenerateWorkspaceResult =
  | { switchedProject: false }
  | { switchedProject: true; restored: true | { reason: string } };

export type RegenerateThumbnailsResult = RegenerateResult & RegenerateWorkspaceResult;

// ─── Refusal texts (tooltip AND tool result) ────────────────────────────

export const NO_PROJECT_ID = 'Name the project whose thumbnails to regenerate (projectId).';
export const READ_ONLY_PROJECT =
  'This project is read-only — its thumbnails cannot be written.';
export const ALREADY_RUNNING = 'Thumbnails are already being regenerated.';
export const UNSAVED_WORK =
  'Save or discard your unsaved changes first — Regenerate thumbnails opens every document of the project.';
export const NO_RENDERER = 'This viewer has no renderer — thumbnails cannot be rendered here.';
export const NO_SCENE_STORE = 'The scene store is not available.';
export const NO_DOCUMENTS = 'Name the project and documents whose thumbnails to regenerate (projectId, documentIds).';
export const invalidDocumentIds = 'documentIds must contain 1 to 500 string document ids.';
export const unknownDocuments = (ids: readonly string[]): string =>
  `Unknown documents: ${ids.join(', ')}.`;
export const unsavedDocument = (name: string): string =>
  `Save or discard your unsaved changes to ${name} first.`;
export const DOCUMENT_CHANGED_REASON = 'The document changed while the thumbnail was being prepared.';
export const unknownProject = (id: string): string =>
  `No project "${id}" is open or linked — see web_project_list.`;

// ─── The target project ─────────────────────────────────────────────────

/** Which project a run regenerates, and how it gets there. */
export type RegenerateTarget =
  | { kind: 'open' }
  | { kind: 'linked' }
  | { kind: 'refused'; reason: string };

/**
 * The open project when it is the one named, a linked folder that will be
 * opened first, or why neither.
 *
 * "Open" is the PAIR, never the id alone (the `openProjectById` rule):
 * DemoRealvirtual exists under one id as the read-only bundled fallback and as
 * a linked folder, so a bundled open of a linked id targets the folder.
 */
export function regenerateTargetOf(projectId: string): RegenerateTarget {
  const store = getProjectStore();
  const open = store.getProject();
  const backend = store.getBackend();
  const isLinked = readLinkedProjects().some(l => l.id === projectId);
  if (open?.id === projectId && backend && !(backend.kind === 'bundled' && isLinked)) {
    return backend.writable ? { kind: 'open' } : { kind: 'refused', reason: READ_ONLY_PROJECT };
  }
  if (isLinked) return { kind: 'linked' };
  // Every bundled project of the registry is read-only, not only the demo (plan-2331 B4).
  if (projectId === DEMO_PROJECT_ID || store.getBundledRegistry().get(projectId)) {
    return { kind: 'refused', reason: READ_ONLY_PROJECT };
  }
  return { kind: 'refused', reason: unknownProject(projectId) };
}

function projectIdOf(args: RegenerateThumbnailsArgs | null | undefined): string {
  return typeof args?.projectId === 'string' ? args.projectId.trim() : '';
}

/** THE availability rule — the menu item's tooltip and the tool's refusal. */
export function regenerateThumbnailsEnabled(
  viewer: { renderer?: unknown } | null | undefined,
  args: RegenerateThumbnailsArgs | null | undefined,
): CommandEnabled {
  return regenerateEnabled(viewer, args);
}

type RuleViewer = { renderer?: unknown; loadGeneration?: number; modes?: { activeMode?: string | null } };

/** A SceneStore document is the live view only outside the editor and its frames. */
export function isInPlaceTarget(viewer: RuleViewer, projectId: string, ids: readonly string[]): boolean {
  const identity = getSceneStore()?.documentIdentity();
  return ids.length === 1 && getProjectStore().getProject()?.id === projectId
    && regenerateTargetOf(projectId).kind === 'open'
    && viewer.modes?.activeMode !== 'editor' && !getActiveAssetContext()
    && identity?.kind === 'document' && identity.documentId === ids[0];
}

/** Capture before any lazy import; the writer calls this again at its async joins. */
export function captureInPlaceGuard(viewer: RuleViewer, projectId: string, documentId: string): () => boolean {
  const backend = getProjectStore().getBackend();
  const generation = viewer.loadGeneration;
  return () => getProjectStore().getBackend() === backend && viewer.loadGeneration === generation
    && isInPlaceTarget(viewer, projectId, [documentId])
    && getSceneStore()?.getSnapshot().dirty === false;
}

function unknownDocumentReason(project: RvProject | null, ids: readonly string[]): string | null {
  const known = new Set(documentsOf(project).map(d => d.id));
  const unknown = [...new Set(ids)].filter(id => !known.has(id));
  return unknown.length ? unknownDocuments(unknown) : null;
}

/** ONE rule for menu tooltips and command refusals (plan-2355 §2.7). */
function regenerateEnabled(
  viewer: RuleViewer | null | undefined,
  args: RegenerateThumbnailsArgs | null | undefined,
  documentArgs?: RegenerateDocumentThumbnailsArgs | null,
): CommandEnabled {
  const projectId = projectIdOf(args);
  const scoped = documentArgs !== undefined;
  const ids = documentArgs?.documentIds;
  if (!projectId || (scoped && Array.isArray(ids) && ids.length === 0)) {
    return { reason: scoped ? NO_DOCUMENTS : NO_PROJECT_ID };
  }
  const target = regenerateTargetOf(projectId);
  if (target.kind === 'refused') return { reason: target.reason };
  if (scoped) {
    if (!Array.isArray(ids) || ids.length > 500 || Array.from(ids).some(id => typeof id !== 'string')) {
      return { reason: invalidDocumentIds };
    }
    if (target.kind === 'open') {
      const reason = unknownDocumentReason(getProjectStore().getProject(), ids);
      if (reason) return { reason };
    }
  }
  if (isRegenerateRunning()) return { reason: ALREADY_RUNNING };
  if (!getSceneStore()) return { reason: NO_SCENE_STORE };
  if (!viewer?.renderer) return { reason: NO_RENDERER };
  if (ids && isInPlaceTarget(viewer, projectId, [...new Set(ids)])) {
    if (getSceneStore()!.getSnapshot().dirty) {
      const doc = documentsOf(getProjectStore().getProject()).find(d => d.id === ids[0]);
      return { reason: unsavedDocument(doc?.name || doc?.path || ids[0]!) };
    }
    return true;
  }
  if (getProjectStore().hasUnsavedWork()) return { reason: UNSAVED_WORK };
  return true;
}

export function regenerateDocumentThumbnailsEnabled(
  viewer: RuleViewer | null | undefined,
  args: RegenerateDocumentThumbnailsArgs | null | undefined,
): CommandEnabled {
  return regenerateEnabled(viewer, args, args ?? null);
}

// ─── What was open before (re-opened at the end) ────────────────────────

/** The workspace before the run — the loop re-opens it when it is still reachable. */
export interface WorkspaceBookmark {
  projectId: string | null;
  backend: RecentBackend | null;
  /** The open document's manifest id, when the workspace is a document. */
  documentId: string | null;
  /** A non-document workspace that can be re-opened (a bundled model, the empty one). */
  base: { kind: 'builtin'; url: string; label: string } | { kind: 'empty' } | null;
  mode: string | null;
}

/** Read the bookmark NOW — before a project switch replaces what it describes. */
export function captureWorkspaceBookmark(viewer: { modes?: { activeMode?: string | null } }): WorkspaceBookmark {
  const scene = getSceneStore();
  const identity = scene?.documentIdentity() ?? null;
  const snap = scene?.getSnapshot();
  const draftBase = snap && !snap.transient ? snap.draft?.base ?? null : null;
  return {
    projectId: getProjectStore().getProject()?.id ?? null,
    backend: getProjectStore().getBackend()?.kind ?? null,
    documentId: identity && identity.kind === 'document' ? identity.documentId : null,
    base: draftBase?.kind === 'builtin'
      ? { kind: 'builtin', url: draftBase.url, label: draftBase.label }
      : draftBase?.kind === 'empty' ? { kind: 'empty' } : null,
    mode: viewer.modes?.activeMode ?? null,
  };
}

/** Match the identity pair, including a bundled and a linked copy with the same id. */
function isBookmarkedProjectOpen(bookmark: WorkspaceBookmark): boolean {
  const projects = getProjectStore();
  return (projects.getProject()?.id ?? null) === bookmark.projectId
    && (projects.getBackend()?.kind ?? null) === bookmark.backend;
}

// ─── The project-open step ──────────────────────────────────────────────

const OPEN_REFUSALS: Record<Exclude<OpenProjectResult, 'opened' | 'already-open'>, string> = {
  denied: 'Folder access was not granted — the thumbnails were not regenerated.',
  missing: 'The project folder was not found — use Locate… in the project list first.',
  cancelled: 'The project was not opened — the thumbnails were not regenerated.',
  failed: 'The project could not be opened — the thumbnails were not regenerated.',
  superseded: 'Another project was opened meanwhile — the thumbnails were not regenerated.',
};

const RESTORE_REFUSALS: Record<Exclude<OpenProjectResult, 'opened' | 'already-open'>, string> = {
  denied: 'The previous project could not be restored: folder access was not granted.',
  missing: 'The previous project could not be restored: its folder was not found.',
  cancelled: 'The previous project could not be restored: opening it was cancelled.',
  failed: 'The previous project could not be restored: opening it failed.',
  superseded: 'The previous project could not be restored: another project was opened meanwhile.',
};

const UNSAVED_RESTORE = 'Save or discard your unsaved changes before restoring the previous workspace.';

/** Make the target the open project (asking for folder access like Open does). Answers a refusal or null. */
async function openTarget(projectId: string, dir?: FileSystemDirectoryHandle): Promise<string | null> {
  const target = regenerateTargetOf(projectId);
  if (target.kind === 'refused') return target.reason;
  if (target.kind === 'linked') {
    const store = getProjectStore();
    const r = await openProjectById(
      { projectId, backend: 'folder' },
      {
        currentProject: () => null,
        isLinked: () => true,
        resolveLinkedOpen: dir ? async () => ({ kind: 'ready', dir }) : resolveLinkedOpen,
        store,
      },
    );
    if (r !== 'opened' && r !== 'already-open') return OPEN_REFUSALS[r];
  }
  // A folder whose write permission was refused opens READ-ONLY (it never throws).
  const backend = getProjectStore().getBackend();
  if (!backend?.writable || getProjectStore().getProject()?.id !== projectId) {
    return READ_ONLY_PROJECT;
  }
  return null;
}

function projectNameOf(projectId: string): string | null {
  const open = getProjectStore().getProject();
  if (open?.id === projectId) return open.name ?? null;
  return readLinkedProjects().find(l => l.id === projectId)?.name ?? null;
}

// ─── The command ────────────────────────────────────────────────────────

/** Kept light so even a failed loop import can restore the previous workspace. */
export async function restoreWorkspaceBookmark(viewer: RegenerateViewer, bookmark: WorkspaceBookmark): Promise<void> {
  // A run from a projectless dashboard has no project or document to return to.
  if (!bookmark.projectId) return;
  const projects = getProjectStore();
  const scene = getSceneStore();
  if (!scene) throw new Error(NO_SCENE_STORE);
  if (!bookmark.backend) throw new CommandError('The previous project\'s backend is not available.');
  if (projects.hasUnsavedWork()) throw new CommandError(UNSAVED_RESTORE);
  if (!isBookmarkedProjectOpen(bookmark)) {
    const result = await openProjectById(
      { projectId: bookmark.projectId, backend: bookmark.backend },
      {
        currentProject: () => {
          const project = projects.getProject();
          return project ? { id: project.id, backend: projects.getBackend()?.kind ?? null } : null;
        },
        isLinked: id => readLinkedProjects().some(l => l.id === id),
        resolveLinkedOpen,
        store: projects,
      },
    );
    if (result !== 'opened' && result !== 'already-open') throw new CommandError(RESTORE_REFUSALS[result]);
  }
  if (!isBookmarkedProjectOpen(bookmark)) {
    throw new CommandError('The previous project could not be restored: the open project or backend does not match.');
  }
  // Recheck after the awaited project open; a recovered draft must also survive the return.
  if (projects.hasUnsavedWork()) throw new CommandError(UNSAVED_RESTORE);
  let reopened = false;
  const modes = viewer.modes;
  if (bookmark.documentId) {
    if (!documentsOf(projects.getProject()).some(d => d.id === bookmark.documentId)) {
      throw new CommandError(`The previous document "${bookmark.documentId}" is no longer in the project.`);
    }
    await scene.openDocument(bookmark.documentId, { background: true });
    const identity = scene.documentIdentity();
    if (!isBookmarkedProjectOpen(bookmark) || identity?.kind !== 'document' || identity.documentId !== bookmark.documentId) {
      throw new CommandError(`The previous document "${bookmark.documentId}" could not be restored.`);
    }
    reopened = true;
  } else if (bookmark.base?.kind === 'builtin') {
    await scene.openBuiltin(bookmark.base.url, bookmark.base.label, { updateUrl: false });
    reopened = true;
  } else if (bookmark.base?.kind === 'empty') {
    await scene.openEmpty();
    reopened = true;
  }
  if (!modes || !bookmark.mode || modes.activeMode === bookmark.mode) return;
  if (bookmark.mode === 'editor') {
    if (reopened && bookmark.documentId) await modes.requestMode('editor');
  } else {
    const { switchModeAwaited } = await import('./rv-thumbnail-regenerate');
    await switchModeAwaited(modes, bookmark.mode);
  }
}

/** Both descriptors share validation, the open step, lazy load and progress lifecycle. */
async function runRegenerate(
  ctx: CommandContext, args: RegenerateThumbnailsArgs, documentIds?: readonly string[],
): Promise<RegenerateThumbnailsResult> {
  const projectId = projectIdOf(args);
  const bookmark = captureWorkspaceBookmark(ctx.viewer);
  const ids = documentIds ? [...new Set(documentIds)] : undefined;
  const inPlace = !!ids && isInPlaceTarget(ctx.viewer, projectId, ids);
  const stillCurrent = inPlace ? captureInPlaceGuard(ctx.viewer, projectId, ids![0]!) : undefined;
  const controller = new AbortController();
  const abort = () => controller.abort();
  ctx.signal?.addEventListener('abort', abort, { once: true });
  if (ctx.signal?.aborted) abort();
  beginRegenerateProgress(
    { id: projectId, name: projectNameOf(projectId), total: ids?.length, presentation: inPlace ? 'silent' : 'dialog' },
    abort,
  );
  let cancelled = false;
  let restore = false;
  let switchedProject = false;
  let error: string | null = null;
  let failure: CommandError | null = null;
  let result: RegenerateResult | undefined;
  let workspace: RegenerateWorkspaceResult = { switchedProject: false };
  try {
    let dir: FileSystemDirectoryHandle | undefined;
    if (ids && regenerateTargetOf(projectId).kind === 'linked') {
      // Permission is requested in the click; only read the manifest, never switch stores.
      const resolved = await resolveLinkedOpen(projectId);
      if (resolved.kind !== 'ready') throw new CommandError(OPEN_REFUSALS[resolved.kind]);
      dir = resolved.dir;
      const manifest = (await readManifest(dir))?.project ?? null;
      if (!manifest || manifest.id !== projectId) throw new CommandError(OPEN_REFUSALS.failed);
      const reason = unknownDocumentReason(manifest, ids);
      if (reason) throw new CommandError(reason);
    }
    if (!inPlace) {
      // Guard begins BEFORE the open, including partial/failed opens and import failures.
      // Capture the switch here, so an in-place render never restores over a later user switch.
      try {
        const refusal = await openTarget(projectId, dir);
        if (refusal) throw new CommandError(refusal);
      } finally {
        switchedProject = !isBookmarkedProjectOpen(bookmark);
      }
      restore = true;
    }
    // Only now the loop and, through it, the writer and the renderer.
    const { regenerateProjectThumbnails, regenerateInPlace, viewerRegenerateDeps } = await import('./rv-thumbnail-regenerate');
    const deps = inPlace ? null : viewerRegenerateDeps(ctx.viewer, bookmark, ids);
    result = inPlace
      ? await regenerateInPlace(ctx.viewer, ids![0]!, stillCurrent)
      : await regenerateProjectThumbnails(
        { ...deps!, restore: undefined },
        { projectId, projectName: projectNameOf(projectId), signal: controller.signal, documentIds: ids },
      );
    cancelled = result.cancelled;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    failure = e instanceof CommandError ? e : new CommandError(error);
  } finally {
    ctx.signal?.removeEventListener('abort', abort);
    workspace = switchedProject ? { switchedProject: true, restored: true } : { switchedProject: false };
    try {
      if (restore || switchedProject) await restoreWorkspaceBookmark(ctx.viewer, bookmark);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (switchedProject) workspace = { switchedProject: true, restored: { reason } };
      // Same-project runs keep their existing failure surface; switched runs report restoration separately.
      else if (!failure) failure = e instanceof CommandError ? e : new CommandError(reason);
      error = error ? `${error} Restore failed: ${reason}` : reason;
    } finally {
      // Keep the run locked until restoration has also settled.
      finishRegenerateProgress({ cancelled, error });
    }
  }
  if (failure) throw new CommandError(failure.message, { ...failure.details, ...workspace }, failure.kind);
  return { ...result!, ...workspace };
}

const regenerate: CommandImpl<RegenerateThumbnailsArgs, unknown> = {
  enabled: (ctx, args) => regenerateThumbnailsEnabled(ctx.viewer, args),
  run: runRegenerate,
};

const regenerateDocuments: CommandImpl<RegenerateDocumentThumbnailsArgs, unknown> = {
  enabled: (ctx, args) => regenerateDocumentThumbnailsEnabled(ctx.viewer, args),
  run: (ctx, args) => runRegenerate(ctx, args, args.documentIds),
};

/** Build the descriptor (testable seam: no registry side effect). */
export function createThumbnailCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return [
    {
      id: REGENERATE_THUMBNAILS_COMMAND,
      label: 'Regenerate thumbnails',
      readOnly: false,
      toolClass: 'file',
      scope: 'none',
      available: true,
      unavailableReason: 'Regenerating thumbnails needs a viewer with a renderer.',
      // One document after another, each a full load: far above the 120 s
      // web_execute timeout for a real project, so MCP runs it as a job.
      timeoutMs: 30 * 60_000,
      cancellable: true,
      argsSchema: { projectId: 'string' },
      eagerImpl: regenerate as CommandImpl<never, unknown>,
      impl: () => Promise.resolve(regenerate as CommandImpl<never, unknown>),
    },
    {
      id: REGENERATE_DOCUMENT_THUMBNAILS_COMMAND,
      label: 'Regenerate document thumbnails',
      readOnly: false,
      toolClass: 'file',
      scope: 'none',
      available: true,
      unavailableReason: 'Regenerating thumbnails needs a viewer with a renderer.',
      timeoutMs: 30 * 60_000,
      cancellable: true,
      argsSchema: { projectId: 'string', documentIds: 'string[]' },
      eagerImpl: regenerateDocuments as CommandImpl<never, unknown>,
      impl: () => Promise.resolve(regenerateDocuments as CommandImpl<never, unknown>),
    },
  ] as CommandDescriptor<never, unknown>[];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration (the dashboard host and the MCP bridge call it). */
export function ensureThumbnailCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createThumbnailCommandDescriptors()) registry.register(d);
}

// ─── The menu item's two halves (the project row is a VIEW of the command) ──

type RegistryViewer = Parameters<CommandRegistry['enabled']>[2];

/** The row's ⋮ item: `true`, or the reason it is disabled (its tooltip). */
export function regenerateThumbnailsMenuState(
  projectId: string,
  viewer: RegistryViewer,
  registry: CommandRegistry = commandRegistry,
): true | { reason: string } {
  ensureThumbnailCommandsRegistered(registry);
  const en = registry.enabled(REGENERATE_THUMBNAILS_COMMAND, { projectId }, viewer);
  return en === true ? true : { reason: en.reason };
}

/** The row's ⋮ item clicked: dispatch the command by id, in the click's tick. */
export function dispatchRegenerateThumbnails(
  projectId: string,
  viewer: RegistryViewer,
  registry: CommandRegistry = commandRegistry,
): Promise<ExecuteResult> {
  ensureThumbnailCommandsRegistered(registry);
  return registry.execute(REGENERATE_THUMBNAILS_COMMAND, { projectId }, { origin: 'ui', viewer });
}

export function documentThumbnailsMenuState(
  projectId: string,
  documentIds: readonly string[],
  viewer: RegistryViewer,
  registry: CommandRegistry = commandRegistry,
): true | { reason: string } {
  ensureThumbnailCommandsRegistered(registry);
  const en = registry.enabled(REGENERATE_DOCUMENT_THUMBNAILS_COMMAND, { projectId, documentIds }, viewer);
  return en === true ? true : { reason: en.reason };
}

export function dispatchRegenerateDocumentThumbnails(
  projectId: string,
  documentIds: readonly string[],
  viewer: RegistryViewer,
  registry: CommandRegistry = commandRegistry,
): Promise<ExecuteResult> {
  ensureThumbnailCommandsRegistered(registry);
  return registry.execute(REGENERATE_DOCUMENT_THUMBNAILS_COMMAND, { projectId, documentIds }, { origin: 'ui', viewer });
}
