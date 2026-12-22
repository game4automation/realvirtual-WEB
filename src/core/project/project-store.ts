// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, removeLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { sessionHasUnsavedWork, setManifestSessionOnly, isSessionOnly, manifestAsksSessionOnly } from '../rv-session-policy';

/**
 * project-store — the bridge between a project folder and the browser cache.
 *
 * The folder is the source of truth; localStorage becomes a working cache.
 * This store does not replace `SceneStore`, it feeds it.
 *
 * ## One backend, on purpose
 *
 * There is exactly one backend here: the read-write folder handle. A
 * read-only HTTP provider for published builds is a separate plan, so the
 * read side sits behind the narrow {@link ProjectReadProvider} seam it would
 * need — and nothing more is abstracted on spec.
 *
 * ## Hydration is lazy, and that has a cost that had to be paid (RR2)
 *
 * Opening a project mirrors only the scene **metadata** plus the **active
 * scene** into the cache. Seeding every scene would push megabytes through
 * `writeScene()`, which swallows quota errors silently — a hydration could
 * die halfway and leave orphans with no index entry.
 *
 * The price: `SceneStore.openScene()` throws `Scene <id> not found` when the
 * body is not cached, which would break the Models-panel click and the
 * `web_scene_open` MCP tool. So `SceneStore` gained a pre-fetch hook and is
 * no longer untouched by this work. That is a deliberate, named change, not
 * an accident — see {@link ProjectStore.attachToSceneStore}.
 *
 * ## Draft scoping (RR4)
 *
 * Per-base drafts (`rv-scenes/draft/<baseKey>`) carry no project reference,
 * so the same built-in opened in two projects would share one unsaved draft.
 * Opening a project sets a draft scope; closing clears it.
 *
 * ## Conflict reconciliation (§4c, Phase 2)
 *
 * Opening a project no longer assumes the cache is stale or fresh — it asks
 * {@link resolveSceneConflict} per scene. Two properties of that pass matter:
 *
 *  - **Detection is metadata-only, application reads bodies.** Lazy hydration
 *    means most scenes have no cached body at all; those cannot conflict and
 *    are skipped without a single file read. Only a scene that *is* cached is
 *    compared, first on the manifest's `modifiedAt` alone, and its body is
 *    read solely when the metadata answer is something other than "equal" —
 *    i.e. only when the body is needed either to confirm the divergence or to
 *    apply the folder version.
 *  - **"Folder wins" sweeps the dead per-scene draft slot.** Nothing reads it
 *    since plan-413 phase 6, but leaving a key behind after the row it belonged
 *    to was replaced is how stale state outlives its owner. See
 *    {@link ProjectStore._applyFolderScene}.
 *
 * ## Cache provenance (plan-373)
 *
 * One `sceneId` legitimately belongs to several projects — that is what
 * `createProjectFromScenes()` produces on purpose — while the cache has room
 * for exactly one body. Until this was tracked, opening project B with
 * project A's body in the cache made {@link ProjectStore.hydrateScene}
 * short-circuit and the next save wrote A's content onto B's own
 * `.scene.json`.
 *
 * `rv-scene-owner/<sceneId>` (see `rv-scene-owner.ts`) records where the
 * cached body came from. Three places consume it here: hydration refuses the
 * short-circuit for a foreign body, the conflict prompt names the project the
 * cache came from, and a demonstrably foreign cache defaults to "the folder
 * wins" instead of silently being adopted. An **unknown** origin keeps the
 * behaviour the store always had — the marker is additive, never a migration.
 *
 * ## Dirty guard (§4e)
 *
 * Switching or closing a project with unsaved work runs the same guard the
 * scene/model switch uses today. It is enforced *inside* `openProjectFolder()`
 * rather than in the (still unbuilt) switcher UI, so no future caller can
 * route around it.
 */

import {
  connectFolderOf,
  callStoredHandle,
  StoredHandleTimeoutError,
  getFolderHandle,
  projectHandleKey,
  requestWriteAccess,
  selectFolderForKey,
} from '../engine/rv-local-filesystem';
import {
  clearDraftsForScope,
  clearSceneDraft,
  getDraftScope,
  readScene,
  setDraftScope,
  writeScene,
} from '../hmi/scene/rv-scene-storage';
import { setActiveSceneId } from '../hmi/scene/rv-scene-mutations';
import type { ProjectSourceKey } from './connect/connect-folder-types';
import { glbSceneShell, type RvScene } from '../hmi/scene/rv-scene-types';
import { applySettingsBundle, type RVSettingsBundle } from '../hmi/rv-settings-bundle';
import {
  readSettingsFile,
  updateManifestCas,
  writeManifest,
} from './rv-project-storage';
import {
  migrateProjectScriptRefs,
  readScriptRefMigrationMarker,
} from './rv-project-refs-migration';
import { knowledgeForDocument, type RvKnowledge } from './rv-project-knowledge';
import {
  assertContainedRef,
  setDocumentRefOn,
  type DocumentRefField,
} from './rv-project-refs';
import {
  CONNECT_MIGRATION_HANDOFF,
  migrateConnectRefs,
  parseConnectMigrationHandoff,
  readConnectRefMigrationMarker,
} from './rv-project-connect-ref-migration';
import { discoverDeclaredScriptRefs } from '../rv-model-plugin-manager';
import type { FolderIndexOpen, FolderIndexTask } from './rv-project-folder-index-run';
import { readSidecarForIngestion, removeIngestedSidecar } from './rv-project-adopt-run';
import { hashMemoSource, rememberDocumentObservation } from './rv-project-hash-memo';
import { mutateManifest } from './rv-project-manifest-memo';
import { scanSceneExtras } from './rv-project-scene-extras-scan';
import {
  adoptDiscoveredDocuments as adoptScan,
  applyAdoptDelta,
  mintReferencedAssets,
  mintableReferences,
  type AdoptLogEntry,
  type WrittenGlbReference,
} from './rv-asset-identity';
import type { FolderWriterHost, FolderWriterStatus } from './rv-project-folder-writer';
import {
  BundledBackend, rootBackendOptions,
  DEMO_PROJECT_FOLDER,
  DEMO_BASE_PATH,
  DEMO_PROJECT_ID,
  DEMO_PROJECT_SLUG,
  type BundledBackendOptions,
} from './backends/bundled-backend';
import { BundledRegistry } from './rv-bundled-registry';
import { FolderBackend } from './backends/folder-backend';
import {
  withConnectConfigNotifier,
  type DocumentRecord, type ProjectBackend, type ProjectReadProvider,
} from './backends/project-backend';
import { isSelfContainedGlb, type ProjectAssetSource } from './rv-project-asset-source';
import { byteOriginOf, carryByteOrigin, codeSourceOf, markLocalInputBytes, registerLocalInputUrl } from '../engine/rv-script-trust';
import { arrayBufferOf } from './rv-scene-record';
import {
  hiddenIdsOf, mergeDocumentTiers,
  type TieredDocumentEntry,
} from './rv-project-tiers';
import type { DocumentClassification } from './rv-document-classification';
import { writeDocumentClassification } from './rv-document-classify';
import type { DocumentInfo } from './rv-document-info';
import { writeDocumentInfo } from './rv-document-info-write';
import { keepDroppedDocumentInfo, preserveLongerDocumentInfo, sameKeptText } from './rv-document-info-kept';
import { reportKeptDocumentInfoProblems, reportSummaryLengthProblems } from './rv-document-info-kept-problems';
import { clearProblemsOfCode } from '../hmi/problems-store';
import type { KeptDocumentInfo } from './rv-project-types';
import { writeDocumentPlanning } from './rv-document-planning-write';
import type { PlanningScenarioBlock } from '../planning/rv-planning-scenario';
import {
  documentKeyOf,
  documentOfEntry,
  documentsOf,
  newDocumentId,
  EXTRAS_SCAN_GENERATION,
  readDocuments,
  type DocumentStat,
} from './rv-project-documents';
import { emptySnapshot, NO_DOCUMENTS, projectNameOf } from './project-store-snapshot';
import {
  ensureWorkspaceDefaultManifest,
  isWorkspaceDefaultBackend,
  isWorkspaceDefaultProject,
  openWorkspaceDefaultBackend,
} from './rv-workspace-default';
import {
  cachedFromProject,
  isCacheFromOtherProject,
  noteSceneMembership,
  setCachedFrom,
} from './rv-scene-owner';
import {
  cacheModifiedAt,
  hasUnsavedDraft,
  resolveSceneConflict,
  type SceneConflictResolution,
} from './rv-project-conflict';
import {
  newProject,
  type RvDocumentEntry,
  type RvProject,
} from './rv-project-types';
import { beginProjectOpStep } from './project-op-progress';
import { foldProjectScanCache, repointToManifestRows, sameDocuments } from './rv-project-document-cache';
import { LS_KEY_LAST_PROJECT, probeResumeManifest, readLastProjectTarget, recordOpenedFolderProject } from './rv-project-restore-target';
export { sameDocuments } from './rv-project-document-cache';
export { LS_KEY_LAST_PROJECT, parseLastProjectTarget, type LastProjectTarget } from './rv-project-restore-target';

// ─── Read provider seam ─────────────────────────────────────────────────

/**
 * The read surface a project backend must offer.
 *
 * It moved to `backends/project-backend.ts` together with the folder
 * implementation (§2.2.2) and is re-exported here so existing importers keep
 * working. `kind` now reads `'bundled' | 'browser' | 'folder'`; `'http'` was
 * always the placeholder for what is now called `'bundled'`.
 */
export type { ProjectReadProvider };

import { ProjectStoreOpenOwner, projectOpenContext, checkProjectOpen, defaultAdoptLog } from './project-store-open-owner';
import type {
  ProjectRestoreFailure, ProjectSnapshot, OpenProjectOptions, ResolveProjectOptions,
  ResolvedActiveProject, SceneStoreLike, SceneConflictChoice, SceneConflictPromptItem,
  SceneConflictPrompt, ProjectDirtyDocument, ProjectDirtyDocumentsProbe, ProjectUnpersistedWorkProbe,
  ProjectDirtyContext, ProjectDirtyGuard, AdoptRunSummary, AdoptStoreOptions,
  ProjectChangeNotifier,
} from './project-store-open-owner';
export { defaultAdoptLog } from './project-store-open-owner';
export type {
  ProjectRestoreFailure, ProjectSnapshot, OpenProjectOptions, ResolveProjectOptions,
  ResolvedActiveProject, SceneStoreLike, SceneConflictChoice, SceneConflictPromptItem,
  SceneConflictPrompt, ProjectDirtyDocument, ProjectDirtyDocumentsProbe, ProjectUnpersistedWorkProbe,
  ProjectDirtyContext, ProjectDirtyGuard, AdoptRunSummary, AdoptStoreOptions,
  ProjectChangeNotifier,
} from './project-store-open-owner';
import { prepareOpen, assertOwns, owns, type DocumentOpenContext } from '../engine/rv-document-open';

/** The browser backend's durable manifest half, duck-typed like `rv-document-ops` does. */
type ManifestWritingBackend = { writeManifest(project: RvProject): Promise<void> };

// ─── Store ──────────────────────────────────────────────────────────────

/**
 * A write bound to one project (`expectProjectId`) reached the store while a
 * different project is open (plan-506 F14). Nothing was written into the open
 * project; the caller keeps its draft.
 */
export class ProjectChangedError extends Error {
  readonly expectedProjectId: string;
  readonly openProjectId: string | null;
  constructor(expectedProjectId: string, openProjectId: string | null) {
    super('The project changed before this edit could be saved — reopen the project to retry.');
    this.name = 'ProjectChangedError';
    this.expectedProjectId = expectedProjectId;
    this.openProjectId = openProjectId;
  }
}

export class ProjectStore {
  private readonly _openOwner = new ProjectStoreOpenOwner();
  private _project: RvProject | null = null;
  private _dir: FileSystemDirectoryHandle | null = null;
  private _provider: ProjectReadProvider | null = null;
  private _writable = false;
  /** The one backend that may write. Null when nothing is open. */
  private _backend: ProjectBackend | null = null;
  /** The always-available read-only DEMO backend (§2.2.1). Built on first resolve. */
  private _bundled: BundledBackend | null = null;
  /** The deploy ROOT, read separately from the demo since plan-737. */
  private _rootBackend: BundledBackend | null = null;
  /** Every bundled project of the deploy, the demo included (plan-2331 B1). Built on first use. */
  private _registry: BundledRegistry | null = null;
  /** Read-only backends for foreign deploy roots, keyed by base URL (F12). */
  private _remotes = new Map<string, BundledBackend>();
  /** Result of {@link resolveActiveProject}, awaiting hydration. */
  private _resolved: { backend: ProjectBackend; project: RvProject } | null = null;
  /** Folder handle of a resolved-but-not-yet-hydrated project. */
  private _pendingDir: FileSystemDirectoryHandle | null = null;
  /** Source of the open folder project (plan-2394 §2.3); set in `_adoptProject`. */
  private _sourceKey: ProjectSourceKey | null = null;
  private _documentInfoSourceKey = '';
  private _keptDocumentInfoProblems = new Set<string>();
  private _summaryLengthProblems = new Set<string>();
  private _persistedDocumentInfoProject: RvProject | null = null;
  /** Last CONNECT link, or failed browser project's id to discover through CONNECT after boot. */
  private _pendingConnectRestore: string | { projectId: string } | null = null;
  private _connectFallbackProjectId: string | null = null;
  /** Counts project opens (started or adopted); the after-boot restore yields to any of them. */
  private _openGeneration = 0;
  /** Backend document listing of the open project, split by tier. */
  private _bundledDocuments: RvDocumentEntry[] = [];
  private _userDocuments: RvDocumentEntry[] = [];
  /** The scan {@link rescanDocuments} is running, and the one follow-up it may queue (P7). */
  private _rescanRunning: Promise<void> | null = null;
  private _rescanFollowUp: Promise<void> | null = null;
  private _sceneStore: SceneStoreLike | null = null;
  private _warnings: string[] = [];
  private _unloadHandler: (() => void) | null = null;
  private _conflictPrompt: SceneConflictPrompt | null = null;
  private _dirtyGuard: ProjectDirtyGuard | null = null;
  /** plan-703 §2.7.3 — unsaved work in open documents, across the whole stack. */
  private _dirtyDocuments: ProjectDirtyDocumentsProbe | null = null;
  private _unpersistedDocuments: ProjectUnpersistedWorkProbe | null = null;
  private _lastConflicts: SceneConflictPromptItem[] = [];
  /** The single adopt run in flight, or null (plan-717 §2.2, R1-A2). */
  private _adoptRun: Promise<AdoptRunSummary> | null = null;
  private _folderIndexRun: AbortController | null = null;
  /** Tail of the {@link applyManifestDelta} queue — one delta at a time. */
  private _deltaQueue: Promise<void> = Promise.resolve();
  /** Test seams for the adopt verb — clock, quarantine window, audit sink. */
  private _adoptOptions: AdoptStoreOptions = {};

  private _listeners = new Set<() => void>();
  private _snapshot: ProjectSnapshot = emptySnapshot();

  /** Boot-restore failure, until the next deliberate open (plan-702 Punkt 3). */
  private _restoreFailure: ProjectRestoreFailure | null = null;

  /** plan-725 §2.7 — who wants to know that a config-bearing write happened. */
  private _changeNotifier: ProjectChangeNotifier | null = null;

  // ─── Project-change notifier (plan-725 §2.7) ──────────────────────────

  /**
   * Register (or clear, with `null`) the one listener for config-bearing writes.
   *
   * **Dependency inversion, and it is the point of the method.** The consumer
   * today is realvirtual CONNECT, whose store is a 2000-line feature domain
   * (MQTT, S7, EtherNet/IP defaults). Importing it from here would drag that
   * whole domain into the import graph of the central data layer, for a call
   * this layer does not care about the meaning of. So the arrow points the other
   * way: the HMI layer, which already knows both halves, hands its callback in.
   *
   * One slot rather than a listener set, deliberately: this is a wiring point
   * with exactly one owner, and a set would make "who is still registered after
   * a hot reload" a question nobody can answer.
   */
  setProjectChangeNotifier(notifier: ProjectChangeNotifier | null): void {
    this._changeNotifier = notifier;
  }

  private _beforeConnectDocumentClose: (() => Promise<void>) | null = null;
  setBeforeConnectDocumentClose(callback: (() => Promise<void>) | null): void {
    this._beforeConnectDocumentClose = callback;
  }

  /**
   * Announce a config-bearing write that happened OUTSIDE this store.
   *
   * `ProjectsDashboardHost.handleNewConnectConfig` writes a `*.connect.json`
   * with a raw `backend.writeBlob` and never touches the manifest, and the
   * cross-source document transfer writes through its own CAS wrapper — neither
   * passes any of the paths below, so both say so here instead.
   */
  notifyProjectChanged(): void {
    this._notifyConnectAsync();
  }

  /**
   * Tell the registered listener, and let nothing about it reach the caller.
   *
   * **Fire-and-forget is a hard requirement, not a convenience (F12).** Every
   * call site is the tail of a write the user is waiting on; a gateway that is
   * offline, unauthorised, busy or simply not there must not make that write
   * slow, let alone fail. So: no `await`, no rejection escaping, and the
   * listener's own gate decides whether anything goes on the wire at all.
   */
  private _notifyConnectAsync(): void {
    const notify = this._changeNotifier;
    if (!notify) return;
    try {
      notify();
    } catch (e) {
      console.warn('[project-store] change notifier threw (ignored):', e);
    }
  }

  /**
   * The one door every manifest write in this class goes through (plan-462 B2).
   *
   * Before this, each writer ran `updateManifestCas` itself and then decided,
   * on its own, whether to call {@link _notifyConnectAsync} — which is how two
   * of them ended up never notifying at all and why "does it fire twice on a
   * CAS retry?" had to be answered per call site. Three rules, stated once:
   *
   *  1. **After the final commit, never inside `apply`.** `apply` re-runs on
   *     every CAS attempt; the notify hangs off the return value, so a retried
   *     write still notifies once.
   *  2. **Only when something changed.** A revision is the hash of the
   *     serialised manifest, so `written !== read` is a true content compare —
   *     it catches a structurally identical replacement and a mutator that a
   *     rebase turned into a no-op alike. No mutator is asked to report its own
   *     effect, because after a retry it cannot know it.
   *  3. **Only when the caller says the write is config-bearing.** That is a
   *     property of the verb, not of the bytes: a marker-driven migration
   *     rewrites rows the gateway already has, and telling it so on every
   *     project open would be noise.
   *
   * @param reason names the verb, for the diagnostic when a commit fails.
   * @returns the committed manifest and whether it differs from what was on
   *   disk, or `null` when this project has no directory to commit to.
   */
  private async _commitManifest(
    reason: string,
    apply: (current: RvProject | null) => RvProject | Promise<RvProject>,
    opts: { notify: boolean; libraryMigration?: boolean; scanCache?: readonly RvDocumentEntry[]; openContext?: DocumentOpenContext; isOwner?: () => boolean },
  ): Promise<{ project: RvProject; changed: boolean } | null> {
    checkProjectOpen(opts.openContext, opts.isOwner);
    const dir = this._dir;
    if (!dir) return null;
    const backend = this._backend;
    const generation = this._openGeneration;
    // Every regular write also carries what the open-time scan learnt about the
    // scene extras (plan-506 F13): the scan itself never writes - opening a
    // project stays a read - so this is the door the `extrasScan` marker and the
    // `documentInfo` cache reach the disk through.
    const written = await updateManifestCas(
      dir, async current => {
        checkProjectOpen(opts.openContext, opts.isOwner);
        const next = await mutateManifest(current, apply, original => opts.libraryMigration === false
          ? Promise.resolve(original) : this._foldLibraryMigration(original));
        // Storage owns the final guarded attachment after its no-op check, using
        // the observation captured by the scan rather than a second enrichment.
        checkProjectOpen(opts.openContext, opts.isOwner);
        return next;
      });
    checkProjectOpen(opts.openContext, opts.isOwner);
    if (this._dir === dir && this._backend === backend && this._openGeneration === generation) {
      this._persistedDocumentInfoProject = written.project;
    }
    const changed = written.revision !== written.previousRevision;
    if (opts.notify && changed) this._notifyConnectAsync();
    if (!changed) {
      console.debug(`[project-store] ${reason}: manifest unchanged, nothing announced.`);
    }
    return { project: written.project, changed };
  }

  /**
   * The realvirtual library reference migration (plan-778 F14), folded into the
   * FIRST manifest-writing save of a writable project.
   *
   * It runs BEFORE the verb's own change, on what is on disk, so the verb sees
   * the migrated manifest: a user who removes the library in that very save
   * removes the converted entry and the marker (already set) keeps it removed.
   * The marker rides in the same write as the converted entries — there is no
   * second write. A project that is read-only, already migrated or of kind
   * `customer` (Decision B: only on request, `library.migrate`) is returned
   * as it is. Best-effort: a migration that throws must not cost the save.
   *
   * The migration module is imported on demand (eager-source ratchet): only a
   * write needs it, never the boot path, and every caller is already async.
   */
  private async _foldLibraryMigration(project: RvProject | null): Promise<RvProject | null> {
    if (!project || !this._backend?.writable) return project;
    try {
      const { migrateLibraryProject } = await import('./rv-project-library-migration');
      const result = migrateLibraryProject(project);
      return result.outcome === 'migrated' ? result.project : project;
    } catch (e) {
      console.warn('[project-store] library reference migration skipped:', e);
      return project;
    }
  }

  private _foldScanCache(project: RvProject, documents: readonly RvDocumentEntry[] = this._userDocuments): RvProject {
    return foldProjectScanCache(project, documents);
  }

  // ─── Subscription ─────────────────────────────────────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  };

  getSnapshot = (): ProjectSnapshot => this._snapshot;

  /** The open manifest, or null. */
  getProject(): RvProject | null { return this._project; }

  /** Publish confirmed folder metadata without touching document rows or open content (rule 9). */
  async acceptConfirmedProjectMetadata(project: RvProject, dir: FileSystemDirectoryHandle): Promise<void> {
    const current = this._project;
    const openDir = this._dir;
    if (!current || current.id !== project.id || !openDir) return;
    if (!await callStoredHandle(openDir, 'isSameEntry', () => openDir.isSameEntry(dir))) return;
    if (this._project !== current || this._dir !== openDir) return;
    this._project = { ...project, documents: current.documents };
    this._publish();
  }

  /** True when a project is open AND the folder accepted a readwrite grant. */
  isWritable(): boolean { return this._writable; }

  /** The backend backing the open project, or null. */
  getBackend(): ProjectBackend | null { return this._backend; }

  /** Capture with a runtime source, so a project switch cannot lend its consent. */
  getCodeConsentIdentity(): { projectId: string; projectName: string; sourceOrigin: string | null } | null {
    const project = this._project;
    const backend = this._backend;
    if (!project || !backend) return null;
    // Folder (including CONNECT) and OPFS identities are local. Only a
    // remote manifest response can name an origin, never its requested base or blob URL.
    let sourceOrigin: string | null = null;
    if (backend.kind === 'bundled') {
      const manifest = backend.codeOpening?.manifest;
      sourceOrigin = (manifest && codeSourceOf(manifest)) ?? 'unknown';
    }
    // plan-2394 E12: a CONNECT folder binds consent to id AND canonical path (connect-folder-ops.ts).
    const projectId = connectFolderOf(this._dir)?.ops.consentProjectId(project.id) ?? project.id;
    return { projectId, projectName: String(project.name ?? project.id), sourceOrigin };
  }

  /** Raw read identity; the writable surface may be a CONNECT notifier proxy. */
  getReadProvider(): ProjectReadProvider | null { return this._provider ?? this._backend; }

  /**
   * The open project's directory handle, or null for a non-folder project.
   *
   * Read-only exposure for callers that genuinely need the folder itself
   * rather than the backend's write surface — the `.rvproject` exporter
   * (plan-372 Phase 16) has to walk the real tree to zip it.
   */
  getProjectDir(): FileSystemDirectoryHandle | null { return this._dir; }

  /**
   * The always-available read-only backend: the DEMO project, over HTTP.
   *
   * Built on first use so a store that is never resolved costs nothing, and
   * so tests can inject one via {@link resolveActiveProject}.
   *
   * ## The base path is fixed HERE, never passed in (plan-737 §2.4)
   *
   * This is a lazy singleton, and it silently DISCARDS `opts` on every call but
   * the first. There are four call sites with four different options
   * (`_resolveLinkedDemoProject`, two in `main.ts`, one in
   * `ProjectsDashboardHost`), so "whoever gets here first decides" was already a
   * sharp edge — and handing it the demo's base path as a caller option would
   * have made it a correctness bug: the demo would read from
   * `demo-realvirtual/` or from the deploy root depending on which module
   * happened to boot first, which is not a property anyone can reason about.
   *
   * Constructing it here makes the call order irrelevant, which is what test
   * 9.1 pins. A caller's `basePath` is ignored on purpose — this factory
   * returns THE demo backend, and a different folder is a different backend
   * (see {@link getRemoteBackend}, {@link getRootBackend}).
   */
  getBundledBackend(opts?: BundledBackendOptions): BundledBackend {
    if (!this._bundled) {
      this._bundled = new BundledBackend({ ...opts, basePath: DEMO_BASE_PATH });
    }
    return this._bundled;
  }

  /**
   * The deploy ROOT itself — a different question from {@link getBundledBackend}.
   *
   * Before plan-737 the two were the same object, because the demo WAS the
   * deploy root: `public/project.json` was both "the demo manifest" and "this
   * deploy's manifest". Moving the demo into a folder split that identity, and
   * three consumers in {@link resolveActiveProject} were reading the demo
   * instance to answer a question about the ROOT:
   *
   *  1. the workspace-collision guard (F9) — "has this deploy published its own
   *     project?", which the demo probe would have answered `true` on almost
   *     every channel, silencing the guard's else-branch everywhere;
   *  2. the root fallback — where the backend and the manifest MUST come from
   *     the same source, or a customer's manifest gets resolved against
   *     `demo-realvirtual/` URLs;
   *  3. `main.ts`'s boot diagnosis — "no project.json at the deploy root".
   *
   * So the root gets its own instance, with no base path and its own manifest
   * latch. It costs one conditional request on a deploy that has no root
   * manifest (the hosted demo), which is the correct price for the three
   * answers above being about the thing they name.
   */
  getRootBackend(opts?: BundledBackendOptions): BundledBackend {
    if (!this._rootBackend) {
      this._rootBackend = new BundledBackend(rootBackendOptions(opts));
    }
    return this._rootBackend;
  }

  /**
   * Every bundled project of this deploy (plan-2331 B1/B12): the demo
   * (synchronous, {@link getBundledBackend} stays its singleton) plus one
   * read-only backend per entry of `demo-projects.json`.
   *
   * Built on first use and NOT loaded by building it: `registry.load()` / its
   * `ready` read the list once. Boot kicks the load (`main.ts`); every open that
   * may name a non-demo member awaits `ready` itself.
   */
  getBundledRegistry(): BundledRegistry {
    if (!this._registry) {
      this._registry = new BundledRegistry({ demo: () => this.getBundledBackend() });
    }
    return this._registry;
  }

  /** Test seam: replace the registry (before anything resolves). */
  setBundledRegistry(registry: BundledRegistry | null): void {
    this._registry = registry;
  }

  /**
   * A read-only project hosted on another deploy root (plan-700 Phase 7 / F12).
   *
   * The second backend of the store, and deliberately the same class as the
   * first: a foreign deploy root publishes exactly what our own does
   * (`project.json`, `models.json`, `scenes/index.json`), so this is a
   * `BundledBackend` pointed elsewhere with `discover` on — not a new codepath
   * that could disagree with the one that already works. `writable` is `false`
   * by construction and every write method throws `BackendNotWritableError`,
   * so no accident can push bytes at someone else's host.
   *
   * Cached per base URL: asking twice for the same host returns the same
   * backend, and with it the manifest it already fetched.
   */
  getRemoteBackend(baseUrl: string, opts: BundledBackendOptions = {}): BundledBackend {
    const key = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const existing = this._remotes.get(key);
    if (existing) return existing;
    const backend = new BundledBackend({
      ...opts,
      baseUrl: key,
      discover: true,
      id: opts.id ?? `remote:${key}`,
    });
    this._remotes.set(key, backend);
    return backend;
  }

  /** Every remote backend registered so far. Diagnostics and tests. */
  listRemoteBackends(): BundledBackend[] {
    return [...this._remotes.values()];
  }

  // ─── Attach ───────────────────────────────────────────────────────────

  /**
   * Wire the lazy-hydration pre-fetch into `SceneStore` (RR2).
   *
   * Both unguarded callers of `openScene()` — the Models-panel row click and
   * the `web_scene_open` MCP tool — go through `SceneStore.openScene()`, so
   * one hook there covers both without touching either call site.
   */
  attachToSceneStore(store: SceneStoreLike): void {
    this._sceneStore = store;
    store.setSceneHydrator(id => this.hydrateScene(id));
  }

  detachFromSceneStore(): void {
    this._sceneStore?.setSceneHydrator(null);
    this._sceneStore = null;
  }

  // ─── Prompt / guard installation ──────────────────────────────────────

  /**
   * Install the per-scene conflict prompt (§4c). Null restores the safe
   * default: keep the cache, which never destroys unsaved work.
   */
  setConflictPrompt(prompt: SceneConflictPrompt | null): void {
    this._conflictPrompt = prompt;
  }

  /** Install the unsaved-changes gate used when leaving a project (§4e). */
  setDirtyGuard(guard: ProjectDirtyGuard | null): void {
    this._dirtyGuard = guard;
  }

  /**
   * Install the probe that reports unsaved OPEN DOCUMENTS (plan-703 §2.7.3).
   *
   * The asset editor installs it for the whole app lifetime, not per mode: the
   * question "does anything unsaved exist" is asked from a *different* surface
   * (the projects dashboard), and a probe that only existed while editor mode
   * was active would answer "no" precisely when it matters.
   */
  setDirtyDocumentsProbe(probe: ProjectDirtyDocumentsProbe | null): void {
    this._dirtyDocuments = probe;
  }

  /**
   * Install the probe that reports open documents with an ARMED draft write
   * (plan-710 F7). Installed alongside the dirty probe, for the same lifetime
   * and the same reason — see {@link setDirtyDocumentsProbe}.
   */
  setUnpersistedWorkProbe(probe: ProjectUnpersistedWorkProbe | null): void {
    this._unpersistedDocuments = probe;
  }

  /** Conflicts raised by the most recent open. Diagnostics and tests. */
  getLastConflicts(): SceneConflictPromptItem[] {
    return [...this._lastConflicts];
  }

  // ─── Open ─────────────────────────────────────────────────────────────

  private async _failProjectOpen(context: DocumentOpenContext): Promise<void> {
    assertOwns(context);
    const warnings = this._warnings;
    await this.closeProject(context, true);
    assertOwns(context);
    await this._sceneStore?.unloadForProjectSwitch?.(context);
    assertOwns(context);
    setActiveSceneId(null);
    this._warnings = warnings;
    this._publish(context);
    this._openOwner.showProjects(context);
  }

  /**
   * Open the shipped demo project (`DemoRealvirtual`).
   *
   * It is the one project that is always reachable — it needs no folder
   * handle and no permission grant — so the projects list can offer it next
   * to the workspace folders. Switching away from a folder project goes
   * through the same close path as any other switch, dirty guard included.
   */
  async openDemoProject(openContext?: DocumentOpenContext): Promise<boolean> {
    return this.openBundledProject(DEMO_PROJECT_ID, openContext);
  }

  /**
   * Open a bundled project of this deploy by its project id (plan-2331 B2) —
   * the demo is the special case that never waits for the registry.
   *
   * Any other id waits for the registry's one load (B12) and is looked up THERE,
   * never guessed: an id the registry does not know throws a named error (the
   * caller reports "could not be opened"), it never opens the demo instead.
   * A non-demo member is recorded as the restore target `{bundled, id}` (B11).
   */
  async openBundledProject(projectId: string, inherited?: DocumentOpenContext): Promise<boolean> {
    const request = prepareOpen('project-switch', projectId, inherited);
    request.check();
    this.beginProjectOpen();
    const registry = this.getBundledRegistry();
    let entry = registry.get(projectId);
    if (!entry) {
      await registry.ready;
      request.check();
      entry = registry.get(projectId);
    }
    if (!entry) {
      throw new Error(`"${projectId}" is not a bundled project of this deploy.`);
    }
    const { backend, isDemo } = entry;
    // "Already open" must mean OPEN AND PUBLISHED. A half-adopted state
    // (backend set, adoption aborted before publish) used to satisfy the bare
    // identity check, so every click reported success and rendered nothing.
    // Re-publishing here is what heals that state instead of preserving it.
    if ((this._backend === backend || this._provider === backend) && this._project) {
      this.selectCurrentProject();
      this._publish(request.context);
      return true;
    }
    if (this._backend && await this._runDirtyGuard('switch') === 'cancel') {
      request.check();
      return false;
    }
    const openContext = request.commit();
    return this._openOwner.run(openContext, async begun => {
      const leaving = this._project?.name ?? null;
      const narrate = await this._openOwner.narrator(openContext);
      try {
        if (this._backend) {
          if (leaving) await narrate.say(`Closing ${leaving}…`);
          begun();
          await this.closeProject(openContext);
          assertOwns(openContext);
        }
        const project = await backend.readManifest();
        assertOwns(openContext);
        if (!project) return false;
        await narrate.say(`Opening ${project.name}…`);
        begun();
        if (!await this._adoptProject(backend, project, openContext)) return false;
        // A deliberate open answers the boot-restore failure, whichever project
        // the user chose (plan-702 Punkt 3).
        assertOwns(openContext);
        this._restoreFailure = null;
        // B11: the next boot comes back to THIS bundled project. The demo keeps
        // its pre-2331 reload behaviour (deploy root / demo fallback), so nothing
        // is recorded for it.
        if (!isDemo) {
          writeLocalStorage(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: 'bundled', projectId: project.id }));
        }
        this._publish(openContext);
        return true;
      } finally {
        narrate.done();
      }
    }, () => this._failProjectOpen(openContext), this.getBundledRegistry().get(projectId)?.name ?? projectId);
  }

  /**
   * Open the implicit browser project "My Workspace" (plan-726 follow-up).
   *
   * The workspace stopped being the projectless boot answer the moment the
   * deploy root carries a manifest — but the documents the eager `scn_`
   * migration converted still live in it, and so does everything a visitor
   * saved before the root manifest arrived. This is the verb the
   * cross-project hop in `SceneStore.openScene` uses to reach them. Same
   * shape as `openDemoProject`, and the dirty guard applies for the same
   * reason: the hop must not be the thing that silently drops unsaved work.
   */
  async openWorkspaceProject(opts: { skipDirtyGuard?: boolean; openContext?: DocumentOpenContext } = {}): Promise<boolean> {
    const request = prepareOpen('project-switch', 'My Workspace', opts.openContext);
    request.check();
    this.beginProjectOpen();
    if (this._backend && this._project && isWorkspaceDefaultProject(this._project)) {
      this.selectCurrentProject();
      this._publish(request.context);
      return true;
    }
    if (!opts.skipDirtyGuard && this._backend && await this._runDirtyGuard('switch') === 'cancel') {
      request.check();
      return false;
    }
    const openContext = request.commit();
    return this._openOwner.run(openContext, async begun => {
      const leaving = this._project?.name ?? null;
      const narrate = await this._openOwner.narrator(openContext);
      try {
        if (this._backend) {
          if (leaving) await narrate.say(`Closing ${leaving}…`);
          begun();
          await this.closeProject(openContext);
          assertOwns(openContext);
        }
        const backend = openWorkspaceDefaultBackend();
        const project = await backend.readManifest();
        assertOwns(openContext);
        if (!project) return false;
        await narrate.say(`Opening ${project.name}…`);
        begun();
        if (!await this._adoptProject(backend, project, openContext)) return false;
        assertOwns(openContext);
        this._restoreFailure = null;
        this._publish(openContext);
        return true;
      } finally {
        narrate.done();
      }
    }, () => this._failProjectOpen(openContext), 'My Workspace');
  }

  /** Show the picker in readwrite mode and open the chosen folder. */
  async pickAndOpenProject(opts: OpenProjectOptions = {}): Promise<boolean> {
    const openContext = prepareOpen('project-switch', 'pick project', opts.openContext);
    openContext.check();
    const handle = await selectFolderForKey('rv-project-pick');
    openContext.check();
    if (!handle) return false;
    return this.openProjectFolder(handle, { ...opts, openContext });
  }

  /**
   * Open a project folder.
   *
   * Each load step is conditional (§1.1 R1): a missing section skips its
   * step in silence. No blind `getDirectoryHandle('docs')` that would throw
   * `NotFoundError` on a project that is legitimately just scenes.
   */
  async openProjectFolder(
    dir: FileSystemDirectoryHandle,
    opts: OpenProjectOptions = {},
  ): Promise<boolean> {
    const request = prepareOpen('project-switch', dir.name, opts.openContext);
    request.check();
    this.beginProjectOpen();
    // §4e — a switch away from unsaved work asks first. The check lives here,
    // not in the switcher UI, so that no caller can route around it.
    if (this._project && !opts.skipDirtyGuard && await this._runDirtyGuard('switch') === 'cancel') {
      request.check();
      return false;
    }

    // ── readwrite upgrade; refusal degrades to read-only, never to a throw ──
    //
    // FIRST, and before anything that awaits. `requestPermission()` needs the
    // transient user activation of the click that got us here, and every await
    // in front of it spends part of that window — the module import and the
    // paint waits of the narration below included. Asking here also puts the
    // question in the right order: we do not tear down the open project until
    // we know the arriving one can be written to.
    request.check();
    let writable = false;
    if (opts.skipPermissionRequest) {
      writable = true;
    } else {
      try {
        writable = await requestWriteAccess(dir);
      } catch {
        writable = false;
      }
    }

    // The narration starts only after the dirty guard and the permission
    // prompt: both are real modal questions, and an overlay behind either
    // would announce a switch the user may still be about to cancel.
    const openContext = request.commit();
    let refusalReason = '';
    const refuse = (reason: string) => {
      refusalReason = reason;
      // Immediate callers read this refusal from the snapshot. The next publication
      // restores the kept project's own warnings, which this attempt never changes.
      this._publish(openContext, [reason]);
      return false;
    };
    return this._openOwner.run(openContext, async begun => {
      const leaving = this._project?.name ?? null;
      const narrate = await this._openOwner.narrator(openContext);
      try {
        // #985: validate the destination while the editor can still return to
        // the original backend. Closing it also drops its scoped drafts.
        assertOwns(openContext);
        const backend = new FolderBackend(dir, {
          writable,
          writerHost: this._writerHost(dir),
        });
        const connectOps = connectFolderOf(dir)?.ops;
        let project = await backend.readManifest();
        assertOwns(openContext);
        if (project) connectOps?.rememberManifest(project, true);
        if (!project) {
          if (!opts.createIfMissing) return refuse('No readable project.json in this folder.');
          // plan-2394 E9: no project.json is never created through CONNECT (ops.refusalToOpen).
          const connectRefusal = await connectFolderOf(dir)?.ops.refusalToOpen(false);
          assertOwns(openContext);
          if (connectRefusal) return refuse(connectRefusal);
          if (!writable) return refuse('Cannot create a project here without write access.');
          project = newProject(opts.name ?? dir.name ?? 'Untitled project');
          assertOwns(openContext);
          await writeManifest(dir, project);
          assertOwns(openContext);
        }

        // plan-2394 M6: a CONNECT folder opens only from a complete tree (named refusal otherwise).
        const incomplete = await connectFolderOf(dir)?.ops.refusalToOpen(true);
        assertOwns(openContext);
        if (incomplete) {
          if (!opts.connectRestore) return refuse(incomplete);
          refusalReason = incomplete;
          this._restoreFailure = {
            projectId: project.id, projectName: project.name, reason: 'unreadable', connectRefusal: incomplete,
          };
          this._publish(openContext);
          return false;
        }

        if (leaving) await narrate.say(`Closing ${leaving}…`);
        begun();
        await this.closeProject(openContext);
        assertOwns(openContext);
        // The manifest supplies the real name, with the folder name as fallback.
        await narrate.say(`Opening ${project.name || dir.name}…`);
        assertOwns(openContext);
        this._warnings = [];
        this._lastConflicts = [];
        // Pushed here rather than where `writable` is decided: `_warnings` is
        // reset just above, so an earlier push would be wiped.
        if (!writable) {
          this._warnings.push('Write access was declined — the project opens read-only.');
        }

        connectOps?.onManifestWritten(p => {
          if (this._provider === backend) { this._adoptWrittenManifest(p); this._publish(); }
        });

        assertOwns(openContext);
        this._dir = dir;
        if (!await this._adoptProject(backend, project, openContext)) {
          refusalReason = this._warnings.join(' ');
          return false;
        }
        // A deliberate open answers the boot-restore failure (plan-702 Punkt 3).
        assertOwns(openContext);
        this._restoreFailure = null;
        await recordOpenedFolderProject(dir, project, true, openContext);
        assertOwns(openContext);

        this._publish(openContext);
        return true;
      } finally {
        narrate.done();
      }
    }, () => this._failProjectOpen(openContext), opts.name ?? dir.name, () => ({
      reason: refusalReason, problemOnly: opts.connectRestore === true,
    }));
  }

  /**
   * The shared tail of every open path: adopt a resolved backend + manifest.
   *
   * Order is load-bearing, and every step of it was already load-bearing
   * before this refactor:
   *
   *  1. **Draft scope first** (RR4) — everything below reads scoped keys.
   *  2. **Reconcile before seeding** (§4c) — the active scene must be
   *     hydrated from whichever side won, not from whatever was cached.
   *  3. **`activate()` last** (§2.2.1b) — the write side comes up only once
   *     the reads are settled, so reconciliation can never echo back to disk.
   */
  private async _adoptProject(
    backend: ProjectBackend,
    project: RvProject,
    openContext: DocumentOpenContext = projectOpenContext(project.name),
    folder?: FolderIndexOpen,
  ): Promise<boolean> {
    assertOwns(openContext);
    if (backend instanceof FolderBackend && !folder) {
      return this._runFolderIndex(backend, project,
        this._adoptProject.bind(this, backend, project, openContext), () => owns(openContext));
    }
    const step = async <T>(work: Promise<T>): Promise<T> => {
      const value = await (folder?.step ? folder.step(work) : work);
      assertOwns(openContext);
      return value;
    };
    // plan-2852 P1b A (D29): the manifest's session policy stands BEFORE anything is adopted, written or restored.
    setManifestSessionOnly(project);
    const documentInfoSource = this._dir ? await hashMemoSource(this._dir) : '';
    assertOwns(openContext);
    this._openGeneration++;
    if (this._connectFallbackProjectId !== project.id) this._connectFallbackProjectId = null;
    // Wrapped once, here, because this is the only place a backend is adopted —
    // so every writer that ever reaches one, inside this class or through
    // `getBackend()`, writes a CONNECT configuration body through the notifier
    // (plan-462 B2). `_provider` stays the raw backend: it is the read surface.
    assertOwns(openContext);
    this._backend = withConnectConfigNotifier(backend, () => { if (this._provider === backend) this._notifyConnectAsync(); });
    assertOwns(openContext);
    this._provider = backend;
    assertOwns(openContext);
    this._project = project;
    assertOwns(openContext);
    this._persistedDocumentInfoProject = project;
    assertOwns(openContext);
    this._writable = backend.writable;
    // plan-2394 §2.3: the source is part of the identity. `this._dir` is set by both callers
    // (openProjectFolder and hydrateProjectScenes) before they get here.
    const connect = connectFolderOf(this._dir);
    assertOwns(openContext);
    this._sourceKey = connect ? connect.ops.sourceKey : this._dir ? `handle:${project.id}` : null;
    // Recents use the legacy source key above. A repair must distinguish two
    // browser folders carrying the same project id, using actual handle identity.
    assertOwns(openContext);
    this._documentInfoSourceKey = connect ? connect.ops.sourceKey : documentInfoSource;
    assertOwns(openContext);
    clearProblemsOfCode('document-description-kept');
    this._keptDocumentInfoProblems.clear();
    assertOwns(openContext);
    clearProblemsOfCode('document-summary-too-long');
    this._summaryLengthProblems.clear();
    assertOwns(openContext);
    folder?.adopted();
    const isBundledBackend = backend.kind === 'bundled';

    // The one list, split by the same tier rule and reconciled against the
    // files before anybody sees it (§2.5). Failure is non-fatal by design: an
    // out-of-date classification cache is a display detail, and letting it take
    // a project open down would be the worst possible trade.
    //
    // ONE call (plan-744 §8): a second `listModels()` against the same backend
    // used to feed a models view, which on a folder project meant a second
    // directory walk per open. That view is gone too (plan-777 P3).
    assertOwns(openContext);
    beginProjectOpStep('Listing documents');
    // plan-2394 M6: an incomplete CONNECT tree is not an empty project; it fails the open by name.
    const documents = await step(folder?.documents?.() ?? backend.listDocuments().catch((e: unknown) => {
      if ((e as { code?: string } | null)?.code === 'TREE_INCOMPLETE') throw e;
      return [];
    }));
    assertOwns(openContext);
    beginProjectOpStep(`Reading document headers (${documents.length})`);
    const scanned = await step(this._scanSceneExtras(backend, documents, folder?.source, openContext));

    assertOwns(openContext);
    this._bundledDocuments = isBundledBackend ? scanned : [];
    assertOwns(openContext);
    this._userDocuments = isBundledBackend ? [] : scanned;

    // RR4 — isolate this project's per-base drafts from every other context.
    //
    // The bundled/Sample project is the deliberate exception, and getting it
    // wrong is data loss rather than cosmetics: every draft written before
    // this plan lives at the **unscoped** key `rv-scenes/draft/<baseKey>`.
    // Since Sample is now adopted on every boot without a folder, scoping it
    // would hide all of them behind `prj_sample:<baseKey>` — and the next
    // `closeProject()` would `clearDraftsForScope()` them away. The unscoped
    // keyspace *is* Sample's keyspace (§2.4); that is what "the loose scenes
    // belong to Sample" means in storage terms.
    //
    // "My Workspace" inherits that exception verbatim (plan-716 §2.2, Risiko 4).
    // It is now the project adopted on every boot without a folder — the exact
    // role the comment above describes — so the unscoped keyspace is ITS
    // keyspace. Scoping it to `workspace-default:<baseKey>` would hide every
    // pre-716 draft and then have `closeProject()` clear them away, which is the
    // draft loss the plan forbids. The scoped/unscoped rename of the draft slots
    // is Phase 2's job (§2.3e), not a side effect of wiring the project up.
    //
    // plan-2331 B6: the exception is the DEMO's, not every bundled backend's. A
    // further bundled project of the registry gets its own scope by project id,
    // so two of them can never share a draft slot for the same document path;
    // the demo (and the root/remote backends) keep the unscoped keys unchanged.
    const unscoped = (backend.kind === 'bundled' && !this._registry?.isMemberBackend(backend))
      || isWorkspaceDefaultBackend(backend);
    assertOwns(openContext);
    setDraftScope(unscoped ? null : this._cacheOwnerId(project.id));

    assertOwns(openContext);
    beginProjectOpStep('Reconciling cached scenes');
    await step(this._reconcileScenes(project, openContext));
    assertOwns(openContext);
    beginProjectOpStep('Loading the active scene');
    await step(this._seedSceneMetas(project, openContext));
    assertOwns(openContext);
    beginProjectOpStep('Applying project settings');
    await step(this._applySettings(project, openContext));

    assertOwns(openContext);
    beginProjectOpStep('Activating the project');
    assertOwns(openContext);
    await step(this._openOwner.activate(backend, openContext, () => this._provider === backend));
    // The one write that "creates" My Workspace, and the first legal moment for
    // it: `writeManifest()` refuses on an inactive backend. Idempotent on the
    // fixed key, so a second boot writes nothing (Risiko 7).
    assertOwns(openContext);
    await step(ensureWorkspaceDefaultManifest(backend, project));
    if (backend instanceof FolderBackend) { assertOwns(openContext); backend.onStatus(() => { if (this._provider === backend) this._publish(); }); }
    assertOwns(openContext);
    this._installUnloadFlush();

    // plan-717 §2.2 — the adopt verb, at the END of the open and never before
    // `activate()`: the folder writer does not exist until then, and the adopt
    // works on `this._project`, which the steps above may have replaced. Every
    // caller of this method publishes right after it, so the run defers its own
    // publish and the whole open stays at one (R1-A3b).
    assertOwns(openContext);
    beginProjectOpStep('Registering new and changed files');
    await step(this._adoptQuietly(folder?.adopt, openContext));
    // plan-718 §2.7 — AFTER adopt, and it has to be: the migration binds
    // document ROWS, and on a folder project the rows for `models/**` do not
    // exist until the adopt run has created them.
    assertOwns(openContext);
    beginProjectOpStep('Migrating project bindings');
    await step(this._migrateScriptRefsQuietly(openContext));
    await step(this._adoptConnectHandoffQuietly(openContext));
    return true;
  }

  /**
   * The project identity the scene cache, its ownership marker and the draft scope use
   * (plan-2394 R2-5). A CONNECT folder adds its source: two folders with the same project id
   * (a browser folder and a CONNECT link, or two CONNECT links) never share cached bodies,
   * ownership or drafts. Every other project keeps its bare id, exactly as before.
   */
  private _cacheOwnerId(projectId: string): string {
    return this._sourceKey?.startsWith('connect:') ? `${projectId}@${this._sourceKey}` : projectId;
  }

  /** Where the open folder project comes from (plan-2394 §2.3); null when none is open. */
  getSourceKey(): ProjectSourceKey | null {
    return this._sourceKey;
  }

  /** Physical source binding for document.infoSet.expect; session-only for browser handles. */
  getDocumentInfoSourceKey(): string {
    return this._documentInfoSourceKey;
  }
  private _runFolderIndex: FolderIndexTask = async (backend, project, work, isOwner) => {
    if (isOwner && !isOwner()) return false;
    this._folderIndexRun?.abort();
    const abort = this._folderIndexRun = new AbortController();
    const { runFolderIndex } = await import('./rv-project-folder-index-run');
    if (isOwner && !isOwner()) { abort.abort(); return false; }
    return runFolderIndex(this, () => [this._provider, this._adoptOptions, this._warnings],
      backend, project, abort, work, isOwner);
  };

  /** Callbacks the folder writer needs from this store. */
  private _writerHost(dir?: FileSystemDirectoryHandle): FolderWriterHost {
    return {
      getDirectory: () => (this._writable && (!dir || this._dir === dir) ? this._dir : null),
      getManifest: () => this._project ?? newProject('Untitled project'),
      setManifest: (p) => { if (!dir || this._dir === dir) { this._adoptWrittenManifest(p); this._publish(); } },
    };
  }

  /**
   * Reopen a project from the "Recent" list (§4.5).
   *
   * Unlike {@link restoreLastProject} this **does** prompt: the user just
   * clicked the project, so the browser's re-grant dialog is expected rather
   * than an ambush. Returns false when the grant is refused or the handle has
   * gone stale — the caller reports it, the open project stays as it was.
   */
  async openRecentProject(
    projectId: string,
    opts: OpenProjectOptions = {},
  ): Promise<boolean> {
    const openContext = prepareOpen('project-switch', projectId, opts.openContext);
    openContext.check();
    this.beginProjectOpen();
    const handle = await getFolderHandle(projectHandleKey(projectId), {
      mode: 'readwrite',
      prompt: true,
    });
    openContext.check();
    if (!handle) return false;
    return this.openProjectFolder(handle, { skipPermissionRequest: true, ...opts, openContext });
  }

  /**
   * Restore the project opened last session, if its handle is still granted.
   * Returns true when a project was restored. Never prompts: a boot-time
   * permission dialog on every reload would be its own bug.
   */
  async restoreLastProject(inherited?: DocumentOpenContext): Promise<boolean> {
    const openContext = prepareOpen('project-switch', 'restore project', inherited);
    openContext.check();
    const target = readLastProjectTarget();
    if (!target) return false;
    if (target.backend === 'browser') return this.openWorkspaceProject({ openContext });
    // B11: a bundled target goes back through the registry, never a folder handle.
    if (target.backend === 'bundled') {
      try { return await this.openBundledProject(target.projectId, openContext); } catch { return false; }
    }
    // A CONNECT link is reopened only by the after-boot restore (connect-boot-restore.ts), never
    // here and never as the browser twin with the same id (plan-2394 rework 2).
    if (target.connectFolderId) return false;
    const lastId = target.projectId;
    const handle = await getFolderHandle(projectHandleKey(lastId), {
      mode: 'readwrite',
      prompt: false,
    });
    openContext.check();
    if (!handle || !await probeResumeManifest(handle)) return false;
    openContext.check();
    return this.openProjectFolder(handle, { skipPermissionRequest: true, openContext });
  }

  /**
   * Open a project folder CONNECT has linked (plan-2394), by its link id: no file dialog, no
   * permission prompt (CONNECT checks every request itself), no IndexedDB entry. Returns false
   * when CONNECT does not list the link, does not answer, or the folder has no project.json; the
   * named reason, if there is one, lands in the warnings.
   */
  async openConnectFolder(folderId: string, opts: OpenProjectOptions = {}): Promise<boolean> {
    const request = prepareOpen('project-switch', folderId, opts.openContext);
    request.check();
    this.beginProjectOpen();
    if (__RV_EMBED__) return false;
    const { openConnectProject } = await import('./connect/connect-project-folders');
    request.check();
    return openConnectProject(this, folderId, { ...opts, openContext: request }, message => {
      request.check();
      this._publish(request.context, [message]);
    });
  }

  /**
   * True while a deferred CONNECT target waits for {@link takePendingConnectRestore}: a project
   * restore is still coming after the boot (plan-2578 fix 10 — the Projects dashboard must not
   * open over it). Peeks, never takes.
   */
  get hasPendingConnectRestore(): boolean {
    return this._pendingConnectRestore !== null;
  }

  /**
   * The deferred CONNECT target, once: a link id, or a failed browser target to find by project id.
   * The caller discovers and restores it after boot (plan-2394 M4), never in the load path.
   */
  takePendingConnectRestore(): string | { projectId: string } | null {
    const id = this._pendingConnectRestore;
    this._pendingConnectRestore = null;
    return id;
  }

  /** Changes with every project open, started or adopted (plan-2394 rework 2: the restore yields). */
  get projectOpenGeneration(): number {
    return this._openGeneration;
  }

  /** Invalidate deferred restore before the first await, including create/import work. */
  beginProjectOpen(): void {
    this._openGeneration++;
    this._pendingConnectRestore = null;
  }

  /** A deliberate selection or save makes the CONNECT boot fallback the next boot's target. */
  selectCurrentProject(): void {
    const project = this._project;
    if (!project || project.id !== this._connectFallbackProjectId || !this._backend) return;
    this.beginProjectOpen();
    this._connectFallbackProjectId = null;
    writeLocalStorage(LS_KEY_LAST_PROJECT, JSON.stringify({ backend: this._backend.kind, projectId: project.id }));
  }

  // ─── Boot, in two halves (§2.10) ──────────────────────────────────────

  /**
   * Half one: work out which project is active and read its metadata.
   *
   * Runs **before** `initSceneStore()` and touches the `SceneStore` not at
   * all. That is the whole point. Boot has a cycle otherwise: `entries` and
   * `availablePublishedScenes` have to be in place before the `SceneStore`
   * constructor reads them, but the only pre-existing resolution function
   * (`restoreLastProject`) requires an already-attached store. Swapping the
   * two lines would either crash `attachToSceneStore` or break the Examples
   * mirroring — hence a split rather than a reorder.
   *
   * The backend is opened **read-only**: `activate()` belongs to
   * {@link hydrateProjectScenes}, so nothing can be written before the store
   * is attached.
   */
  async resolveActiveProject(opts: ResolveProjectOptions = {}): Promise<ResolvedActiveProject> {
    const bundled = opts.bundledBackend ?? this.getBundledBackend(opts.bundled);
    this._bundled = bundled;
    if (opts.bundledRegistry) this._registry = opts.bundledRegistry;

    let backend: ProjectBackend | null = null;
    let project: RvProject | null = null;
    let dir: FileSystemDirectoryHandle | null = null;

    // A remote deploy root wins over the restored project (F12): it was named
    // explicitly for this load. Read-only throughout — the backend refuses
    // every write — so this can never touch the user's own folders. A host
    // that does not answer falls through to the normal resolution below
    // rather than failing boot.
    if (opts.remoteBaseUrl) {
      try {
        const remote = this.getRemoteBackend(opts.remoteBaseUrl);
        const manifest = await remote.readManifest();
        // Both halves, still. Since plan-735 they say the same thing — a base
        // URL that serves no `project.json` yields `null` now, where it used to
        // yield the synthetic demo manifest — so this is belt-and-braces rather
        // than the load-bearing distinction it once was. Kept as it is because
        // `hasDeployedManifest()` is the SENTENCE ("this host published a
        // project") and `manifest` is the value, and a caller pointing at
        // someone else's URL should read the sentence.
        if (manifest && remote.hasDeployedManifest()) {
          backend = remote;
          project = manifest;
        }
      } catch {
        // Unreachable, CORS-blocked or serving something that is not a project.
      }
    }

    // A hosted boot (F4b) resolves nothing but its served project.
    const remoteOnly = opts.remoteRequired === true;
    // B11: the restore target is a PAIR. A `bundled` target is resolved against
    // the registry below and never looked up as a folder handle; a folder target
    // (or a bare id from an older build) takes the folder path exactly as before.
    const lastTarget = remoteOnly || opts.projectId !== undefined || opts.noResume ? null : readLastProjectTarget();
    const projectLink = opts.projectId !== undefined && !remoteOnly ? await import('./rv-project-link') : null;
    const wanted = remoteOnly ? null
      : (opts.projectId ?? (lastTarget?.backend === 'folder' ? lastTarget.projectId : null));
    if (projectLink) this._resolved = this._pendingDir = this._restoreFailure = this._pendingConnectRestore = null;
    const onLinkManifest = (linked: FolderBackend, p: RvProject) => { if (this._provider === linked) { this._adoptWrittenManifest(p); this._publish(); } };
    if (projectLink && opts.source === 'connect') ({ backend, project, dir } = await projectLink.resolveConnectOnlyLink(opts.projectId!, this._writerHost(), onLinkManifest));
    const folderId = projectLink && !backend ? projectLink.resolveLinkedProjectId(opts.projectId!) : wanted;

    // ── A restored bundled project (plan-2331 B11/B12) ─────────────────────
    // Waits for the registry's one load; an id it does not know (the project
    // left the deploy) falls through to the normal resolution, silently — the
    // deploy changed, nothing the user did failed.
    if (!backend && lastTarget?.backend === 'bundled') {
      const member = await this._resolveRegistryMember(lastTarget.projectId, { byName: false });
      if (member) { backend = member.backend; project = member.project; }
    }
    if (!backend && lastTarget?.backend === 'browser') {
      const workspace = openWorkspaceDefaultBackend();
      const manifest = await workspace.readManifest();
      if (manifest) { backend = workspace; project = manifest; }
    }

    // ── `?project=<slug>` naming the bundled demo (plan-726 F7) ───────────
    //
    // `opts.projectId` carries whatever `?project=` said, and the only thing
    // this function ever did with it was look for a FOLDER HANDLE under that
    // key. The bundled demo has no folder handle and never will, so
    // `?project=demorealvirtual` — the canonical name the backend has exported
    // as `DEMO_PROJECT_SLUG` all along — resolved to nothing and fell through
    // to whatever the last session had open.
    //
    // Matched against the id as well as the slug because both spellings are in
    // circulation: `prj_sample` is what `localStorage` and the recents list
    // hold, `demorealvirtual` is what a person would type or share. Only ever
    // when it was named EXPLICITLY (`opts.projectId`), never from
    // `readLastProjectId()` — a restored session must keep going through the
    // normal resolution so a folder project stays a folder project.
    if (!backend && opts.projectId && !remoteOnly) {
      const named = opts.projectId.trim().toLowerCase();
      if (named === DEMO_PROJECT_SLUG || named === DEMO_PROJECT_ID.toLowerCase()) {
        const manifest = await bundled.readManifest();
        if (manifest) {
          backend = bundled;
          project = manifest;
        }
      } else if (isWorkspaceDefaultProject(opts.projectId.trim())) {
        // plan-2589: the browser project is named in links like every other project. It has no
        // folder handle, so the folder lookup below could only report a failed grant for it.
        const workspace = openWorkspaceDefaultBackend();
        const manifest = await workspace.readManifest();
        if (manifest) { backend = workspace; project = manifest; }
      }
    }

    // ── A CONNECT folder open last time (plan-2394 M4) ───────────────────
    // The boot never waits for CONNECT: it resolves the fallback below and the link is restored
    // AFTER the boot (`takePendingConnectRestore`, connect-boot-restore.ts).
    this._pendingConnectRestore = lastTarget?.connectFolderId ?? null;

    if (!backend && wanted && !lastTarget?.connectFolderId) {
      try {
        // `prompt: false` — a permission dialog on every reload would be its
        // own bug. A project whose grant lapsed simply falls back to bundled.
        const handle = await getFolderHandle(projectHandleKey(folderId!), {
          mode: 'readwrite',
          prompt: false,
        });
        if (handle && await probeResumeManifest(handle)) {
          const folder = new FolderBackend(handle, {
            writable: true,
            id: `folder:${folderId}`,
            writerHost: this._writerHost(handle),
          });
          const manifest = await folder.readManifest();
          if (manifest) {
            backend = folder;
            project = manifest;
            dir = handle;
          } else {
            // Grant held, folder answered, but no readable manifest — renamed,
            // moved, deleted or an I/O error. Record it so boot can say so
            // instead of silently landing in the bundled project (plan-702).
            this._restoreFailure = {
              projectId: wanted,
              projectName: projectNameOf(wanted),
              reason: 'unreadable',
            };
          }
        } else {
          // No handle without a prompt — the grant lapsed. The fallback below
          // is still the right boot answer; the record makes it visible.
          this._restoreFailure = {
            projectId: wanted,
            projectName: projectNameOf(wanted),
            reason: 'permission',
          };
        }
      } catch {
        // A stale handle or a refused grant is not an error here — the
        // bundled project below is always a valid answer. But it IS a failed
        // restore, and the user gets told rather than a console reader.
        this._restoreFailure = {
          projectId: wanted,
          projectName: projectNameOf(wanted),
          reason: 'unreadable',
        };
      }
    }

    // A failed browser resume may be the same project CONNECT serves. Discover it only after boot;
    // a healthy browser handle above keeps its existing path without any CONNECT wait or import.
    if (!backend && !opts.projectId && lastTarget?.backend === 'folder'
      && !lastTarget.connectFolderId && this._restoreFailure?.projectId === lastTarget.projectId) {
      this._pendingConnectRestore = { projectId: lastTarget.projectId };
    }

    // ── `?project=<id|code>` naming a further bundled project (plan-2331 B3) ──
    // AFTER the folder lookup on purpose: a linked, writable folder with the
    // same id stays the local project (B11 — `folder` is never bundled). Only
    // an explicit name reaches the registry, and only then is it awaited.
    if (!backend && opts.projectId && !remoteOnly) {
      const member = await this._resolveRegistryMember(opts.projectId, { byName: true });
      if (member) {
        backend = member.backend;
        project = member.project;
        // The folder lookup above found nothing under this name — that is not
        // a failed restore when the name was a bundled project all along.
        if (this._restoreFailure?.projectId === opts.projectId) this._restoreFailure = null;
      }
    }

    // The demo project as a real, writable folder whenever the workspace holds
    // it (§2.3). The bundled backend below is an HTTP fallback for a deploy —
    // adopting it while the folder sits right there in the workspace made
    // DemoRealvirtual permanently read-only: no new scene, no new asset, and a
    // user tier that `_mergeTiers` drops on the floor. Only ever runs when the
    // workspace grant is already in hand, so it cannot raise a boot prompt.
    // Asked ONCE, here, and reused by both branches below. `readManifest()` is
    // memoised, so this is the same single fetch the fallback would have made.
    // Guarded since plan-735 3d (R6). Before it, a `null` from here was
    // impossible and a THROW from here was survivable only by luck: the
    // `remoteBaseUrl` branch above has always had its own try/catch, this one
    // never did, and `_fetchJson()` swallows the ordinary failures — so the
    // residual throws (a `file://` page whose `fetch` rejects synchronously, a
    // hostile `fetch` polyfill) went straight past `resolveActiveProject()` and
    // took the whole boot with them. Now that a missing manifest is a NORMAL,
    // reported outcome rather than an impossible one, the throw beside it has
    // to be normal too: no project resolved, fall through to the resolution
    // below exactly as a 404 does.
    // ── Two probes, two questions (plan-737 §2.4) ─────────────────────────
    //
    // `demoManifest` answers "is there a demo project to open?" and
    // `deployedManifest` answers "has THIS DEPLOY ROOT published a project of
    // its own?". They used to be one variable because they used to be one file.
    //
    // Keeping them apart is the whole Phase-2 correctness argument: after the
    // demo moved into `demo-realvirtual/`, the demo probe is true on virtually
    // every channel (the folder ships everywhere), so had the three consumers
    // below kept reading it, the F9 guard would fire always, the root fallback
    // would pair a customer manifest with demo-folder URLs, and the boot
    // diagnosis would never report a rootless deploy again.
    const rootBackend = opts.rootBackend ?? this.getRootBackend(opts.bundled);
    let demoManifest: RvProject | null = null;
    try {
      demoManifest = await bundled.readManifest();
    } catch (e) {
      console.warn('[project] The demo project could not be read from the deploy:', e);
    }
    let deployedManifest: RvProject | null = null;
    try {
      deployedManifest = await rootBackend.readManifest();
    } catch (e) {
      console.warn('[project] The deploy root could not be read for a project manifest:', e);
    }
    const hasDeployedManifest = rootBackend.hasDeployedManifest();

    // Explicit URLs wait for the existing CONNECT folder source if no served project matches.
    // Session restore stays deferred; the client and handles stay on demand (tier-boundary 7).
    if (!backend && projectLink) {
      ({ backend, project, dir } = await projectLink.resolveRemainingProjectLink(opts.projectId!, folderId,
        this._restoreFailure?.reason === 'permission', this._writerHost(), rootBackend, deployedManifest, onLinkManifest));
      this._restoreFailure = null;
    }

    if (!backend && !opts.noResume) {
      // ── The linked-demo-folder collision guard (plan-726 F9) ──────────
      //
      // `_resolveLinkedDemoProject()` looks for a LINKED project carrying the
      // demo id, and that collision is not exotic: `demo-realvirtual` is the
      // folder name this repository uses for the demo project under
      // `WebViewer-Private~/projects/`. A developer who links that checkout
      // gets a WRITABLE FolderBackend for `prj_sample` — which silently
      // defeats the read-only contract the demo is supposed to have (F9), and
      // does it with whatever half-finished manifest happens to sit in that
      // folder.
      //
      // The guard is narrow on purpose: it only fires when the deploy itself
      // publishes a `project.json`. In that case the deploy has SAID what the
      // demo is, and a same-named local folder cannot outrank it. Without a
      // root manifest nothing has said anything, and the pre-726 behaviour —
      // the linked folder wins, so DemoRealvirtual is editable in a checkout —
      // is preserved exactly.
      if (hasDeployedManifest) {
        const collides = await this._linkedDemoFolderExists();
        if (collides) {
          console.warn(
            '[project] A linked project folder for "'
            + `${DEMO_PROJECT_FOLDER}" was found, but this deploy publishes its own `
            + 'project.json — opening the read-only deployed demo project instead.',
          );
        }
      } else {
        const demo = await this._resolveLinkedDemoProject();
        if (demo) {
          backend = demo.backend;
          project = demo.project;
          dir = demo.dir;
        }
      }
    }

    // A deploy that publishes its own `project.json` keeps winning over the
    // implicit workspace below (plan-716 §2.2). Hoisted above the new branch
    // rather than folded into it: a delivered Bunny/CONNECT build IS a project,
    // named by whoever published it, and answering that visitor with an empty
    // local "My Workspace" would hide the very thing they opened. Behaviour for
    // such a root is unchanged — it resolved to `bundled` before too, just from
    // the fallback below. `readManifest()` is memoised, so asking here costs the
    // one fetch the fallback would have made anyway.
    // ── The eager scn_→document migration, unhooked from one branch (F14) ──
    //
    // It used to live INSIDE the "My Workspace" branch below, which was
    // correct only as long as that branch was the boot default. A deploy that
    // publishes its own `project.json` — which, since plan-726, is every
    // public demo and every dev checkout — resolves at the branch below this
    // one and never reaches the workspace branch at all. The migration would
    // then be skipped on EVERY boot, permanently, and not only in
    // `e2e/scene-link-migration.spec.ts`: any developer profile still holding
    // `scn_…` catalogue rows would simply stop seeing those scenes.
    //
    // So it runs here, before the resolution continues, independent of which
    // branch wins. It costs a profile with nothing to convert two `getItem`s
    // (its own early-out), it opens and closes its OWN backend instance for
    // the workspace project, and it therefore keeps this function's promise
    // that the backend it HANDS BACK was never activated.
    // plan-2852 P1b A: the migration writes, so a manifest that already asks for session-only (an explicit
    // project, or the deploy's own) skips it — foreign legacy rows stay exactly where they are.
    const sessionOnlyBoot = manifestAsksSessionOnly(project)
      || (!project && ((hasDeployedManifest && manifestAsksSessionOnly(deployedManifest))
        || (!(deployedManifest && hasDeployedManifest) && bundled.hasDeployedManifest() && manifestAsksSessionOnly(demoManifest))));
    if (opts.workspaceDefault !== false && opts.migrateScenes !== false && !sessionOnlyBoot) {
      await this._migrateWorkspaceScenes();
    }

    if (!backend) {
      if (deployedManifest && hasDeployedManifest) {
        // BOTH halves from the ROOT source — the pairing is the point (plan-737
        // §2.4 consumer 2). Handing the demo backend a root manifest would
        // resolve a customer's documents against `demo-realvirtual/` URLs and
        // 404 every one of them, while looking entirely healthy from here.
        backend = rootBackend;
        project = deployedManifest;
      } else if (demoManifest && bundled.hasDeployedManifest()) {
        // The hosted demo: no manifest at the deploy root, a whole demo project
        // in the folder beside it. Before plan-737 this case WAS the branch
        // above, because the demo manifest sat at the root; the demo has to
        // keep booting, so it becomes its own, explicitly named branch instead
        // of an accident of where a file happened to live.
        //
        // Ordered after the root, deliberately: a customer deploy carries both,
        // and there the customer's own project is the answer — their demo stays
        // reachable as the second project in the list, never as the thing that
        // opens instead of their machine.
        backend = bundled;
        project = demoManifest;
      }
    }

    // "My Workspace" — the writable home every document has (plan-716 F2/§2.2).
    //
    // Before the bundled fallback and after every explicit project, so the
    // read-only demo stops being the answer to "no folder project" and becomes
    // what it is: a source, opened on purpose (`?scene=builtin:`, `openBuiltin`,
    // the demo entry in the dashboard — all unchanged).
    //
    // The fixed id is the entire duplicate guard (Risiko 7): opening is the only
    // operation, and it always addresses the same project. Nothing is written
    // here — the manifest row is a marker written later from `_adoptProject()`,
    // because this function's contract is that it opens the backend read-only.
    //
    // ── Phase 2 (§2.3) DOCKED HERE ─────────────────────────────────────────
    // The eager scene→document migration runs AWAITED at this point, inside
    // this branch and before the resolve returns: `main.ts` already awaits
    // `resolveActiveProject()`, which puts the migration structurally before
    // `initSceneStore()` and before the `?scene=` routing that needs the alias
    // map. Do not move it into `hydrateProjectScenes()` — that runs after both.
    //
    // The migration WRITES, and this function promises it does not
    // (boot-order.test.ts: `resolved.backend.isActive === false`). Both stay
    // true because the migration opens and activates its OWN backend instance
    // for the workspace project and deactivates it again — `BrowserBackend`
    // keys every byte off the project id, so a second instance addresses
    // exactly the same storage while the instance handed back from here is
    // never touched. The manifest is read AFTER the migration, so the returned
    // project already lists the converted documents.
    if (!backend && opts.workspaceDefault !== false) {
      try {
        const workspace = openWorkspaceDefaultBackend();
        // The migration itself moved ABOVE this branch (plan-726 F14) — it has
        // to run whichever branch wins. The ordering guarantee it needed is
        // unchanged: it is still awaited inside `resolveActiveProject()`, i.e.
        // structurally before `initSceneStore()` and before the `?scene=`
        // routing that needs the alias map.
        const manifest = await workspace.readManifest();
        if (manifest) {
          backend = workspace;
          project = manifest;
        }
      } catch (e) {
        // Storage disabled (private mode, a hostile embedder) — the bundled
        // fallback below is still a valid answer, and boot must not die here.
        console.warn('[project] My Workspace unavailable, falling back:', e);
      }
    }

    if (!backend) {
      backend = bundled;
      project = deployedManifest;
    }

    // plan-2852 P1b A (D29): decided here, before the boot's first restore or draft decision (no write has run yet
    // for this project; `_adoptProject` repeats it for projects opened later).
    setManifestSessionOnly(project);
    this._resolved = project ? { backend, project } : null;
    this._pendingDir = dir;

    // Every document the manifest declares (plan-777 F4) — "what can be
    // opened". The `models`/`scenes` views this used to return were a place
    // filter and a re-typing of this same list, and nothing read either.
    return {
      project,
      backend,
      documents: documentsOf(project),
      kind: backend.kind,
    };
  }

  /**
   * A NON-demo member of the bundled registry with its manifest, or null
   * (plan-2331 B3/B11). Waits for the registry's one load. `byName` also
   * accepts the project's code (`?project=sample-cell`); a restore target is matched
   * by id only. The demo is answered by the callers' own branches, never here.
   */
  private async _resolveRegistryMember(
    value: string,
    { byName }: { byName: boolean },
  ): Promise<{ backend: BundledBackend; project: RvProject } | null> {
    try {
      const registry = this.getBundledRegistry();
      await registry.ready;
      const entry = byName ? registry.resolveName(value) : registry.get(value);
      if (!entry || entry.isDemo) return null;
      const project = await entry.backend.readManifest();
      return project ? { backend: entry.backend, project } : null;
    } catch (e) {
      console.warn('[project] The bundled project registry could not be read:', e);
      return null;
    }
  }

  /**
   * Run the eager scene→document migration, reporting progress on the existing
   * info overlay (plan-716 §2.3, Risiko 10).
   *
   * Lazily imported so a boot that resolves a folder project never pulls the
   * migration — or the overlay — into its critical path. Never throws: the
   * migration already swallows its own failures, and this wrapper adds the
   * overlay's teardown to the same guarantee.
   */
  private async _migrateWorkspaceScenes(): Promise<void> {
    // Same __RV_EMBED__ gate as _switchNarrator: no React/@mui edge into the
    // embed build. The migration itself runs unchanged; only its progress
    // overlay is absent there.
    const [{ runWorkspaceScenesMigration }, overlay] = await Promise.all([
      import('./rv-workspace-migration'),
      __RV_EMBED__ ? Promise.resolve(null) : import('../hmi/info-overlay-store'),
    ]);
    // The overlay is driven by `onProgress`, which fires only when there is a
    // row to convert. A profile with no catalogue — every boot after the first
    // — therefore shows nothing at all, rather than flashing a box for the two
    // `getItem`s the migration costs it.
    let shown = false;
    try {
      const result = await runWorkspaceScenesMigration({
        onProgress: (done, total) => {
          shown = true;
          overlay?.showInfoOverlay(`Converting ${done} of ${total}…`);
        },
      });
      if (result.skipped.some(s => s.reason === 'alias-failed' || s.reason === 'write-failed')) {
        console.warn('[project] some scenes could not be converted:', result.skipped);
      }
    } finally {
      if (shown) overlay?.hideInfoOverlay();
    }
  }

  /**
   * The demo project's own folder on disk, if the user linked it (plan-726 F9,
   * rehomed by plan-743).
   *
   * Since the workspace root is gone, "the demo folder on disk" means exactly
   * one thing: a project LINKED under the demo id, whose handle lives at
   * `projectfolder:<DEMO_PROJECT_ID>`. A demo folder the user never linked is
   * not known to this build at all, and the bundled demo wins — which is the
   * documented consequence of dropping the workspace, not a regression of the
   * guard.
   *
   * Never prompts: `prompt: false`, so a lapsed grant is a plain `null` and
   * falls through to the bundled fallback rather than raising a dialog during
   * boot.
   */
  /**
   * Is the demo project linked as a folder on disk? (plan-726 F9)
   *
   * Read-only reconnaissance for the collision guard: it answers the question
   * WITHOUT constructing a writable `FolderBackend`, which is the whole point —
   * the guard exists so that folder never becomes the active backend when the
   * deploy publishes its own manifest.
   */
  private async _linkedDemoFolderExists(): Promise<boolean> {
    try {
      return (await getFolderHandle(projectHandleKey(DEMO_PROJECT_ID), { prompt: false })) !== null;
    } catch {
      return false;
    }
  }

  private async _resolveLinkedDemoProject(): Promise<
    { backend: FolderBackend; project: RvProject; dir: FileSystemDirectoryHandle } | null
  > {
    try {
      const dir = await getFolderHandle(projectHandleKey(DEMO_PROJECT_ID), { prompt: false });
      if (!dir || !await probeResumeManifest(dir)) return null;
      const backend = new FolderBackend(dir, {
        writable: true,
        id: `folder:${DEMO_PROJECT_ID}`,
        writerHost: this._writerHost(dir),
      });
      const project = await backend.readManifest();
      return project ? { backend, project, dir } : null;
    } catch {
      // No workspace, no such folder, or a refused grant — all of them mean
      // "use the fallback", none of them is worth failing boot over.
      return null;
    }
  }

  /**
   * Half two: everything that needs the `SceneStore`.
   *
   * Reconciliation, the conflict prompt, the dirty guard, lazy hydration —
   * and `activate()`, which is the first moment in the whole boot at which
   * anything may be written to disk. Call it after
   * {@link attachToSceneStore}; without a resolve first it is a no-op.
   */
  async hydrateProjectScenes(inherited?: DocumentOpenContext): Promise<boolean> {
    const resolved = this._resolved;
    if (!resolved) return false;
    const openContext = projectOpenContext(resolved.project.name, inherited);
    return this._openOwner.run(openContext, async begun => {
      const narrate = await this._openOwner.narrator(openContext);
      begun();
      this._warnings = [];
      this._lastConflicts = [];
      this._dir = this._pendingDir;
      this._pendingDir = null;

      // Publish whatever was adopted even when a later step throws. Before this
      // guard, a throw out of `_adoptProject` left `_backend`/`_project` set but
      // NEVER published — the dashboard then rendered "no project" while
      // `openDemoProject()`'s identity shortcut kept answering "already open",
      // a permanently wedged first screen with no visible error.
      try {
        if (!await this._adoptProject(resolved.backend, resolved.project, openContext)) return false;
      } finally {
        if (owns(openContext)) this._publish(openContext);
        narrate.done();
      }
      assertOwns(openContext);
      if (this._pendingConnectRestore) this._connectFallbackProjectId = resolved.project.id;

      // While a CONNECT link waits for its after-boot restore, the fallback is not what the user
      // chose: it is not recorded as the last project (plan-2394 rework 2), so the next boot still
      // aims at the link even when this restore is abandoned.
      if (resolved.backend.kind === 'folder' && this._dir && !this._pendingConnectRestore) {
        await recordOpenedFolderProject(this._dir, resolved.project, false, openContext);
      }

      assertOwns(openContext);
      this._publish(openContext);
      return true;
    }, () => this._failProjectOpen(openContext), resolved.project.name);
  }

  // ─── Conflict reconciliation (§4c) ────────────────────────────────────

  /**
   * Decide, per scene, whether the folder or the cache wins — and apply it.
   *
   * Only scenes that are actually cached can conflict, so an unhydrated
   * project (the normal case) costs nothing here. For a cached scene the
   * manifest's `modifiedAt` is compared first; the body is read only when
   * that answer is not "equal", because from that point the body is needed
   * anyway — either to confirm a real divergence or to apply the folder
   * version.
   */
  /**
   * `readScene`, but a cached record this build can no longer parse reads as
   * ABSENT instead of throwing.
   *
   * One legacy record used to abort the whole adoption: `readScene` throws
   * `LegacyFormatError`, `_reconcileScenes` let it out, and `main.ts` answered
   * with "Project restore skipped" — the user's project did not open because
   * of one stale CACHE row, with an error telling them to install the previous
   * release. The cache is never authoritative (the project file is), so the
   * only honest reading of an unreadable cache row is "nothing cached": the
   * reconcile skips it, and a hydrate falls through to the folder read, which
   * overwrites the row in the current format — the cache heals itself.
   */
  private _readCachedScene(id: string, label?: string): RvScene | null {
    try {
      return readScene(id);
    } catch (e) {
      this._warnings.push(
        `The cached copy of "${label ?? id}" is in an old format and was ignored — the project file stays authoritative.`,
      );
      console.warn('[project] legacy cached scene ignored:', id, e);
      return null;
    }
  }

  private async _reconcileScenes(project: RvProject, openContext?: DocumentOpenContext): Promise<void> {
    // Every document, not a scene-shaped subset (plan-744 F3). What this loop
    // actually reconciles is "the manifest row against a body in the browser
    // cache", and since plan-716 ANY document can have one — while the scene
    // projection it used to ask answered nothing at all for a browser project,
    // whose paths are bare ids. A document with no cached body falls out one
    // line down, so widening the input costs a map lookup per row.
    checkProjectOpen(openContext);
    const entries = documentsOf(project);
    if (entries.length === 0) return;

    const conflicts: Array<{
      item: SceneConflictPromptItem;
      entry: RvDocumentEntry;
      body: { scene: RvScene; revision: string } | null;
    }> = [];

    for (const entry of entries) {
      checkProjectOpen(openContext);
      if (!entry?.id) continue;
      // The manifest proves membership — 1:n and independent of whose body is
      // cached. Cheap: the marker only writes when something actually changes.
      noteSceneMembership(entry.id, this._cacheOwnerId(project.id));

      const saved = this._readCachedScene(
        entry.id,
        typeof entry.name === 'string' ? entry.name : undefined,
      );
      if (!saved) continue;   // nothing cached (or nothing readable) — nothing to reconcile

      const folderModifiedAt = typeof entry.modifiedAt === 'string' ? entry.modifiedAt : null;
      const folderRevision = typeof entry.revision === 'string' ? entry.revision : null;
      // `draft: null` throughout: the op-log draft slot is gone (plan-413
      // phase 6), an autosave has been a GLB body since plan-397, and the
      // conflict question is now about the saved catalogue row alone.
      const byMeta = resolveSceneConflict({
        saved,
        draft: null,
        folder: { modifiedAt: folderModifiedAt, revision: folderRevision },
      });
      if (byMeta === 'equal' || byMeta === 'cache-wins') continue;

      const foreignFrom = isCacheFromOtherProject(entry.id, this._cacheOwnerId(project.id))
        ? cachedFromProject(entry.id)
        : null;

      const item: SceneConflictPromptItem = {
        id: entry.id,
        name: saved.name || entry.name || entry.id,
        folderName: typeof entry.name === 'string' ? entry.name : undefined,
        cacheModifiedAt: cacheModifiedAt(saved, null),
        folderModifiedAt,
        hasUnsavedDraft: hasUnsavedDraft(saved, null),
        ...(foreignFrom
          ? {
              cachedFromProjectId: foreignFrom,
              ...(projectNameOf(foreignFrom.split('@')[0]!) ? { cachedFromProjectName: projectNameOf(foreignFrom.split('@')[0]!)! } : {}),
            }
          : {}),
      };

      // Unsaved work always prompts (B3); the body is only fetched if the
      // user actually chooses the folder version.
      if (item.hasUnsavedDraft) {
        conflicts.push({ item, entry, body: null });
        continue;
      }

      const body = await this._readSceneBody(entry, openContext);
      checkProjectOpen(openContext);
      if (!body) continue;   // unreadable on disk → keep the cache, warned already

      const decided: SceneConflictResolution = resolveSceneConflict({
        saved,
        draft: null,
        folder: { modifiedAt: folderModifiedAt, revision: folderRevision ?? body.revision, scene: body.scene },
      });
      if (decided === 'folder-wins') this._applyFolderScene(entry.id, body, this._cacheOwnerId(project.id));
      else if (decided === 'prompt') conflicts.push({ item, entry, body });
    }

    if (conflicts.length === 0) return;
    checkProjectOpen(openContext);
    this._lastConflicts = conflicts.map(c => c.item);

    // Per-row default before anyone is asked (plan-373 §4):
    //  - unknown or same origin → keep the cache; silently taking the folder
    //    there is exactly the data loss §4c exists to prevent;
    //  - **demonstrably another project's body** → the folder wins. Adopting
    //    it would write that other project's content into this project's
    //    files, which is the data loss this plan exists to prevent. It
    //    outranks the B3 draft rule for foreign rows only: a draft sitting on
    //    a foreign cache is not this project's unsaved work either.
    const defaults: Record<string, SceneConflictChoice> = {};
    for (const { item } of conflicts) {
      if (item.cachedFromProjectId) defaults[item.id] = 'use-folder';
    }

    const answered = this._conflictPrompt
      ? await this._askConflictPrompt(conflicts.map(c => c.item), project)
      : {};
    checkProjectOpen(openContext);
    const choices: Record<string, SceneConflictChoice> = { ...defaults, ...answered };

    for (const { item, entry, body } of conflicts) {
      if (choices[item.id] !== 'use-folder') {
        // Keeping the cache is a decision about *this* project: from here the
        // cached body is this project's, otherwise the hydration guard would
        // immediately undo the very choice that was just made.
        // The source-qualified owner (plan-2394 R2-5, B3): the same helper hydration compares with.
        setCachedFrom(item.id, this._cacheOwnerId(project.id));
        continue;
      }
      const chosen = body ?? await this._readSceneBody(entry, openContext);
      checkProjectOpen(openContext);
      if (!chosen) continue;
      this._applyFolderScene(item.id, chosen, this._cacheOwnerId(project.id));
    }
  }

  private async _askConflictPrompt(
    items: SceneConflictPromptItem[],
    project: RvProject,
  ): Promise<Record<string, SceneConflictChoice>> {
    try {
      return (await this._conflictPrompt?.(items, project)) ?? {};
    } catch {
      // A broken dialog must not decide against the user's work.
      return {};
    }
  }

  /**
   * Read one scene body as an `RvScene`.
   *
   * ## Why a GLB body can be an `RvScene` after all
   *
   * Phase 5 left this branch as a deliberate dead end, because everything
   * downstream (hydration into `rv-scenes/<id>`, the draft machinery,
   * conflict resolution via `scenesEqual`/`modifiedAt`) is written against
   * `RvScene` and cannot be handed bytes — and half-converting that chain
   * would have lost the six categories the op log never carried.
   *
   * Phase 6 resolves it without converting the chain at all. A baked scene
   * **is** a base plus an empty op log, which is an `RvScene` in good
   * standing — its base simply names the scene id rather than a URL
   * ({@link glbSceneShell}). Every consumer below keeps working unchanged;
   * only `SceneStore` has to know that such a base needs resolving to bytes
   * before it can be loaded, and it is the one component that already talks
   * to the storage layer.
   *
   * There is no second branch any more: a record is bytes (plan-413 phase 6),
   * and a stored JSON body is refused by the backend with the F10 error rather
   * than handed back here as something to convert.
   */
  private async _readSceneBody(
    entry: RvDocumentEntry,
    openContext?: DocumentOpenContext,
  ): Promise<{ scene: RvScene; revision: string } | null> {
    checkProjectOpen(openContext);
    if (!this._provider || typeof entry.path !== 'string') return null;
    let record: DocumentRecord | null;
    try {
      record = await this._provider.readDocument({ path: entry.path, id: entry.id });
    } catch {
      checkProjectOpen(openContext);
      this._warnings.push(`Could not read "${entry.path}".`);
      return null;
    }
    checkProjectOpen(openContext);
    if (!record) {
      this._warnings.push(`"${entry.path}" is missing or not a valid scene.`);
      return null;
    }
    // The body itself is not cached here — only the shell that points at it.
    // Putting megabytes of GLB into localStorage is what plan-397 phase 6 exists
    // to stop; the bytes stay in the project folder / OPFS and are fetched at
    // load time through `rv-scene-glb-io`. The revision travels with the shell so
    // the caller can record what the cache was filled from — without it, every
    // later write would have to be unconditional and §2.8's compare-and-swap
    // would never have a baseline.
    return {
      scene: glbSceneShell({
        id: entry.id,
        name: entry.name || entry.id,
        revision: record.revision,
        createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : undefined,
        modifiedAt: typeof entry.modifiedAt === 'string' ? entry.modifiedAt : undefined,
      }),
      revision: record.revision,
    };
  }

  /**
   * Let the folder version win for one scene.
   *
   * The `clearSceneDraft` is belt and braces since the draft reader went: it
   * removes a slot nothing consults any more, so a later build cannot resurrect
   * the losing version out of it.
   */
  private _applyFolderScene(
    id: string,
    body: { scene: RvScene; revision: string },
    projectId: string,
  ): void {
    writeScene({ ...body.scene, id });
    clearSceneDraft(id);
    // The cache now demonstrably holds this project's body — recording it is
    // what lets a later open of the *other* owner detect the divergence. The
    // revision goes with it: it is what the next write compares against.
    setCachedFrom(id, projectId, body.revision);
  }

  // ─── Hydration (lazy, §4b) ────────────────────────────────────────────

  /**
   * Mirror only the metadata plus the active scene into the cache.
   *
   * Quota failures are collected and surfaced, never swallowed — the
   * underlying `writeScene()` returns the object it failed to store, so the
   * only way to notice is to read it back.
   */
  private async _seedSceneMetas(project: RvProject, openContext?: DocumentOpenContext): Promise<void> {
    // The one list (plan-744 F3) — this only ever looks up ONE id in it, the
    // project's `activeSceneId`, and that id can name any document.
    const entries = documentsOf(project);
    if (entries.length === 0) return;

    const activeId = typeof project.activeSceneId === 'string' ? project.activeSceneId : null;
    const target = activeId && entries.some(e => e.id === activeId) ? activeId : null;
    if (target) {
      const ok = await this.hydrateScene(target, openContext);
      checkProjectOpen(openContext);
      if (ok) setActiveSceneId(target);
      else this._warnings.push(`Active scene ${target} could not be loaded from the folder.`);
    }
  }

  /**
   * Load one scene body from the folder into the cache. Returns true when
   * the body is available afterwards (already cached counts as success).
   *
   * The "already cached" shortcut is only valid for a body that belongs to
   * the **open** project (plan-373). One scene id legitimately lives in
   * several projects while the cache holds exactly one body, so returning
   * whatever happens to be cached served project A's scene to project B —
   * and the next save wrote it onto B's own file. A body of known foreign
   * origin therefore falls through to a real read of this project's file,
   * and a body of *unknown* origin keeps the historic shortcut.
   */
  async hydrateScene(id: string, openContext?: DocumentOpenContext): Promise<boolean> {
    checkProjectOpen(openContext);
    const activeProjectId = this._project ? this._cacheOwnerId(this._project.id) : null;
    const foreign = isCacheFromOtherProject(id, activeProjectId);
    // Tolerant read: a legacy-format cache row counts as "not cached", so the
    // hydrate falls through to the folder read below and `writeScene`
    // replaces the row in the current format.
    if (this._readCachedScene(id) && !foreign) {
      // Claim an unknown-origin cache for the open project: from here on the
      // question "whose body is this?" has an answer, so the *other* owner
      // will see the divergence instead of silently inheriting it.
      if (activeProjectId) setCachedFrom(id, activeProjectId);
      return true;
    }
    const entry = this._sceneEntry(id);
    // A foreign body with no readable entry is a dead end on purpose: serving
    // it would put another project's scene back in front of the user, and the
    // save path would then write it into this project's folder.
    if (!entry || !this._provider) return false;

    // One reader, one set of warnings — see `_readSceneBody` for why a GLB
    // body stops here instead of being half-converted into an op-log record.
    const body = await this._readSceneBody(entry, openContext);
    checkProjectOpen(openContext);
    if (!body) {
      this._publish();
      return false;
    }
    const scene = body.scene;

    // Keep the folder's id — a folder scene is the same scene, not a copy.
    // (Only a zip import mints a fresh id.)
    writeScene({ ...scene, id: entry.id });
    if (activeProjectId) setCachedFrom(entry.id, activeProjectId, body.revision);
    if (!readScene(entry.id)) {
      this._warnings.push(
        `Browser storage is full — "${scene.name}" could not be cached. Free space and retry.`,
      );
      this._publish();
      return false;
    }
    return true;
  }

  private _sceneEntry(id: string): RvDocumentEntry | undefined {
    // By ID over the one list (plan-744 F3). An id is unique across the
    // manifest, so filtering to a section first could only ever LOSE the row —
    // which is what happened to every browser document, whose bare-id path the
    // section heuristic reads as `library`.
    return documentsOf(this._project).find(e => e.id === id);
  }

  // ─── Settings ─────────────────────────────────────────────────────────

  private async _applySettings(project: RvProject, openContext?: DocumentOpenContext): Promise<void> {
    checkProjectOpen(openContext);
    const ref = project.settingsRef?.ref;
    if (!ref) return;
    let bundle: unknown;
    try {
      bundle = await this._provider?.readSettings(ref);
    } catch {
      checkProjectOpen(openContext);
      return;
    }
    checkProjectOpen(openContext);
    if (!bundle || typeof bundle !== 'object') return;
    const candidate = bundle as { $schema?: unknown };
    if (candidate.$schema !== 'rv-settings-bundle/1.0') return;
    try {
      checkProjectOpen(openContext);
      applySettingsBundle(bundle as RVSettingsBundle);
    } catch (e) {
      checkProjectOpen(openContext);
      this._warnings.push(`Project settings could not be applied: ${String(e)}`);
    }
  }

  // ─── Knowledge ────────────────────────────────────────────────────────

  /**
   * The knowledge file bound to a document through `knowledgeRef`, or null
   * (plan-718 stage 3.1).
   *
   * Deliberately a pull, not an `_applyKnowledge` that runs on open: knowledge
   * is per DOCUMENT and only matters once one is shown, while settings are
   * project-wide and have to be in place before anything renders. Reading every
   * document's file on open would be work for documents nobody opens.
   *
   * Warnings land in the store's own list, so a dead reference surfaces where
   * every other project complaint already does.
   */
  async readKnowledge(documentId: string): Promise<RvKnowledge | null> {
    const knowledge = await knowledgeForDocument(
      this._project, documentId, this._provider, message => this._warnings.push(message),
    );
    this._publish();
    return knowledge;
  }

  // ─── Writer ───────────────────────────────────────────────────────────

  /** Flush any queued folder write and wait for it. */
  async flush(): Promise<void> {
    await this._backend?.flush();
  }

  /**
   * A `setTimeout` debounce does not survive a tab close, so fire the write
   * on `pagehide` and on the hidden transition of `visibilitychange`.
   */
  private _installUnloadFlush(): void {
    if (typeof window === 'undefined' || this._unloadHandler) return;
    const handler = () => { void this._backend?.flush(); };
    const visibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') handler();
    };
    window.addEventListener('pagehide', handler);
    document?.addEventListener?.('visibilitychange', visibility);
    this._unloadHandler = () => {
      window.removeEventListener('pagehide', handler);
      document?.removeEventListener?.('visibilitychange', visibility);
    };
  }

  // ─── Dirty guard (§4e) ────────────────────────────────────────────────

  /**
   * True when unsaved scene edits, an unwritten folder change, or an unsaved
   * OPEN DOCUMENT exist.
   *
   * The third term is plan-703 §2.7.3, and it closes a hole that predates the
   * stack: `main.ts`'s own `hasUnsavedWork()` has always counted the open asset
   * document, but the project switch never did — so switching projects with a
   * dirty editor open asked nothing and discarded it. The probe reports every
   * frame, so the same call answers correctly once a stack of N is open.
   */
  hasUnsavedWork(): boolean {
    const snap = this._sceneStore?.getSnapshot?.();
    const sceneDirty = snap?.dirty === true;
    const status = this._writerStatus();
    return sceneDirty
      || status?.pending === true
      || status?.error != null
      || this._readDirtyDocuments().length > 0;
  }

  /**
   * True when leaving the PAGE would destroy work — the unload guard's question,
   * and deliberately not the same one as {@link hasUnsavedWork}.
   *
   * The two differ because a save is not the only thing that keeps work alive.
   * A normal workspace is `dirty` for most of its life and loses nothing to an
   * F5, because the body autosave already wrote it; warning there would be the
   * dialog everyone learns to dismiss. What survives nothing is a transient
   * workspace (a shared link, an Example — never autosaved by design) and a
   * write still sitting on the debounce timer. Open documents count too: the
   * editor's own `beforeunload` used to ask this for itself, in editor mode
   * only, which left every other mode unguarded.
   *
   * The last term is plan-710 F7 and closes the same asymmetry one level down:
   * an open document's DRAFT TIMER is unpersisted work by exactly the argument
   * that made the scene's timer count, and until now only the scene's did. It
   * is asked in every mode, so an editor's document left mid-write behind the
   * planner or the HMI is covered too.
   */
  hasUnpersistedWork(): boolean {
    // plan-2852 P1b A: a session-only page persists nothing, so the question is "does the state differ from the
    // last loaded or downloaded one?" - never a pending write, which cannot exist.
    if (isSessionOnly()) {
      return sessionHasUnsavedWork() || this._readDirtyDocuments().length > 0 || this._sceneStore?.hasUnpersistedWork?.() === true;
    }
    const status = this._writerStatus();
    return this._sceneStore?.hasUnpersistedWork?.() === true
      || status?.pending === true
      || status?.error != null
      || this._readDirtyDocuments().length > 0
      || this._readUnpersistedDocuments();
  }

  /** Only the editor projection of the scene named by a document switch. */
  boundSceneDrafts(): readonly ProjectDirtyDocument[] {
    return this._readDirtyDocuments().filter(row => row.draft?.bound);
  }

  /** The probe's answer, never throwing — a broken probe must not block a switch. */
  private _readDirtyDocuments(): readonly ProjectDirtyDocument[] {
    try {
      return this._dirtyDocuments?.() ?? [];
    } catch (e) {
      console.warn('[project-store] dirty-documents probe failed:', e);
      return [];
    }
  }

  /**
   * Same contract as {@link _readDirtyDocuments}, opposite default: a probe that
   * throws answers "nothing outstanding" rather than blocking the page, because
   * a beforeunload dialog nobody can explain is worse than the missed warning.
   */
  private _readUnpersistedDocuments(): boolean {
    try {
      return this._unpersistedDocuments?.() === true;
    } catch (e) {
      console.warn('[project-store] unpersisted-work probe failed:', e);
      return false;
    }
  }

  /**
   * Close the project through the unsaved-changes guard.
   *
   * `closeProject()` itself stays unguarded — it is also the internal teardown
   * step of an open, where the guard has already run.
   */
  async requestCloseProject(inherited?: DocumentOpenContext): Promise<boolean> {
    if (!this._project) return true;
    const request = prepareOpen('project-switch', 'close project', inherited);
    request.check();
    if (await this._runDirtyGuard('close') === 'cancel') return false;
    const openContext = request.commit();
    await this.closeProject(openContext);
    assertOwns(openContext);
    return true;
  }

  async guardPlannerArrival(): Promise<boolean> {
    return await this._runDirtyGuard('switch') !== 'cancel';
  }

  private async _runDirtyGuard(reason: 'switch' | 'close'): Promise<'proceed' | 'cancel'> {
    if (!this._dirtyGuard) return 'proceed';
    if (!this.hasUnsavedWork()) return 'proceed';
    const snap = this._sceneStore?.getSnapshot?.();
    const status = this._writerStatus();
    // Named, because this step waits on the USER: shown in the dashboard's
    // operation dialog, it is what tells "slow" apart from "a question is open".
    beginProjectOpStep('Waiting for your answer — unsaved changes', { waitingForUser: true });
    try {
      return await this._dirtyGuard({
        reason,
        projectName: this._project?.name ?? '',
        sceneName: snap?.draft?.name ?? null,
        sceneDirty: snap?.dirty === true,
        diskPending: status?.pending === true || status?.error != null,
        dirtyDocuments: this._readDirtyDocuments(),
      });
    } catch {
      // A guard that blows up must not silently discard the user's work.
      return 'cancel';
    }
  }

  // ─── Close ────────────────────────────────────────────────────────────

  /**
   * Close the project: flush pending disk writes **first**, then drop the
   * handle and the draft scope. The cache is left intact — nothing this
   * store does destroys user data (§1.1 R2 in spirit).
   */
  async closeProject(openContext?: DocumentOpenContext, afterFailure = false): Promise<void> {
    checkProjectOpen(openContext);
    clearProblemsOfCode('document-description-kept');
    this._keptDocumentInfoProblems.clear();
    clearProblemsOfCode('document-summary-too-long');
    this._summaryLengthProblems.clear();
    this._persistedDocumentInfoProject = null;
    this._folderIndexRun?.abort();
    this._folderIndexRun = null;
    if (!this._project && !this._backend) {
      this._dir = null;
      setManifestSessionOnly(null); // a project that was only resolved never adopted: its policy ends too
      return;
    }
    const backend = this._backend;
    if (!afterFailure) await this._beforeConnectDocumentClose?.();
    checkProjectOpen(openContext);
    if (this._backend !== backend) return;
    const kind = this._backend?.kind ?? null;
    // A non-demo bundled project recorded itself as the restore target (B11);
    // leaving it on purpose forgets that, like leaving a folder project does.
    const leavingBundledMember = this._registry?.isMemberBackend(this._provider) === true;
    const leavingId = this._project?.id ?? null;
    // §2.2.1b — deactivation flushes and unsubscribes. It is the only way the
    // writer is torn down, so no path can leave a bus listener behind that
    // would write the next project's saves into this project's folder.
    beginProjectOpStep(`Closing ${this._project?.name ?? 'project'} — writing pending changes`);
    try {
      await backend?.deactivate();
    } catch { /* status already carries the failure */ }
    checkProjectOpen(openContext);
    if (this._backend !== backend) return;
    this._backend = null;
    this._adoptRun = null;
    this._resolved = null;
    this._bundledDocuments = [];
    this._userDocuments = [];

    // RR4 — an unsaved per-base draft made inside this project must not
    // resurrect in the next one. Scope goes first so the clears below hit
    // the leaving project's keys, not the global ones.
    this._clearScopedDrafts();
    setDraftScope(null);
    this._sourceKey = null;
    this._documentInfoSourceKey = '';

    this._unloadHandler?.();
    this._unloadHandler = null;
    const wasFolder = kind === 'folder';
    this._project = null;
    this._dir = null;
    this._persistedDocumentInfoProject = null;
    this._pendingDir = null;
    this._provider = null;
    this._writable = false;
    this._warnings = [];
    // Only a folder project has a pointer worth forgetting. Clearing it after
    // closing the always-present bundled project would erase the user's
    // last-opened folder — which is not open only because its grant lapsed.
    if (wasFolder) {
      removeLocalStorage(LS_KEY_LAST_PROJECT);
    } else if (leavingBundledMember && leavingId) {
      const target = readLastProjectTarget();
      if (target?.backend === 'bundled' && target.projectId === leavingId) removeLocalStorage(LS_KEY_LAST_PROJECT);
    }
    setManifestSessionOnly(null); // the policy ends with the project, after its last (refused) cleanup
    this._publish(openContext);
  }

  /**
   * Drop the per-base drafts belonging to the project being left.
   *
   * Scoping the key already prevents project A's draft from *appearing* in
   * project B. Clearing on close additionally stops them accumulating, and
   * it is what makes the isolation observable rather than merely structural.
   */
  private _clearScopedDrafts(): void {
    // Only ever clears *scoped* keys. The bundled project has no scope (see
    // `_adoptProject`), and clearing by its id must never be allowed to reach
    // the unscoped keyspace where every pre-existing draft lives.
    const scope = getDraftScope();
    if (scope === null || !this._project?.id) return;
    // The scope itself, not the project id: a CONNECT project's scope carries its source
    // (plan-2394 R2-5), and for every other project the two are the same string.
    try { clearDraftsForScope(scope); } catch { /* ignore */ }
  }

  // ─── Snapshot plumbing ────────────────────────────────────────────────

  /** Writer status, when the active backend has a writer at all. */
  private _writerStatus(): FolderWriterStatus | undefined {
    const backend = this._backend;
    return backend instanceof FolderBackend ? backend.getStatus() : undefined;
  }

  /**
   * Re-run the open backend's document scan and republish.
   *
   * `listDocuments()` deliberately runs once at open — a folder scan must not
   * hide behind every publish. But an EXPLICIT create ("New asset" writes a
   * blob straight into `library/`) puts a file on disk that no manifest row
   * announces, and without a rescan its card would not exist until the project
   * is reopened. One scan per user action is exactly the right price.
   *
   * Since plan-717 the scan is followed by the adopt verb, which is what turns
   * that file into a row instead of a card that disappears again on the next
   * listing. The scan itself still writes nothing — see
   * {@link ProjectStore.adoptDiscoveredDocuments} and rv-asset-identity rule 1.
   * Both halves publish once, together, at the end.
   *
   * ## Single-flight with a dirty re-run (plan-777 P7)
   *
   * Every save ends in a rescan (`finishDocumentSave`), so two quick saves
   * overlap — and two parallel scans used to overwrite `_userDocuments`
   * last-writer-wins, the older listing possibly landing last. Now at most ONE
   * scan runs and at most ONE is queued: a call that arrives while a scan runs
   * marks the store dirty and resolves with the FOLLOW-UP scan, never with the
   * one already running — that one may have listed the folder before the
   * caller's file existed, and the thumbnail writer and
   * `SceneStore._documentRowOrAdopt` both rely on finding their new row once
   * the awaited rescan resolves. Every further call while a follow-up is queued
   * joins that follow-up.
   */
  rescanDocuments(): Promise<void> {
    if (this._rescanFollowUp) return this._rescanFollowUp;
    const running = this._rescanRunning;
    if (running) {
      const followUp = running.catch(() => {}).then(() => {
        // From here on a new call queues the NEXT follow-up, not this one.
        this._rescanFollowUp = null;
        return this._startRescan();
      });
      this._rescanFollowUp = followUp;
      return followUp;
    }
    return this._startRescan();
  }

  private _startRescan(): Promise<void> {
    const run = this._rescanOnce().finally(() => {
      if (this._rescanRunning === run) this._rescanRunning = null;
    });
    this._rescanRunning = run;
    return run;
  }

  private async _rescanOnce(folder?: FolderIndexOpen): Promise<void> {
    const backend = this._backend;
    if (!backend || backend.kind === 'bundled') return;
    if (this._provider instanceof FolderBackend && !folder) {
      await this._runFolderIndex(this._provider, this._project,
        this._rescanOnce.bind(this));
      return;
    }
    const step = folder?.step ?? (work => work);
    // A project switch during any await makes this listing stale: never write the
    // old project's rows into the new one's snapshot (plan-777 review).
    const documents = await step(folder?.documents?.() ?? backend.listDocuments().catch((e: unknown) => {
      // plan-2394 M6: say why the rescan learnt nothing, instead of nothing at all.
      if ((e as { code?: string } | null)?.code === 'TREE_INCOMPLETE' && e instanceof Error) {
        this._warnings.push(e.message);
        this._publish();
      }
      return null;
    }));
    if (!documents || this._backend !== backend) return;
    const scanned = await step(this._scanSceneExtras(backend, documents, folder?.source));
    if (this._backend !== backend) return;
    this._userDocuments = scanned;
    await step(this._adoptQuietly(folder?.adopt));
    if (this._backend !== backend) return;
    this._publish();
  }
  /**
   * The document list, merged from the two tiers once per publish.
   *
   * Identity discipline for the `useSyncExternalStore` reason: an unchanged
   * list has to come back as the *previous* array, or every writer status tick
   * reads as a change.
   */
  private _mergeDocumentTiers(): TieredDocumentEntry[] {
    const user = this._liveUserDocuments();
    if (this._bundledDocuments.length === 0 && user.length === 0) return NO_DOCUMENTS;
    const merged = mergeDocumentTiers(this._bundledDocuments, user, hiddenIdsOf(this._project));
    const prev = this._snapshot.documents;
    return sameDocuments(prev, merged.entries) ? prev : merged.entries;
  }

  /**
   * Install a manifest the writer just wrote, and retire what it dropped.
   *
   * ## Why the retirement is explicit now (plan-736 §2.3 #5)
   *
   * `_userDocuments` is a ONE-SHOT scan taken when the project opened, while
   * `_project` is live — the folder writer keeps it current through this very
   * callback. So a document the writer removes from the manifest is still in
   * the captured scan, and something has to say that it is gone.
   *
   * That something used to be `sectionOfDocument(doc) !== 'scenes'` in
   * {@link _liveUserDocuments}: captured SCENE rows were never re-appended, so
   * a deleted scene fell out, while captured non-scene rows always were, so a
   * folder-driven model with no manifest row survived. One line, two rules, and
   * which one you got depended on a stored string.
   *
   * Both rules were right about their own case and neither was about scenes:
   * "the manifest dropped this row" and "this body has no row yet" are
   * different facts, and the section field was standing in for the first. So it
   * is recorded where it happens — here, by comparing the manifest that goes
   * out with the one that comes in. Everything else keeps working exactly as
   * before, including on the browser backend, where paths are bare ids and the
   * old heuristic could not have answered either question.
   */
  private _adoptWrittenManifest(next: RvProject): void {
    const before = this._project;
    this._project = next;
    this._persistedDocumentInfoProject = next;
    if (!before) return;
    const had = new Set((readDocuments(before) ?? []).map(d => d.id).filter(Boolean));
    const has = new Set((readDocuments(next) ?? []).map(d => d.id).filter(Boolean));
    if (had.size === 0) return;
    const retired = [...had].filter(id => !has.has(id));
    if (retired.length === 0) return;
    const gone = new Set(retired);
    this._userDocuments = this._userDocuments.filter(d => !gone.has(d.id));
  }

  /**
   * The user tier's documents: the LIVE manifest, over the captured scan.
   *
   * `listDocuments()` runs once, when the project opens — it is a folder scan,
   * and re-running it on every publish would put disk IO behind a synchronous
   * render. The manifest, by contrast, is live: the folder writer keeps it
   * current through `setManifest`, so it is the half that knows about anything
   * the user has created, renamed or deleted from this very screen.
   *
   * So the manifest is walked first and the scan is the overlay — not the other
   * way round. A captured row the manifest does not list is still appended,
   * because a folder-driven file with no authored row (a read-only project, or
   * one where the adopt has not run yet) is a real document; a row the manifest
   * *retired* was already dropped from the capture by
   * {@link _adoptWrittenManifest}, which is what keeps that append from
   * resurrecting deleted documents.
   *
   * The classification is merged rather than overwritten: a manifest row that
   * has not been through a scan carries none, and the cached document is then
   * the only place it exists between one open and the next.
   */
  private _liveUserDocuments(): RvDocumentEntry[] {
    const captured = this._userDocuments;
    // A bundled project has no user tier at all, and nothing in it can change.
    if (this._backend?.kind === 'bundled') return captured;

    // ## The scene/non-scene split is gone (plan-736 §2.3 #5)
    //
    // This used to walk `sceneDocumentsOf(project)` first and then append every
    // captured row whose section was NOT `'scenes'`. The split existed because
    // the scene half was the half the manifest could have moved under the cache
    // (a save rewrites the row) while the rest was believed static.
    //
    // That belief stopped being true when every document became savable, and
    // the split was doing real harm in the meantime: a captured row the manifest
    // ALSO listed appeared twice whenever the path heuristic and the stored
    // section disagreed about it, and a manifest row for a document outside `scenes/`
    // was dropped entirely. Walking the manifest once, with the cache as an
    // overlay, is both the simpler rule and the one that was intended: the
    // manifest says which documents there are, the cache says what was learnt
    // about them.
    const cached = new Map(captured.map(d => [documentKeyOf(d), d]));
    const out: RvDocumentEntry[] = [];
    const seen = new Set<string>();
    for (const entry of documentsOf(this._project)) {
      if (!entry || typeof entry.path !== 'string') continue;
      const doc = documentOfEntry(entry);
      const key = documentKeyOf(doc);
      seen.add(key);
      const known = cached.get(key);
      if (!known) { out.push(doc); continue; }
      const merged: RvDocumentEntry = {
        ...known, ...doc, classification: doc.classification ?? known.classification,
      };
      // plan-506 F15: a captured row that an extras scan produced knows what the
      // FILE says — including that it says nothing. Its `documentInfo` beats the
      // manifest's, absence included; otherwise the manifest cache stands, with
      // the capture as the fallback like the classification above.
      if (known.extrasScan === EXTRAS_SCAN_GENERATION) {
        merged.extrasScan = EXTRAS_SCAN_GENERATION; if (known.showcase) merged.showcase = known.showcase; else delete merged.showcase;
        if (known.documentInfoKept) merged.documentInfoKept = known.documentInfoKept;
        if (known.documentInfo) merged.documentInfo = known.documentInfo;
        else delete merged.documentInfo;
        keepDroppedDocumentInfo(doc, merged);
        preserveLongerDocumentInfo(doc, merged);
        preserveLongerDocumentInfo(known, merged);
      } else if (!doc.documentInfo && known.documentInfo) {
        merged.documentInfo = known.documentInfo;
      }
      out.push(merged);
    }
    // Captured rows the manifest does not (yet) list — a document adopted by a
    // scan whose manifest write has not landed. Dropping them would make a
    // just-adopted file vanish from the list until the next open.
    for (const doc of captured) {
      if (!seen.has(documentKeyOf(doc))) out.push(doc);
    }
    return out;
  }

  private _scanSceneExtras = async (backend: ProjectBackend, documents: readonly RvDocumentEntry[], source?: Parameters<typeof scanSceneExtras>[2], openContext?: DocumentOpenContext) => {
    checkProjectOpen(openContext);
    const dir = this._dir;
    const project = this._project;
    const generation = this._openGeneration;
    const scanned = await scanSceneExtras(backend, documents, source);
    checkProjectOpen(openContext);
    if (dir && project && this._dir === dir && this._project === project
      && generation === this._openGeneration && backend.kind === 'folder') {
      const memoSource = await hashMemoSource(dir);
      checkProjectOpen(openContext);
      if (this._dir !== dir || this._project !== project || generation !== this._openGeneration) return scanned;
      const rows = new Map((project.documents ?? []).map(row => [row.id, row]));
      for (const doc of scanned) {
        const row = rows.get(doc.id);
        if (row && row.path === doc.path && doc.extrasScan === EXTRAS_SCAN_GENERATION) {
          rememberDocumentObservation(memoSource, project.id, row,
            { path: doc.path, size: doc.sizeBytes!, mtime: doc.mtimeMs }, doc);
        }
      }
    }
    return scanned;
  };
  /**
   * Resolve a manifest asset path to something `loadModel()` can fetch.
   *
   * A deploy URL passes through untouched; a folder project hands back a blob
   * URL for the file on disk. The `release` half of the backend's result is
   * deliberately dropped: the viewer keeps the model loaded for as long as the
   * user looks at it, and revoking on any schedule this store could know about
   * would pull the bytes out from under it.
   */
  async resolveAssetUrl(relPath: string): Promise<string | null> {
    const resolved = await this._backend?.readDocumentUrl(relPath);
    return resolved?.url ?? null;
  }


  /**
   * Resolve a manifest asset path to loadable bytes, or to a URL with an owner
   * (plan-709 §2.5, phase 4).
   *
   * This is what {@link resolveAssetUrl} should have been. It never produces an
   * unowned object URL: a self-contained GLB — the normal shape here — comes
   * back as bytes and needs no resource at all, and anything with external
   * buffers or textures comes back as a URL *together with* the `release` that
   * frees it, which the caller is then obliged to hold and call.
   *
   * `resolveAssetUrl` survives for the callers that only ever want a string and
   * whose lifetime is a single awaited operation.
   */
  async resolveAssetSource(
    relPath: string,
  ): Promise<(ProjectAssetSource & { revision?: string }) | null> {
    const backend = this._backend;
    if (!backend) return null;
    const record = await backend.readDocument(relPath);
    const read = record?.bytes ?? null;
    const bytes = read ? arrayBufferOf(read) : null;
    // Full views retain the backend's (possibly decrypted) buffer directly;
    // a partial view needs its provenance carried onto arrayBufferOf's copy.
    if (bytes && read && bytes !== read.buffer) carryByteOrigin(bytes, byteOriginOf(read.buffer));
    // A real folder/browser-store read is local input; an untracked HTTP body is not.
    if (bytes && backend.kind !== 'bundled') markLocalInputBytes(bytes);
    // The revision the backend computed for what it read (plan-546): the file
    // identity a document draft is stamped with. Carried on BOTH kinds — a URL
    // source still came from a read whose bytes were hashed — and absent only
    // when nothing was read, i.e. the URL-only path below.
    const revision = record?.revision ? { revision: record.revision } : {};
    if (bytes && isSelfContainedGlb(bytes)) return { kind: 'bytes', bytes, ...revision };
    // Either nothing is stored, or the bytes name sibling files. Falling
    // through to the URL — rather than returning the bytes we already hold —
    // is deliberate: without a base URL the loader cannot fetch those
    // siblings, and a model missing its textures is worse than one more
    // owned object URL.
    const resolved = await backend.readDocumentUrl(relPath);
    if (!resolved) return null;
    const unmark = backend.kind !== 'bundled' ? registerLocalInputUrl(resolved.url) : () => {};
    return { kind: 'url', url: resolved.url, release: () => { unmark(); resolved.release(); }, ...revision };
  }

  /**
   * Change what a document says it is (plan-413 §2.5, phase 4).
   *
   * Bytes first, cache second — see `rv-document-classify`. The manifest half
   * is deliberately best-effort *in ordering only*, never in truth: it is a
   * cache of what the file now says, so a failure to persist it costs one scan,
   * while writing it before the bytes would cost a manifest that describes a
   * file that does not exist.
   *
   * Persisted where there is a manifest file to persist into — a folder
   * project. A browser project derives its scene rows from the scene index (the
   * SceneStore owns that row and writes the same field), and a bundled project
   * is read-only and never gets here. In every case the in-memory list is
   * updated so the dashboard redraws immediately, and the open-time scan is the
   * backstop that makes the file authoritative again.
   *
   * @returns the classification the file now carries.
   */
  async setDocumentClassification(
    documentId: string,
    classification: DocumentClassification | null,
  ): Promise<DocumentClassification | null> {
    const backend = this._backend;
    if (!backend) throw new Error('No project is open.');
    const doc = this._snapshot.documents.find(d => d.id === documentId);
    if (!doc) throw new Error('That document is no longer part of this project.');
    if (doc.tier === 'bundled') {
      throw new Error(`"${doc.name}" is read-only — duplicate it into this project first.`);
    }

    const saveOps = connectFolderOf(this._dir)?.ops;
    saveOps?.beginSave();
    try {
      const result = await writeDocumentClassification(backend, doc, classification);
      const next = result.classification ?? undefined;

      // In-memory first so the grid and the detail pane agree before the disk
      // write is awaited; the manifest is the cache, not the display source.
      const key = documentKeyOf(doc);
      const apply = (list: RvDocumentEntry[]) => list.map(
        e => documentKeyOf(e) === key ? { ...e, classification: next } : e);
      this._userDocuments = apply(this._userDocuments);
      this._bundledDocuments = apply(this._bundledDocuments);
      this._publish();

      // `notify: true` since plan-462 B2. A classification IS config-bearing —
      // it is what tells the gateway a document is a configuration at all — and
      // this write used to be one of the two that never said anything.
      await this._commitManifest('setDocumentClassification', current => {
        const base = current ?? this._project;
        if (!base) throw new Error('This project has no manifest to update.');
        const documents = (base.documents ?? []).map(
          e => documentKeyOf(e) === key ? { ...e, classification: next } : e);
        return { ...base, documents };
      }, { notify: true });
      return result.classification;
    } finally { saveOps?.finishSave(); }
  }

  /**
   * Point a document's row at its saved thumbnail, or take the pointer away
   * (plan-776 F4). The ONLY writer of `thumbnail` is the save path
   * (`rv-thumbnail-write.ts`); metadata rewrites spread the row and keep it.
   *
   * In-memory first so the card swaps its picture at once, then ONE merging
   * manifest write through {@link applyManifestDelta}: a folder project goes
   * through the CAS wrapper (so it merges with a concurrent adopt `stat` delta
   * instead of overwriting it), a browser project — whose rows live in its
   * stored manifest since plan-716 Phase 6 — through `writeManifest`. Callers
   * await it BEFORE `rescanDocuments()`, so the next listing already carries it.
   *
   * A read-only project, or an id the project does not know, is a no-op.
   */
  async setDocumentThumbnail(documentId: string, pointer: string | null): Promise<void> {
    const backend = this._backend;
    if (!backend?.writable || typeof documentId !== 'string' || documentId === '') return;
    const next = typeof pointer === 'string' && pointer.trim() !== '' ? pointer : null;
    const patch = <T extends { id?: unknown; thumbnail?: unknown }>(entry: T): T => {
      if (!entry || entry.id !== documentId) return entry;
      if (next === null) {
        if (!('thumbnail' in entry)) return entry;
        const copy = { ...entry };
        delete copy.thumbnail;
        return copy;
      }
      return entry.thumbnail === next ? entry : { ...entry, thumbnail: next };
    };
    this._userDocuments = this._userDocuments.map(patch);
    this._publish();
    await this.applyManifestDelta(current => ({
      ...current,
      documents: (current.documents ?? []).map(patch),
    }));
  }

  /**
   * Declare the experiment archive a document ships (`experiments` on its row).
   *
   * Written by the experiment save path once `experiments/<id>.rvexp.ndjson`
   * exists, so a deploy of this folder lets a read-only viewer load it without
   * probing every document for a file that is usually not there. Same write
   * order as {@link setDocumentThumbnail}; a row that already declares this
   * path is left alone (no manifest write), a read-only project is a no-op.
   */
  async setDocumentExperiments(documentId: string, pointer: string): Promise<void> {
    const backend = this._backend;
    if (!backend?.writable || typeof documentId !== 'string' || documentId === '') return;
    if (typeof pointer !== 'string' || pointer.trim() === '') return;
    if (this._userDocuments.find(e => e.id === documentId)?.experiments === pointer) return;
    const patch = <T extends { id?: unknown; experiments?: unknown }>(entry: T): T =>
      !entry || entry.id !== documentId || entry.experiments === pointer ? entry : { ...entry, experiments: pointer };
    this._userDocuments = this._userDocuments.map(patch);
    this._publish();
    await this.applyManifestDelta(current => ({
      ...current,
      documents: (current.documents ?? []).map(patch),
    }));
  }

  /**
   * Change what a document says about itself — its summary and Markdown
   * description (plan-506 F2/F9/F14).
   *
   * Same order as {@link setDocumentClassification}: bundled refused, bytes
   * first (`writeDocumentInfo`, compare-and-swap), then the manifest cache,
   * then the in-memory rows. A failed commit keeps rescued text. The row carries
   * `extrasScan: 2` from this write on (F13).
   *
   * `expectProjectId` binds the call to the project the caller SAW. The
   * dashboard editor flushes drafts on unmount, which can be after the user
   * opened another project; without the check that write would land in the new
   * project's backend under the same document id. It is checked before the
   * bytes are touched and again before the cache is updated — a project
   * switched while the write was in flight must not get the old project's row.
   *
   * @returns the block the file now carries (stamped), or null when removed.
   */
  async setDocumentInfo(
    documentId: string,
    info: DocumentInfo | null,
    opts: { expectProjectId?: string; expectSourceKey?: string; removeKept?: KeptDocumentInfo } = {},
  ): Promise<DocumentInfo | null> {
    const backend = this._backend;
    const projectId = this._project?.id ?? null;
    if (opts.expectProjectId !== undefined && projectId !== opts.expectProjectId) {
      throw new ProjectChangedError(opts.expectProjectId, projectId);
    }
    if (opts.expectSourceKey !== undefined && this.getDocumentInfoSourceKey() !== opts.expectSourceKey) {
      throw new Error('Document description refused: the project source changed. Nothing was written.');
    }
    if (!backend) throw new Error('No project is open.');
    if (!backend.writable) throw new Error('This project is read-only.');
    const doc = this._snapshot.documents.find(d => d.id === documentId);
    if (!doc) throw new Error('That document is no longer part of this project.');
    if (doc.tier === 'bundled') {
      throw new Error(`"${doc.name}" is read-only — duplicate it into this project first.`);
    }

    const saveOps = connectFolderOf(this._dir)?.ops;
    saveOps?.beginSave();
    try {
      const result = await writeDocumentInfo(backend, doc, info);
      if (this._backend !== backend || (this._project?.id ?? null) !== projectId) {
        // The bytes landed in the right file; the cache of a project that is no
        // longer open is repaired by its next scan, never written from here.
        throw new ProjectChangedError(opts.expectProjectId ?? projectId ?? '', this._project?.id ?? null);
      }
      const next = result.documentInfo ?? undefined;

      const key = documentKeyOf(doc);
      const patch = (e: RvDocumentEntry): RvDocumentEntry => {
        const out: RvDocumentEntry = { ...e }; // A DocumentInfo write does not scan Showcase.
        if (next) out.documentInfo = next;
        else delete out.documentInfo;
        if (opts.removeKept) {
          const index = out.documentInfoKept?.findIndex(entry => entry.keptAt === opts.removeKept!.keptAt
            && entry.reason === opts.removeKept!.reason && sameKeptText(entry, opts.removeKept!)) ?? -1;
          if (index >= 0) {
            out.documentInfoKept = out.documentInfoKept!.filter((_, i) => i !== index);
            if (!out.documentInfoKept.length) delete out.documentInfoKept;
          }
        }
        return out;
      };
      const apply = (list: RvDocumentEntry[]) => list.map(e => documentKeyOf(e) === key ? patch(e) : e);
      const userDocuments = apply(this._userDocuments);
      const bundledDocuments = apply(this._bundledDocuments);

      // `notify: false`: a description is not configuration — the gateway has no
      // use for it, unlike the classification that says what a document IS.
      const committed = await this._commitManifest('setDocumentInfo', current => {
        const base = current ?? this._project;
        if (!base) throw new Error('This project has no manifest to update.');
        const documents = (base.documents ?? []).map(
          e => documentKeyOf(e) === key ? patch(e as unknown as RvDocumentEntry) as unknown as typeof e : e);
        return { ...base, documents };
      }, { notify: false, scanCache: userDocuments });
      if (this._backend !== backend || (this._project?.id ?? null) !== projectId) {
        throw new ProjectChangedError(opts.expectProjectId ?? projectId ?? '', this._project?.id ?? null);
      }
      if (committed) this._project = committed.project;
      else if (this._project) this._project = { ...this._project, documents: apply(this._project.documents ?? []) };
      this._userDocuments = userDocuments;
      this._bundledDocuments = bundledDocuments;
      this._publish();
      return result.documentInfo;
    } finally { saveOps?.finishSave(); }
  }

  /**
   * Store a document's planning scenarios in its GLB (plan-630 §2.8) — the explicit Save of
   * the planning window (and later `web_scenario_save`).
   *
   * The same order and the same guards as {@link setDocumentInfo}: bundled refused, project
   * identity checked before and after, bytes first (`writeDocumentPlanning`, compare-and-swap),
   * then the row's scan marker in memory and in the manifest. The manifest carries no copy of
   * the block — the GLB is its only home.
   *
   * @returns the block the file now carries, or null when it was removed.
   */
  async setDocumentPlanning(
    documentId: string,
    block: PlanningScenarioBlock | null,
    opts: { expectProjectId?: string } = {},
  ): Promise<PlanningScenarioBlock | null> {
    const backend = this._backend;
    const projectId = this._project?.id ?? null;
    if (opts.expectProjectId !== undefined && projectId !== opts.expectProjectId) {
      throw new ProjectChangedError(opts.expectProjectId, projectId);
    }
    if (!backend) throw new Error('No project is open.');
    if (!backend.writable) throw new Error('This project is read-only.');
    const doc = this._snapshot.documents.find(d => d.id === documentId);
    if (!doc) throw new Error('That document is no longer part of this project.');
    if (doc.tier === 'bundled') {
      throw new Error(`"${doc.name}" is read-only — duplicate it into this project first.`);
    }

    const saveOps = connectFolderOf(this._dir)?.ops;
    saveOps?.beginSave();
    try {
      const result = await writeDocumentPlanning(backend, doc, block);
      if (this._backend !== backend || (this._project?.id ?? null) !== projectId) {
        throw new ProjectChangedError(opts.expectProjectId ?? projectId ?? '', this._project?.id ?? null);
      }
      if (doc.extrasScan !== EXTRAS_SCAN_GENERATION) {
        const key = documentKeyOf(doc);
        const patch = (e: RvDocumentEntry): RvDocumentEntry => ({ ...e }); // Planning does not scan Showcase.
        const apply = (list: RvDocumentEntry[]) => list.map(e => documentKeyOf(e) === key ? patch(e) : e);
        this._userDocuments = apply(this._userDocuments);
        this._bundledDocuments = apply(this._bundledDocuments);
        this._publish();
        // `notify: false`: scenarios are planning values, not gateway configuration.
        await this._commitManifest('setDocumentPlanning', current => {
          const base = current ?? this._project;
          if (!base) throw new Error('This project has no manifest to update.');
          const documents = (base.documents ?? []).map(
            e => documentKeyOf(e) === key ? patch(e as unknown as RvDocumentEntry) as unknown as typeof e : e);
          return { ...base, documents };
        }, { notify: false });
      }
      return result.planningScenarios;
    } finally { saveOps?.finishSave(); }
  }

  /**
   * plan-2013 §2.8 — write the open document's `Variants` block (the serialised block;
   * `null` removes it) into its own bytes, CAS on the revision read. The writer is loaded
   * with `import()`: variants are opt-in and stay off the startup path.
   */
  async setDocumentVariants(
    documentId: string,
    payload: Record<string, unknown> | null,
    opts: { expectProjectId?: string } = {},
  ): Promise<Record<string, unknown> | null> {
    const backend = this._backend;
    const projectId = this._project?.id ?? null;
    if (opts.expectProjectId !== undefined && projectId !== opts.expectProjectId) {
      throw new ProjectChangedError(opts.expectProjectId, projectId);
    }
    if (!backend) throw new Error('No project is open.');
    if (!backend.writable) throw new Error('This project is read-only.');
    const doc = this._snapshot.documents.find(d => d.id === documentId);
    if (!doc) throw new Error('That document is no longer part of this project.');
    if (doc.tier === 'bundled') throw new Error(`"${doc.name}" is read-only — duplicate it into this project first.`);
    const { writeDocumentVariants } = await import('./rv-document-variants-write');
    const result = await writeDocumentVariants(backend, doc, payload);
    if (this._backend !== backend || (this._project?.id ?? null) !== projectId) {
      throw new ProjectChangedError(opts.expectProjectId ?? projectId ?? '', this._project?.id ?? null);
    }
    return result.variants;
  }

  /**
   * Set or clear one document's CONNECT binding (`documents[].connectRef`,
   * plan-718 §3) — the write half of the hero card's Unity-style reference.
   *
   * In-memory first, then the manifest under CAS, exactly like
   * {@link setDocumentClassification} above: the chip and the detail pane must
   * agree the moment the drop lands, not after the disk write settles. The
   * pure edit itself is `setDocumentRefOn` from `rv-project-refs`, so the
   * containment rule (a ref never leaves the project) is enforced on this path
   * like on every other.
   */
  async setDocumentConnectRef(documentId: string, ref: string | null): Promise<void> {
    return this._setDocumentRefField(documentId, 'connectRef', ref);
  }

  /** The `knowledgeRef` twin of {@link setDocumentConnectRef}. */
  async setDocumentKnowledgeRef(documentId: string, ref: string | null): Promise<void> {
    return this._setDocumentRefField(documentId, 'knowledgeRef', ref);
  }

  /**
   * The `scriptRef` twin of {@link setDocumentConnectRef} (plan-479 Phase 0).
   *
   * The third of the three reference fields, and the last one that still had to
   * be written by hand into `project.json`. Same write path, same containment
   * rule, same notify — the field is the only difference, which is why
   * {@link _setDocumentRefField} takes {@link DocumentRefField} rather than a
   * union that has to be extended once per field.
   */
  async setDocumentScriptRef(documentId: string, ref: string | null): Promise<void> {
    return this._setDocumentRefField(documentId, 'scriptRef', ref);
  }

  private async _setDocumentRefField(
    documentId: string,
    field: DocumentRefField,
    ref: string | null,
  ): Promise<void> {
    const backend = this._backend;
    if (!backend) throw new Error('No project is open.');
    if (!backend.writable) throw new Error('This project is read-only.');
    const doc = this._snapshot.documents.find(d => d.id === documentId);
    if (!doc) throw new Error('That document is no longer part of this project.');
    if (doc.tier === 'bundled') {
      throw new Error(`"${doc.name}" is read-only — duplicate it into this project first.`);
    }
    const next = ref === null ? null : assertContainedRef(ref, field);

    const key = documentKeyOf(doc);
    const apply = (list: RvDocumentEntry[]) => list.map((e) => {
      if (documentKeyOf(e) !== key) return e;
      const { [field]: _dropped, ...rest } = e;
      return next ? { ...rest, [field]: next } : rest;
    });
    this._userDocuments = apply(this._userDocuments);
    this._bundledDocuments = apply(this._bundledDocuments);
    this._publish();

    // The hero drop itself (plan-725 F1): the whole reason the notify exists.
    const written = await this._commitManifest(`set ${field}`, (current) => {
      const base = current ?? this._project;
      if (!base) throw new Error('This project has no manifest to update.');
      return setDocumentRefOn(base, documentId, field, next);
    }, { notify: true });
    if (written) this._project = written.project;
    // A project with no directory persists no manifest here at all, so there is
    // no revision to compare — it announces the in-memory change, exactly as it
    // did before plan-462 B2.
    else this._notifyConnectAsync();
  }

  /**
   * Adopt a manifest a caller derived from {@link getProject} (plan-703 Phase 6).
   *
   * The tree's move is the caller: it has already run `moveDocumentPath` for
   * every row it touched — the function that rewrites `path` and leaves the id
   * alone — and needs the result to become the manifest, in memory and on disk.
   * Handing the finished object over is what keeps the move rules in
   * `rv-project-tree-move.ts` instead of growing a second copy of them here.
   *
   * In-memory first, then disk, exactly like {@link setDocumentClassification}:
   * the tree must redraw at the new path before the write is awaited, or a slow
   * folder makes a drag look like it did nothing.
   *
   * The tier lists are re-pointed **by id**, which is the whole reason a move is
   * safe: the id is what did not change, so it is the only thing that can carry
   * a row from before the move to after it.
   */
  async replaceManifest(next: RvProject): Promise<void> {
    const base = this._project;
    const pathById = new Map<string, string>();
    for (const doc of next.documents ?? []) {
      if (typeof doc.id === 'string' && doc.id !== '') pathById.set(doc.id, doc.path);
    }
    const apply = (list: RvDocumentEntry[]): RvDocumentEntry[] => list.map((e) => {
      const path = e.id ? pathById.get(e.id) : undefined;
      return path !== undefined && path !== e.path ? { ...e, path } : e;
    });

    this._project = next;
    this._userDocuments = apply(this._userDocuments);
    this._bundledDocuments = apply(this._bundledDocuments);
    this._publish();

    // Rebase the caller's changes on each CAS attempt, preserving newer disk rows.
    // Moves notify CONNECT; library migration waits for the next delta.
    const committed = await this._commitManifest('replaceManifest', async current => {
      const { mergeManifestChange } = await import('./rv-manifest-row-merge');
      return base ? mergeManifestChange(base, next, current ?? base) : next;
    }, { notify: true, libraryMigration: false });
    if (committed && this._project === next) this._project = committed.project;
    // No directory, no revision to compare: announce it, as before plan-462 B2.
    if (!committed) this._notifyConnectAsync();
  }

  /** Register a GLB just written create-only by an importer or model bake, before a scan can adopt it. */
  async addCreatedDocument(backend: ProjectBackend, projectId: string | null, path: string, name: string, requireFresh = false): Promise<void> {
    const id = newDocumentId();
    const saved = await this.applyManifestDelta(current => {
      if (this._backend !== backend || current.id !== projectId) throw new Error('The open project changed.');
      const rows = current.documents ?? [];
      if (rows.some(row => row.path === path)) {
        if (requireFresh) throw new Error('Another document already owns the new path.');
        return current;
      }
      if (rows.some(row => row.id === id)) throw new Error('The new document ID is already in use.');
      return { ...current, documents: [...rows, { id, path, name }] };
    });
    if (!saved) throw new Error('Could not register the new document in the project manifest.');
  }

  // ─── Adopt (plan-717 §2.2) ────────────────────────────────────────────

  /**
   * Apply a DELTA to the manifest — merged into the current state, written
   * before anything on screen moves (plan-717 §2.2 step 5).
   *
   * Two deliberate differences from every other writer in this class, and both
   * of them are the reason this method exists rather than another
   * `replaceManifest` caller:
   *
   *  1. **Recompute on each attempt.** `replaceManifest` rebases a captured
   *     change; here `apply` computes the delta against freshly read disk state.
   *  2. **Durable first.** The store's idiom is in-memory-then-disk, so the UI
   *     never waits for a folder. An adopt that fails must leave nothing behind
   *     — a boot adopt that hits a revoked grant would otherwise show rows that
   *     do not exist anywhere (Risiko 11) — so the order is inverted here, on
   *     purpose, and only here.
   *
   * @returns the manifest that was written, or null when there was nothing to
   *   write it to. Throws whatever the write threw, with the store unchanged.
   */
  async applyManifestDelta(
    apply: (current: RvProject) => RvProject,
    opts: { publish?: boolean; openContext?: DocumentOpenContext; isOwner?: () => boolean } = {},
  ): Promise<RvProject | null> {
    // One delta at a time (plan-776 R-05). A folder project merges through the
    // CAS wrapper anyway; a browser project writes its stored manifest with a
    // plain read-modify-write, where two interleaved deltas (an adopt `stat`
    // delta and a thumbnail pointer) would lose one. Queued, each reads what
    // the previous one wrote. `apply` is pure — it never re-enters this queue.
    const run = this._deltaQueue.then(() => this._applyManifestDelta(apply, opts));
    this._deltaQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async _applyManifestDelta(
    apply: (current: RvProject) => RvProject,
    opts: { publish?: boolean; openContext?: DocumentOpenContext; isOwner?: () => boolean },
  ): Promise<RvProject | null> {
    checkProjectOpen(opts.openContext, opts.isOwner);
    const backend = this._backend;
    const base = this._project;
    if (!base || !backend?.writable) return null;

    let next: RvProject;
    const committed = await this._commitManifest(
      'applyManifestDelta', current => apply(current ?? base), { notify: true, openContext: opts.openContext, isOwner: opts.isOwner });
    checkProjectOpen(opts.openContext, opts.isOwner);
    if (committed) {
      next = committed.project;
    } else {
      const writing = backend as ProjectBackend & Partial<ManifestWritingBackend>;
      if (typeof writing.writeManifest !== 'function') return null;
      const current = await backend.readManifest();
      checkProjectOpen(opts.openContext, opts.isOwner);
      const migrated = await this._foldLibraryMigration(current ?? base);
      checkProjectOpen(opts.openContext, opts.isOwner);
      next = apply(migrated ?? base);
      await writing.writeManifest(next);
      // A backend that writes its own manifest reports no revision, so there is
      // no no-op signal on this path: it announces every write, exactly as it
      // did before plan-462 B2.
      checkProjectOpen(opts.openContext, opts.isOwner);
      this._notifyConnectAsync();
    }

    // Only now — the write survived, so the rows are real.
    checkProjectOpen(opts.openContext, opts.isOwner);
    if (this._backend !== backend || this._project?.id !== base.id) {
      throw new Error('The open project changed.');
    }
    this._adoptWrittenManifest(next);
    this._userDocuments = repointToManifestRows(this._userDocuments, next);
    if (opts.publish !== false) this._publish();
    return next;
  }

  /** Test seam: the clock, the quarantine window and the audit sink of the adopt verb. */
  setAdoptOptions(options: AdoptStoreOptions): void {
    this._adoptOptions = { ...options };
  }

  /**
   * Turn what the scan found into authored rows — the write half of §2.2.
   *
   * Runs after `_adoptProject()` and after every `rescanDocuments()`, on a
   * WRITABLE backend and nowhere else. Single-flight on its own: an overlapping
   * call joins the run already going rather than starting a second one (R1-A2).
   * The scan in front of it is single-flighted separately, with a dirty re-run
   * ({@link rescanDocuments}, plan-777 P7) — the adopt alone being joined is
   * what used to let two parallel scans overwrite each other's listing.
   *
   * An empty delta means no commit at all — not a commit of an unchanged
   * manifest (R1-I1). That is what keeps a customer's `project.json` untouched
   * on every run after the first.
   */
  async adoptDiscoveredDocuments(
    opts: { publish?: boolean; indexed?: () => Promise<AdoptRunSummary>; openContext?: DocumentOpenContext } = {},
  ): Promise<AdoptRunSummary> {
    checkProjectOpen(opts.openContext);
    if (this._adoptRun) return this._adoptRun;
    const run = (opts.indexed?.() ?? this._runAdopt(opts))
      .finally(() => { if (this._adoptRun === run) this._adoptRun = null; });
    this._adoptRun = run;
    return run;
  }

  private async _runAdopt(opts: { publish?: boolean; openContext?: DocumentOpenContext; isOwner?: () => boolean }): Promise<AdoptRunSummary> {
    checkProjectOpen(opts.openContext);
    const started = Date.now();
    const nothing = (): AdoptRunSummary => ({
      adopted: 0, moved: 0, quarantined: 0, restored: 0, removed: 0, hashed: 0,
      ingested: 0, sidecarRemoved: false, sidecarUnreadable: false,
      durationMs: Date.now() - started,
    });
    const backend = this._backend;
    const project = this._project;
    if (!backend?.writable || !project) return nothing();

    let stats: DocumentStat[];
    try {
      stats = await backend.statDocuments();
    } catch {
      checkProjectOpen(opts.openContext);
      return nothing();                  // a scan that failed learnt nothing
    }

    checkProjectOpen(opts.openContext);
    const sidecar = await readSidecarForIngestion(() => { checkProjectOpen(opts.openContext); return this._warnings; }, backend, project);

    checkProjectOpen(opts.openContext);
    let hashCount = 0;
    const scan = await adoptScan(project, {
      stats,
      hashMemoSource: backend.kind === 'folder' && this._dir ? await hashMemoSource(this._dir) : undefined,
      now: this._adoptOptions.now,
      quarantineMs: this._adoptOptions.quarantineMs,
      sidecar: sidecar.ingestion ?? undefined,
      hashOf: async path => {
        checkProjectOpen(opts.openContext);
        hashCount += 1;
        const size = stats.find(st => st.path === path)?.size;
        const mb = typeof size === 'number' ? ` (${(size / 1048576).toFixed(1)} MB)` : '';
        beginProjectOpStep(`Hashing file ${hashCount} — ${path}${mb}`);
        const record = await backend.readDocument(path).catch(() => null);
        checkProjectOpen(opts.openContext);
        return record?.revision ?? null;
      },
    });

    checkProjectOpen(opts.openContext);
    const base = (): AdoptRunSummary => ({
      ...nothing(), hashed: scan.hashed.length, sidecarUnreadable: sidecar.unreadable,
    });
    if (scan.delta.length === 0) {
      // Nothing to write — but a sidecar may still be lying there from a run
      // that committed and then died before the delete. The marker says the
      // rows already won, so finishing the job is safe and idempotent (R1-S3).
      return { ...base(), sidecarRemoved: await removeIngestedSidecar(this._project, backend, sidecar) };
    }

    // Re-checked here rather than trusted from the top: a folder grant can be
    // revoked while the hashes are being computed (Risiko 11).
    if (!backend.writable) return base();

    let log: AdoptLogEntry[] = [];
    // Throws on a failed write, and that is the point of the ordering: the
    // sidecar delete below is unreachable unless the rows are durable.
    await this.applyManifestDelta(current => {
      checkProjectOpen(opts.openContext);
      const applied = applyAdoptDelta(current, scan.delta);
      log = applied.log;
      return applied.project;
    }, { publish: opts.publish, openContext: opts.openContext });

    checkProjectOpen(opts.openContext);
    const sink = this._adoptOptions.log ?? defaultAdoptLog;
    for (const line of log) sink(line);
    const count = (kind: AdoptLogEntry['kind']) => log.filter(l => l.kind === kind).length;
    return {
      ...base(),
      adopted: count('adopt'),
      moved: count('move'),
      quarantined: count('quarantine'),
      restored: count('restore'),
      removed: count('remove'),
      ingested: count('ingest'),
      sidecarRemoved: await removeIngestedSidecar(this._project, backend, sidecar),
      durationMs: Date.now() - started,
    };
  }

  /**
   * The adopt run wired into an open/rescan, with its failure contained.
   *
   * A project that cannot adopt still opens (Risiko 11). The user is told
   * through the warnings channel rather than a thrown boot.
   */
  private async _adoptQuietly(indexed?: () => Promise<AdoptRunSummary>, openContext?: DocumentOpenContext): Promise<void> {
    try {
      checkProjectOpen(openContext);
      await this.adoptDiscoveredDocuments({ publish: false, indexed, openContext });
      checkProjectOpen(openContext);
    } catch (e) {
      checkProjectOpen(openContext);
      console.warn('[project-store] adopt failed — the project keeps its scan-derived rows:', e);
      const notice =
        'Some files in this project could not be registered — they are shown but not saved to project.json.';
      // Deduped: the save cascade rescans every few seconds, and a folder whose
      // grant is gone would otherwise grow the warning list without bound.
      if (!this._warnings.includes(notice)) this._warnings.push(notice);
    }
  }

  /**
   * `models[] → scriptRef`, once per project, at open (plan-718 §2.7).
   *
   * Three deliberate restraints, and each is a rule from somewhere else:
   *
   *  - **writable backends only** (plan-717 §9.0). A deployed or bundled project
   *    cannot save what it migrates, so it would re-run on every open; it reads
   *    its bindings through the `models[]` compatibility path instead.
   *  - **the declaration is read, never executed.** `discoverDeclaredScriptRefs`
   *    pulls the module's SOURCE, so opening a project does not run every
   *    project's plugin code to find out what it claims.
   *  - **best-effort.** A migration that cannot run costs a binding the
   *    compatibility path still provides; letting it take down a project open
   *    would cost the project.
   */
  private async _migrateScriptRefsQuietly(openContext?: DocumentOpenContext): Promise<void> {
    checkProjectOpen(openContext);
    const project = this._project;
    const dir = this._dir;
    if (!project || !dir || !this._backend?.writable) return;
    if (readScriptRefMigrationMarker(project)) return;
    try {
      const folder = String(project.canonicalName ?? project.name ?? '');
      const modules = await discoverDeclaredScriptRefs(folder);
      checkProjectOpen(openContext);
      if (modules.length === 0) return;
      const dry = migrateProjectScriptRefs(project, { modules });
      if (dry.outcome !== 'migrated') return;

      // Durable first, then in-memory (plan-717 R2-F3), and re-derived inside the
      // CAS callback so a retry runs against what is actually on disk.
      //
      // `notify: false` (plan-462 B2, Tabelle 2): this is a marker-driven
      // migration that runs once per project and rewrites bindings the gateway
      // can already read. It stays silent, as it always has.
      const written = await this._commitManifest('migrate scriptRefs', current =>
        migrateProjectScriptRefs(current ?? project, { modules }).project, { notify: false, openContext });
      checkProjectOpen(openContext);
      if (written) this._project = written.project;
      this._publish(openContext);
      if (dry.caseMismatches.length > 0) {
        for (const miss of dry.caseMismatches) {
          console.warn(
            `[project-store] plugin declares model "${miss.declared}" but the document is `
            + `"${miss.documentPath}" — the case differs, so nothing was bound. `
            + 'Fix one of the two by hand.');
        }
      }
    } catch (e) {
      checkProjectOpen(openContext);
      console.warn('[project-store] scriptRef migration skipped:', e);
    }
  }

  /**
   * Adopt CONNECT's migration handoff → `documents[].connectRef` (plan-718 §1.6b).
   *
   * The second half of a migration whose first half ran in another process. It
   * carries the same three restraints as the scriptRef migration above — writable
   * backends only, best-effort, marker-guarded — plus one that belongs to it
   * alone: **it never touches the handoff file**. Clearing it is CONNECT's job,
   * and CONNECT only does it after reading this manifest and finding every
   * binding here. That is what makes the whole thing repeatable instead of
   * merely hopeful.
   */
  private async _adoptConnectHandoffQuietly(openContext?: DocumentOpenContext): Promise<void> {
    checkProjectOpen(openContext);
    const project = this._project;
    const dir = this._dir;
    if (!project || !dir || !this._backend?.writable) return;
    if (readConnectRefMigrationMarker(project)) return;
    try {
      const bindings = parseConnectMigrationHandoff(
        (await readSettingsFile(dir, CONNECT_MIGRATION_HANDOFF)) as object | null);
      checkProjectOpen(openContext);
      if (bindings.length === 0) return;
      // One dry run, used twice: `migrateConnectRefs` is pure and `unmatched` is
      // derived from `project` and `bindings` alone, so the report below is the
      // same list this gate already computed (plan-461 V4). Only the CAS call
      // re-runs it, because it runs against the FRESH manifest, not this one.
      const dry = migrateConnectRefs(project, bindings);
      if (dry.outcome !== 'migrated') return;

      // This one writes `connectRef` rows at project-open time — the state the
      // gateway most needs to hear about, and the earliest it can. So unlike
      // the scriptRef migration above it keeps `notify: true` (plan-462 B2).
      const written = await this._commitManifest('adopt CONNECT handoff', current =>
        migrateConnectRefs(current ?? project, bindings).project, { notify: true, openContext });
      checkProjectOpen(openContext);
      if (written) this._project = written.project;
      this._publish(openContext);

      for (const model of dry.unmatched) {
        console.warn(
          `[project-store] CONNECT had a configuration bound to model "${model}", but no document `
          + 'row matches that name — the binding was not adopted. Set connectRef by hand.');
      }
    } catch (e) {
      checkProjectOpen(openContext);
      console.warn('[project-store] CONNECT handoff adoption skipped:', e);
    }
  }

  /**
   * The plan-703 §2.5 mint, at the persistence step and nowhere else.
   *
   * Called by whoever just wrote GLB bytes containing references — today
   * `SceneStore._writeBody`, after the body has landed. Everything that decides
   * *whether* a row is due lives in `rv-asset-identity`; what is here is the two
   * things only the store can do: hold the manifest, and write it.
   *
   * Deliberately best-effort. A failed imprint costs a document its durable id
   * until the next save, which is recoverable; letting it take down a save whose
   * bytes are already on disk is not. It is also a no-op — not even a manifest
   * read — when the bytes carry no mintable reference, which is the overwhelming
   * majority of saves.
   *
   * @returns the rows that were added, empty when nothing was due.
   */
  async mintReferencedAssetIdentities(
    references: readonly WrittenGlbReference[],
  ): Promise<RvDocumentEntry[]> {
    const project = this._project;
    if (!project || references.length === 0) return [];
    const due = mintableReferences(project, references);
    if (due.length === 0) return [];

    try {
      const result = mintReferencedAssets(project, due);
      if (result.minted.length === 0) return [];

      // In-memory first, exactly like `setDocumentClassification`: the dashboard
      // must show the new rows even on a backend that has no manifest file.
      this._project = result.project;
      this._userDocuments = [...this._userDocuments, ...result.minted];
      this._publish();

      // Minting keeps its notify (plan-462 B2, Tabelle 2): the rows it writes
      // are the durable ids a gateway resolves references by.
      const committed = await this._commitManifest('mint asset identities', (current) => {
        const base = current ?? result.project;
        // Re-run against what is actually on disk: another writer may have
        // added rows since, and re-deriving is what keeps the CAS retry loop
        // from writing a manifest built on a stale read.
        return mintReferencedAssets(base, due).project;
      }, { notify: true });
      // No directory means no revision to compare, so this path announces the
      // mint the way it always did — the rows are real either way.
      if (!committed) this._notifyConnectAsync();
      return result.minted;
    } catch (e) {
      console.warn('[project-store] could not imprint referenced asset ids:', e);
      return [];
    }
  }

  private _publish(openContext?: DocumentOpenContext, warnings = this._warnings): void {
    checkProjectOpen(openContext);
    const status = this._writerStatus();
    const documents = this._mergeDocumentTiers();
    if (this._project) {
      this._keptDocumentInfoProblems = reportKeptDocumentInfoProblems(
        this._project.id, this.getDocumentInfoSourceKey(),
        (this._persistedDocumentInfoProject?.id === this._project.id ? this._persistedDocumentInfoProject.documents ?? [] : [])
          .filter(row => documents.some(doc => doc.id === row.id && doc.path === row.path)), this._keptDocumentInfoProblems);
      this._summaryLengthProblems = reportSummaryLengthProblems(
        this._project.id, this.getDocumentInfoSourceKey(), this._userDocuments, this._summaryLengthProblems);
    } else {
      this._keptDocumentInfoProblems = reportKeptDocumentInfoProblems('', '', [], this._keptDocumentInfoProblems);
      this._summaryLengthProblems = reportSummaryLengthProblems('', '', [], this._summaryLengthProblems);
    }
    this._snapshot = {
      documents,
      project: this._project,
      folderName: this._dir?.name ?? null,
      writable: this._writable,
      diskError: status?.error ?? null,
      diskPending: status?.pending ?? false,
      warnings: [...warnings],
      backendKind: this._backend?.kind ?? null,
      restoreFailure: this._restoreFailure,
      // Only a CONNECT source is published: every other snapshot keeps its exact old shape.
      ...(this._sourceKey?.startsWith('connect:') ? { sourceKey: this._sourceKey } : {}),
    };
    for (const l of [...this._listeners]) {
      try { l(); } catch { /* subscriber errors never break a save */ }
    }
  }
}

// ─── Singleton ──────────────────────────────────────────────────────────

let _instance: ProjectStore | null = null;

/** The app-wide project store. */
export function getProjectStore(): ProjectStore {
  if (!_instance) _instance = new ProjectStore();
  return _instance;
}

/** Test helper — drop the singleton. */
export function resetProjectStore(): void {
  _instance = null;
}

