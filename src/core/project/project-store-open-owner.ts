// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beginIntent, assertOwns, owns, OpenSupersededError, type DocumentOpenContext, type OpenRequest } from '../engine/rv-document-open';
import type { ProjectOpenRefusal } from './project-store-open-failure';
import type { RvProject, RvDocumentEntry } from './rv-project-types';
import type { ProjectBackend } from './backends/project-backend';
import type { BundledBackend, BundledBackendOptions } from './backends/bundled-backend';
import type { BundledRegistry } from './rv-bundled-registry';
import type { ProjectSourceKey } from './connect/connect-folder-types';
import type { TieredDocumentEntry } from './rv-project-tiers';
import type { AdoptLogEntry } from './rv-asset-identity';
import type { ProjectStore } from './project-store';
import { beginProjectOpStep } from './project-op-progress';

export function projectOpenContext(label: string, inherited?: DocumentOpenContext): DocumentOpenContext {
  const context = inherited ?? { openId: beginIntent({ kind: 'project-switch', label }).id };
  assertOwns(context);
  return context;
}

export function checkProjectOpen(context?: DocumentOpenContext | OpenRequest, isOwner?: () => boolean): void {
  if (isOwner && !isOwner()) throw new OpenSupersededError();
  if (context && 'commit' in context) context.check();
  else if (context) assertOwns(context);
}

export class ProjectStoreOpenOwner {
  private projects: () => void = () => {};

  async narrator(context: DocumentOpenContext) {
    const narrator = await switchNarrator();
    assertOwns(context);
    this.projects = narrator.projects;
    return {
      say: async (message: string) => { assertOwns(context); await narrator.say(message); assertOwns(context); },
      done: () => { if (owns(context)) narrator.done(); },
    };
  }

  showProjects(context: DocumentOpenContext): void { assertOwns(context); this.projects(); }

  async activate(backend: ProjectBackend, context: DocumentOpenContext, installed: () => boolean): Promise<void> {
    assertOwns(context);
    try {
      await backend.activate();
    } finally {
      if (!owns(context) && !installed()) await backend.deactivate();
    }
    assertOwns(context);
  }

  async run(context: DocumentOpenContext, work: (begun: () => void) => Promise<boolean>, fail: () => Promise<void>, projectName?: string, refusal?: () => ProjectOpenRefusal): Promise<boolean> {
    assertOwns(context);
    // Folder and CONNECT opens (openProjectFolder) validate before closing the old project.
    // A missing or unreadable manifest or a CONNECT refusal keeps the old project, document
    // and editor and is reported once (plan-2760 D16, contract-documents-projects rule 1,
    // “No `project.json`, no project.”). Bundled and workspace opens close first, then read
    // the manifest. A failure after close leaves the empty state and the Projects list (plan-2718 D8).
    let begun = false;
    let opened: boolean;
    try {
      opened = await work(() => { assertOwns(context); begun = true; });
    } catch (error) {
      if (!owns(context)) throw new OpenSupersededError();
      const { failProjectOpen } = await import('./project-store-open-failure');
      return failProjectOpen(context, error, begun, fail, projectName);
    }
    if (!opened && !owns(context)) return false;
    assertOwns(context);
    if (!opened) {
      const { refuseProjectOpen } = await import('./project-store-open-failure');
      await refuseProjectOpen(context, begun, fail, projectName, refusal?.());
    }
    return opened;
  }
}

/**
 * Narrate a project switch while it runs.
 *
 * A switch is two long steps with a blank screen between them, and they are
 * not the same step: the close flushes the leaving project's writes, the open
 * reads the arriving folder. Naming each beat is what turns one unexplained
 * freeze into progress the user can read — and it is why this lives here
 * rather than in the switcher UI, for the same reason the dirty guard does:
 * every open path gets it, and no caller can route around it.
 *
 * The overlay module is imported lazily so that React/MUI stay out of the
 * project store's module graph (the pattern the workspace migration below
 * already uses). A failed import is silence, never a failed open — the
 * narration is a courtesy, not a step of the switch.
 */
export async function switchNarrator(): Promise<{
  say: (message: string) => Promise<void>;
  done: () => void;
  projects: () => void;
}> {
  // __RV_EMBED__ short-circuit: the overlay is a React/@mui surface and must
  // not reach the embed library build (plan-326 AP1). The null path below is
  // the existing failure path, so the embed simply narrates nothing.
  const overlay = __RV_EMBED__
    ? null
    : await import('./project-store-switch-ui').catch(() => null);
  if (!overlay) return { say: async () => {}, done: () => {}, projects: () => {} };
  return {
    // Two frames before returning: the caller's next step is a long
    // main-thread block, so a message that has not painted yet would only
    // appear once the thing it describes is already over.
    say: async (message: string) => {
      beginProjectOpStep(message);
      overlay.showInfoOverlay(message);
      await new Promise<void>(resolve => requestAnimationFrame(
        () => requestAnimationFrame(() => resolve())));
    },
    done: () => overlay.hideInfoOverlay(),
    projects: () => overlay.openProjectsDashboard({ kind: 'projects' }),
  };
}

// ─── Snapshot ───────────────────────────────────────────────────────────

/**
 * Why the remembered project did not come back on this boot (plan-702 Punkt 3).
 *
 * `permission` — the stored handle exists but the readwrite grant lapsed and
 * boot never prompts (`prompt: false`); `unreadable` — the grant held but the
 * folder had no readable manifest (renamed, moved, deleted, I/O error).
 */
export interface ProjectRestoreFailure {
  projectId: string;
  /** Display name from the recents list, when this machine has one. */
  projectName?: string;
  reason: 'permission' | 'unreadable';
  /** A ready CONNECT link was tried but its tree could not be opened. */
  connectRefusal?: string;
}

export interface ProjectSnapshot {
  project: RvProject | null;
  /** Handle name of the open folder, for display. */
  folderName: string | null;
  /** False when the readwrite grant was refused — viewer runs, disk does not. */
  writable: boolean;
  /** Persistent disk-write error, or null. */
  diskError: string | null;
  /** True while a folder write is queued or failed. */
  diskPending: boolean;
  /** Non-fatal notes collected while opening (quota, unreadable scenes, …). */
  warnings: string[];
  /** Where the open project's bytes live. Null when nothing is open. */
  backendKind: 'bundled' | 'browser' | 'folder' | null;
  /**
   * **The one list** (plan-413 §2.4) — every scene, model and library asset of
   * the open project, tier-tagged.
   *
   * It was published beside a `scenes` mirror and a `sceneIds` set while the UI
   * was moved over; both are gone with the scene catalogue (plan-716 Phase 6).
   * The `models` view — a `models/**` place filter over this same list — went
   * with plan-777 (P3), so this is the only artefact list the snapshot carries.
   * `tests/document-vocabulary-guard.node.test.ts` pins that no `models` or
   * `scenes` member comes back.
   */
  documents: TieredDocumentEntry[];
  /**
   * Set when the last session's project could not be restored at boot and the
   * store fell back to the bundled project (plan-702 Punkt 3). Cleared by the
   * next deliberate open. Null when the restore succeeded or nothing was
   * remembered.
   */
  restoreFailure: ProjectRestoreFailure | null;
  /**
   * Where the open folder project comes from (plan-2394 §2.3): `handle:<projectId>` for a browser
   * folder, `connect:<lpf id>` for a folder CONNECT manages. Null for bundled and browser-store
   * projects. "Already open" compares the project id AND this key.
   */
  sourceKey?: ProjectSourceKey | null;
}

export interface OpenProjectOptions {
  openContext?: DocumentOpenContext | OpenRequest;
  /** The after-boot CONNECT restore presents an incomplete tree through the restore warning. */
  connectRestore?: boolean;
  /** Write a fresh manifest when the folder has none. Default false. */
  createIfMissing?: boolean;
  /** Name for a freshly created project. Defaults to the folder name. */
  name?: string;
  /** Skip the readwrite upgrade (used by tests and read-only inspection). */
  skipPermissionRequest?: boolean;
  /**
   * Bypass the unsaved-changes guard on a switch. Only for callers that have
   * already asked the user — never a convenience.
   */
  skipDirtyGuard?: boolean;
}

// ─── Boot split (§2.10) ─────────────────────────────────────────────────

export interface ResolveProjectOptions {
  /** Skip this load's automatic resume, without changing the saved target. */
  noResume?: boolean;
  /** Resolve this project instead of the one recorded last (`?project=`). */
  projectId?: string;
  /** `?source=connect` (plan-2677 F8): `projectId` comes only from its CONNECT folder, never another source. */ source?: 'connect';
  /**
   * plan-759 F4b: the served project is the ONLY answer. When `remoteBaseUrl`
   * does not yield a manifest, nothing else is tried — not `?project=`, not
   * the last project of this origin, not a folder grant — so a fetch error on
   * a hosted deploy shows the error card and never another project behind the
   * right password (every hosted code shares `web.realvirtual.io`).
   */
  remoteRequired?: boolean;
  /** Options for the bundled backend built on demand. */
  bundled?: BundledBackendOptions;
  /** Pre-built DEMO backend. Tests and callers that already made one. */
  bundledBackend?: BundledBackend;
  /** Pre-built registry of bundled projects (plan-2331 B1). Tests. */
  bundledRegistry?: BundledRegistry;
  /**
   * Pre-built ROOT backend — the deploy root, without the demo's base path.
   *
   * Since plan-737 the two are different objects reading two different files
   * (`demo-realvirtual/project.json` and `project.json`), so a test that injects
   * one must be able to inject the other; passing only `bundledBackend` would
   * leave the root probe reading the real deploy through the real `fetch`.
   */
  rootBackend?: BundledBackend;
  /**
   * Deploy root of a project hosted somewhere else (plan-700 Phase 7 / F12).
   *
   * When it answers with a readable `project.json`, that project becomes the
   * active one — an explicitly named URL beats the project restored from the
   * last session, because the person who put it in the address bar said what
   * they wanted. It is registered read-only either way: `BundledBackend` is
   * never writable, so nothing can be written back to someone else's host.
   */
  remoteBaseUrl?: string;
  /**
   * Open "My Workspace" when nothing else resolved (plan-716 §2.2 / F2).
   * Defaults to **true** — that branch is the boot default now.
   *
   * `false` restores the pre-716 resolution, in which the read-only bundled
   * demo answered "no folder project". It exists for the nets that pin the
   * BUNDLED TIER itself (project-two-tier, the bundled half of boot-order):
   * those ask what a bundled project resolves to, not what a boot with no
   * project should open, and F2 keeps the bundled demo reachable on purpose.
   * Production never passes it.
   */
  workspaceDefault?: boolean;
  /**
   * Run the eager scene→document migration inside the workspace branch
   * (plan-716 §2.3 / F3). Defaults to **true** — it is the boot behaviour.
   *
   * `false` is for the nets that pin the RESOLUTION and nothing else. The
   * migration writes, so leaving it on would make every boot-order assertion
   * about "nothing reached storage yet" depend on whether the fixture happened
   * to seed a catalogue. Production never passes it; the migration's own net
   * calls {@link runWorkspaceScenesMigration} directly.
   */
  migrateScenes?: boolean;
}

/** What boot needs before the `SceneStore` exists. */
export interface ResolvedActiveProject {
  project: RvProject | null;
  backend: ProjectBackend;
  /**
   * Every document of the resolved project — exactly what `documentsOf(project)`
   * returns, untiered (plan-777 F4).
   *
   * It replaced a `models` view (a `models/**` place filter) and a `scenes`
   * view (the same list typed as legacy scene entries). Neither had a production
   * reader: boot discards the result and hydrates through `adoptResolved()`.
   */
  documents: RvDocumentEntry[];
  kind: 'bundled' | 'browser' | 'folder';
}

/** Minimal view of SceneStore that this store needs. Keeps the import one-way. */
export interface SceneStoreLike {
  setSceneHydrator(fn: ((id: string) => Promise<boolean>) | null): void;
  /** Used by the dirty guard to see whether the workspace has unsaved edits. */
  getSnapshot?(): { dirty?: boolean; draft?: { name?: string } | null };
  /** Used by the unload guard: edits a reload would actually destroy. */
  hasUnpersistedWork?(): boolean;
  unloadForProjectSwitch?(openContext?: DocumentOpenContext): Promise<unknown>;
}

// ─── Conflict prompt (§4c) ──────────────────────────────────────────────

/** What the user chose for one conflicted scene. */
export type SceneConflictChoice = 'keep-cache' | 'use-folder';

/** One row of the per-scene conflict prompt. */
export interface SceneConflictPromptItem {
  id: string;
  /** Scene name as the cache knows it — the name the user recognises. */
  name: string;
  /** Name recorded in the manifest, when it differs from the cached one. */
  folderName?: string;
  cacheModifiedAt: string | null;
  folderModifiedAt: string | null;
  /** True when the divergence includes work that was never explicitly saved. */
  hasUnsavedDraft: boolean;
  /**
   * Id of the project the cached body demonstrably came from — set **only**
   * when that is a different project than the one being opened (plan-373).
   *
   * Undefined means "same project or origin unknown", which is every cache
   * written before the marker existed. A set value turns the row's honest
   * default into "use the folder version": keeping a cache that provably
   * belongs elsewhere is how the other project's content ends up in this
   * project's files.
   */
  cachedFromProjectId?: string;
  /** Display name for {@link cachedFromProjectId}, when it can be resolved. */
  cachedFromProjectName?: string;
}

/**
 * Ask the user what to do with the conflicted scenes.
 *
 * Returns a decision per scene id. Ids left out of the answer keep the cache —
 * the safe direction, and what a dismissed dialog must mean.
 */
export type SceneConflictPrompt = (
  items: SceneConflictPromptItem[],
  project: RvProject,
) => Promise<Record<string, SceneConflictChoice>> | Record<string, SceneConflictChoice>;

// ─── Dirty guard (§4e) ──────────────────────────────────────────────────

/** One open document with unsaved work, as the exit guard names it. */
export interface ProjectDirtyDocument {
  name: string;
  /** The exact editor frame offered for discard by this guard. */
  draft?: import('../ops/rv-switch-choice').SwitchDraft;
  /** Position in the document stack; 0 is the root document (plan-703 §2.7.1). */
  depth: number;
}

/**
 * What the open document stack reports to the project-level exit guard.
 *
 * A **probe**, not a subscription: the guard asks once, at the moment of the
 * switch, and a stale cached answer there would be the difference between
 * losing work and not. Returning `[]` (or installing nothing) means "no open
 * document has unsaved work", which is also the correct answer for every
 * headless caller.
 *
 * plan-703 §2.7.3 is explicit that this spans the WHOLE stack and not only the
 * top frame: with N draft slots a user can be three levels deep with two of them
 * dirty, and a guard that asked about the top one would discard the other.
 */
export type ProjectDirtyDocumentsProbe = () => readonly ProjectDirtyDocument[];

/**
 * Whether any open document would lose work to a PAGE RELOAD (plan-710 F7).
 *
 * A second, deliberately separate probe rather than a flag on
 * {@link ProjectDirtyDocument}. The dirty-documents probe feeds
 * {@link ProjectStore.hasUnsavedWork} and through it the project switch/close
 * dialog, which asks a different question ("is anything unsaved") and must keep
 * answering it exactly as before. Widening that list to include documents that
 * are merely mid-write would have changed the switch dialog as a side effect of
 * fixing the unload guard — so the two questions get two probes.
 */
export type ProjectUnpersistedWorkProbe = () => boolean;

export interface ProjectDirtyContext {
  reason: 'switch' | 'close';
  /** Project being left. */
  projectName: string;
  /** Name of the workspace scene carrying unsaved edits, when known. */
  sceneName: string | null;
  /** SceneStore reports unsaved edits. */
  sceneDirty: boolean;
  /** A folder write is still queued or has failed. */
  diskPending: boolean;
  /**
   * Open documents with unsaved work, bottom frame first (plan-703 §2.7.3).
   *
   * Empty on every path that has no editor open, which is why it is safe for the
   * dialog to render it unconditionally.
   */
  dirtyDocuments: readonly ProjectDirtyDocument[];
}

/**
 * The unsaved-changes gate for leaving a project — the same question the
 * scene/model switch asks today (`rv-scene-confirm-dialog.tsx`).
 *
 * Returning `'cancel'` aborts the switch and leaves the open project exactly
 * as it was. With no guard installed the switch proceeds: nothing is
 * destroyed by it (the cache survives a close), so a headless caller must not
 * be made to hang.
 */
export type ProjectDirtyGuard = (
  context: ProjectDirtyContext,
) => Promise<'proceed' | 'cancel'> | 'proceed' | 'cancel';

// ─── Adopt (plan-717 §2.2) ──────────────────────────────────────────────

/** What one adopt run did. Zeroes throughout mean "nothing to do". */
export interface AdoptRunSummary {
  adopted: number;
  moved: number;
  quarantined: number;
  restored: number;
  removed: number;
  /** Files whose bytes were hashed — the first-run cost of §2.2 step 2. */
  hashed: number;
  /** Row fields filled from `library.json`, plus the marker itself (§2.4). */
  ingested: number;
  /** True when the sidecar file was removed after a successful commit (R1-S3). */
  sidecarRemoved: boolean;
  /** True when a sidecar exists that this build cannot parse — reported, never touched. */
  sidecarUnreadable: boolean;
  durationMs: number;
}

/** Injectables the adopt verb takes from the store. Tests only. */
export interface AdoptStoreOptions {
  now?: () => number;
  quarantineMs?: number;
  log?: (entry: AdoptLogEntry) => void;
}

/** The audit trail. One line per write the adopt verb makes — never silent (§2.2). */
export function defaultAdoptLog(entry: AdoptLogEntry): void {
  const where = entry.from ? `${entry.from} → ${entry.path}` : entry.path;
  const detail = entry.detail ? ` (${entry.detail})` : '';
  console.info(`[project-store] adopt ${entry.kind}: ${where}${entry.id ? ` [${entry.id}]` : ''}${detail}`);
}

// ─── Project-change notifier (plan-725 §2.7) ────────────────────────────

/**
 * "Something that can bear a CONNECT configuration has just been written."
 *
 * Deliberately **argument-free**. The receiver reads the identity it needs —
 * the project id, the open document — from the same synchronous seams the hero
 * card reads them from, so this store does not have to learn what a document
 * means to CONNECT, and a second consumer can be added without changing the
 * shape of this callback.
 */
export type ProjectChangeNotifier = () => void;

