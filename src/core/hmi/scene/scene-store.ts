// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { assertOwns, owns, beginIntent, currentOpenIntent, prepareOpen, documentOpenContext, returnRefusals, OpenSupersededError, type DocumentOpenContext } from '../../engine/rv-document-open';
import { beginSceneOpen, SceneStoreOpenOwner, captureWorkspace, restoreWorkspace, reportSceneOpenFailure } from './scene-store-open-owner';
import type { SceneOpenCandidate } from './scene-store-open-lifecycle';
import { sceneSettingsPredecessor } from './rv-scene-settings-predecessor';
import { nativeLifecycleHooks } from '../../project/rv-native-lifecycle-hooks';
import { requireSharedModelExportAllowed } from '../../share/rv-share-store';
import { DocumentNotMemberError } from './document-not-member-error';
export { DocumentNotMemberError } from './document-not-member-error';

/**
 * scene-store — Op-based source of truth for the unified Scene model.
 *
 * Holds:
 *   - the workspace shell (id, name, base, createdAt) of the currently open scene
 *   - workspace settings (catalogUrls, gridSizeMm)
 *   - the scene catalogue, the GLB body persistence and the save/fork/discard
 *     lifecycle
 *   - flags for in-flight loads
 *
 * Since plan-703 Phase 3 it does NOT hold its own op log. The operation log,
 * the undo floor, the redo stack, the single-flight queue, transactions,
 * coalescing, the history cap and dirty derivation all live in one shared
 * {@link RvDocument} (`_doc`, in `'scene'` mode) — the same class the asset
 * editor uses. This store was one of the two places that machinery was
 * maintained separately; that duplication is what plan-703 removes.
 *
 * Editors push ops via `applyOp` (or `beginTransaction` / `endTransaction`
 * for grouped edits) exactly as before — the public API is unchanged, and ops
 * are authored and persisted in the ONE vocabulary (`RvOp`).
 *
 * A few thin backward-compat shims (loadScene, createNewLayout,
 * exportLayoutJSON) remain for callers still on the old API.
 */

import { viewerSceneStores } from '../../rv-viewer-scene-stores';
import type { RVViewer } from '../../rv-viewer';
import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from '../usage-gate';
import { isSameOriginBytes } from '../../engine/rv-script-trust';
import { projectLoadTrustIntent } from '../../project/rv-project-open';
import { sceneOnlineLibraryCopyRefusal } from '../../library/scene-library-copy-policy';
import { debug } from '../../engine/rv-debug'; // TEMP open-perf instrumentation
import type { FlattenSizeEstimate } from '../../engine/rv-glb-flatten';
import type { RVViewerPlugin } from '../../rv-plugin';
import { macrosForEmbed } from '../../editor/rv-macro-store';
import { finishDocumentSave } from '../../editor/rv-finish-document-save';
import { whenDocumentSettled } from '../rv-bind-queue';
import type {
  RvScene, SceneBase, BuiltinSceneEntry,
} from './rv-scene-types';
import {
  baseKeyOf, baseLabelOf, makeDraftScene, scenesEqual,
  RV_SCENE_SCHEMA_VERSION,
} from './rv-scene-types';

/** `glTF` little-endian — the first four bytes of every GLB. */
const GLB_MAGIC = 0x46546c67;
import type { Object3D } from 'three';
import type { PlacedComponent } from '../../../plugins/layout-planner/rv-layout-store';
// `rv-scene-glb-bake` pulls in the GLB chunk codec and the exporter path; it is
// only ever needed when something is actually written, and a write is already
// async. Importing it eagerly put all of that into the graph of every module
// that touches the SceneStore — which showed up as a lazy-panel chunk missing
// its load budget, not as anything resembling a storage bug.
import {
  collectPlacementNodes,
  readCameraStartFromScene,
  readSceneSettingsFromScene,
} from './rv-scene-glb-read';
// Same reasoning as the bake above: `rv-scene-glb-io` reaches the project
// store, the OPFS blob store and the backend contract, and every one of its
// callers here is already async. A static edge would drag all of it into the
// graph of anything that merely imports the SceneStore.
type SceneGlbIo = typeof import('./rv-scene-glb-io');
const sceneGlbIo = (): Promise<SceneGlbIo> => import('./rv-scene-glb-io');
/** A resolved project asset, with the revision of the read (plan-546). */
type ResolvedAssetSource = NonNullable<
  Awaited<ReturnType<ReturnType<typeof getProjectStore>['resolveAssetSource']>>
>;
import {
  type SceneEditsSettings,
  COALESCE_WINDOW_MS, materialise, editsBeyondAuthoredTree,
  sceneSettingsBeforeOps,
  rootComponentsBeforeOps, routeRootComponentField, resolvePlacementOwner, type RootComponentPatch,
} from './rv-scene-edits';
import type { SceneBaseSwitch } from './scene-base-switch';
import type { DraftBaseRef } from './scene-base-store';
import { RvDocument, type RvDocumentCore, type RvHistoryInterceptor } from '../../ops/rv-document';
import {
  runLeaseBlocker, getVariantsSavePayload, isVariantsDirty, markVariantsSaved, type SavePayload,
} from '../rv-run-lease';
import { RvUnifiedExecutor } from '../../ops/rv-unified-executors';
import { componentsInBase, guardSceneComponentOp, opsAfterBaseSwitch, type SceneBaseComponentKeys } from './scene-component-guard';
import { bakeWithRetainedRoot } from './scene-save-base';
import type { RvCompositeOp, RvOp, RvScenePrimitiveOp } from '../../ops/rv-unified-ops';
import { normalizePersistedSceneOps } from '../../ops/rv-unified-ops';
import {
  readScene,
  readActiveId, clearDraft,
  clearSceneDraft,
} from './rv-scene-storage';
import {
  clearDocumentDraft,
  forgetSessionDraftsOf,
  loadDocumentDraft,
  sharedDocumentFrame,
  type RvDraftBytesCache,
  type RvDraftFrameKey,
} from '../../ops/rv-document-drafts';
import {
  decideDocumentRecovery,
  type RvDocumentRecovery,
} from '../../ops/rv-document-recovery';
import { setActiveSceneId } from './rv-scene-mutations';
import { captureSceneCamera, restoreSceneCamera } from '../../viewer/rv-camera-snapshot';
import type { OwedEditorReturn } from './rv-scene-base-switch-op';
import { glbJsonMentions } from '../../persistence/rv-glb-json-probe';
// Runtime-free module (one variable + two setters, type-only imports), so this
// edge does not pull the editor graph into the core bundle.
import {
  sameDocumentBase, sceneDocumentBase, setOpenDocumentBase,
} from '../../editor/active-asset-store';
import type { AssetBase } from '../../editor/rv-asset-document';
// The lock vocabulary only (plan-527, ported for plan-764) — a leaf module, so
// this edge pulls none of the editor document's executor graph into the scene
// store.
import {
  DocumentLockedError,
  documentLockedMessage,
  reportEditorReturnNotTaken,
  type DocumentLockOwner,
  type DocumentLockToken,
} from '../../editor/rv-document-lock';
// NOT a static import: info-overlay-store is a React/@mui surface, and a static
// edge from here would pull @mui/material into the embed library build, which
// plan-326 AP1 guards against ("no React/MUI anywhere in the output"). Loaded
// dynamically at the one call site below and gated on __RV_EMBED__, so Rollup
// drops the whole branch for the embed. In the app the module is already in the
// module cache (App.tsx imports it for its side effects), so the await resolves
// in a microtask and the overlay still paints before the blocking parse.
import { nextOptionParam } from '../../../plugins/models/model-option-plugin';
import { getProjectStore } from '../../project/project-store';
import { documentLink } from '../../project/rv-document-link';
import { documentLinkProjectId } from '../../project/rv-document-link-project';
import { documentsOf } from '../../project/rv-project-documents';
// plan-702 Phase 3 — the resume pair is written by the OPEN FUNNEL, see
// `openDocument`. Storage-only module (localStorage + the shared key), so this
// edge adds no graph the store did not already carry.
import { rememberSession } from '../../project/rv-project-resume-store';
// plan-478 F1 — the recents RING is written by the same funnel, for the same
// reason `rememberSession` is: `?doc=`, Save-as and MCP all open past the
// dashboard. Storage-only module, same as the line above.
import {
  recordRecentForOpen,
  retagRecentDocumentPath,
} from '../../project/rv-project-recents-store';
// plan-513 — the document's last-used mode, written by the same funnel for the
// same reason. IndexedDB, best-effort, never awaited by an open.
import { recordDocumentMode } from '../../project/rv-document-mode-store';
import { allowedModesOf } from '../../project/rv-document-mode';
import {
  isBytesSourceUrl,
  projectAssetRelPath,
  projectAssetUrl,
} from '../../project/rv-project-asset-source';
// plan-716 §2.4 — an old scene id addresses the document it became. Tolerant
// here (never strict): every call below wants "the id to use", not "was this
// migrated".
import {
  resolveDocumentAlias,
  resolveDocumentId,
} from '../../project/rv-doc-alias';
import {
  isWorkspaceDefaultProject,
  openWorkspaceDefaultBackend,
  workspaceDefaultExists,
} from '../../project/rv-workspace-default';
import type { RvDocumentEntry } from '../../project/rv-project-types';
import { connectFolderOf, isSupported as isFileSystemAccessSupported } from '../../engine/rv-local-filesystem';
import { saveStartPos } from '../camera-startpos-store';
import { deriveModelKey } from '../../engine/rv-model-key';
import { isFreshLoad } from '../../engine/rv-fresh-load';
import { isSessionOnly, attachSessionDirtyProbe, noteSessionDocumentReplaced, noteSessionOrigin } from '../../rv-session-policy';
import { structuralDerivedRefusal } from '../../engine/rv-structural-derived';
import {
  currentDraftScope, currentProjectId, documentIdentityOf, documentProjectIdAtLoad, documentProjectIdOf, urlValueForBase,
  freshShell, workspaceShellOf, type WorkspaceShell,
} from './scene-store-document-identity';

// ─── Snapshot ───────────────────────────────────────────────────────────

/**
 * The scene facade's snapshot.
 *
 * The three intrinsics (`dirty`, `busy`, `canUndo`, `canRedo`) come from
 * {@link RvDocumentCore} — derived once in the document layer (plan-710 §2.4).
 * Everything else here is scene-specific and STAYS scene-specific: a
 * materialised `RvScene`, the catalogue and the transient flag have no asset
 * counterpart, and forcing one shape over both was an explicit review finding
 * against an earlier draft of the merge.
 */
export interface SceneSnapshot extends RvDocumentCore {
  saved: RvScene | null;
  /** Always-present derived view of the current workspace. Includes the
   *  current op log; structurally compared against `saved` for dirty. */
  draft: RvScene | null;
  isDraft: boolean;
  /** Op-log dirty OR {@link draftBacked}: what the card, the exit guard and "Discard changes" read. */
  dirty: boolean;
  /**
   * The open document was resumed from its autosave draft, i.e. it carries
   * local changes that are not in its file — even with an empty op log.
   */
  draftBacked: boolean;
  /** Read-only built-in SOURCES, mirrored from `viewer.availableModels`. */
  builtins: BuiltinSceneEntry[];
  /**
   * The open workspace holds foreign content and persists nothing (plan-386
   * §2.5). Exposed so the UI can say so, and so a regression that leaves the
   * flag standing is visible rather than silent (R6).
   */
  transient: boolean;
  /** Tooltip text "Undo: <action>" / "Redo: <action>"; null when disabled. */
  undoLabel: string | null;
  redoLabel: string | null;
}

/**
 * What a planner save actually did (plan-710 F5).
 *
 * `save()` used to answer `void`, which meant its two silent outcomes — the
 * clean no-op and the §2.2.1-1 discard when the save target moved mid-write —
 * were indistinguishable from success to everyone above it. The card therefore
 * said "saved" for a save that adopted nothing. Nothing about the PROTECTION
 * changed here: the `workspaceAtStart` identity guard already made that
 * decision, it simply had no way to report it.
 */
export type SceneSaveVerdict = 'saved' | 'no-op' | 'target-changed';

/**
 * What {@link SceneStore.unloadForProjectSwitch} did. `previousDoc` is the
 * document id that was open (null for a built-in, a scratch or nothing).
 */
export interface ProjectSwitchUnloadOutcome {
  unloaded: boolean;
  previousDoc: string | null;
  /** Why nothing was unloaded; absent when `unloaded` is true. */
  reason?: 'nothing-loaded' | 'editor-projection' | 'replacing' | 'editor-open' | 'no-scene-store';
}

/**
 * The living document, handed to another projection (plan-711 §2.2).
 *
 * Everything the borrowing side needs and nothing it could look up: the
 * instance, the identity it was matched on, the display name, the bytes of the
 * current scene state, and the way back. See
 * {@link SceneStore.beginProjectionHandover}.
 */
export interface RvSceneProjectionHandover {
  /** The one living document. Shared for the duration, never copied. */
  document: RvDocument;
  /** History at entry, including any unsaved edits already made in the planner. */
  entryChangeSeq?: number;
  /** `{kind:'document'|'builtinModel', …}` — what the caller matched with `sameDocumentBase`. */
  base: AssetBase;
  name: string;
  /** The scene model's URL; the projection loads its bake under it (plan-2343). */
  modelUrl?: string | null;
  /** The scene as bytes: base + the materialised scene overlay. Null if it cannot be baked. */
  bakeBytes(): Promise<Uint8Array | null>;
  /**
   * Which prefix of the shared log this store's bytes hold (plan-711 §2.4).
   *
   * Read at write time by the ops-draft writer, never cached by it: the stamp
   * is a fact about storage, and storage keeps moving.
   */
  bytesCache(): RvDraftBytesCache | null;
  /**
   * How the store obtains the tree this projection is authoring, as bytes.
   *
   * A save can arrive WHILE the document is on loan — the editor's Save button,
   * Ctrl+S and the MCP save tool all route a bound document to the scene writer.
   * The store's own base bytes are then the wrong source: they predate every
   * asset-lineage op of the session, and `materialise` has no vocabulary for
   * those (see {@link release}). The borrowing side is the only layer that can
   * export the tree, so it registers the exporter here and the store asks for it
   * at save time. Null when the tree cannot be exported right now.
   */
  setAuthoredSource(source: (() => Promise<ArrayBuffer | null>) | null, flushDraft?: () => Promise<void>): void;
  /**
   * plan-2624 (A7, B1): record `bytes` as the "Return from editor" marker while
   * the binding still holds. Null = recorded, the binder may {@link release};
   * else the reason — nothing changed, the binder keeps the binding.
   */
  returnAuthored?(bytes: ArrayBuffer): Promise<string | null>;
  /**
   * Give the document back. With `authoredBytes` they become the base as the
   * "Return from editor" marker (plan-2624), and the binding is released only
   * once the document recorded it; a refusal keeps them as the owed return.
   * `exportFailed` (the reason): there are no bytes, the document stays locked.
   */
  release(opts?: { authoredBytes?: ArrayBuffer; exportFailed?: string }): void;
}

// ─── Save settings into model ───────────────────────────────────────────

/** Result of {@link SceneStore.saveSettingsIntoModel}. Every failure carries its reason. */
export type SaveSettingsIntoModelOutcome =
  | {
      kind: 'saved';
      /** The name actually used — may carry a `_1` suffix after a collision. */
      fileName: string;
      relPath: string;
      /** glTF nodes that received at least one field. */
      nodes: number;
      /** Individual fields written or deleted. */
      fields: number;
      /** A now-invalid signature was dropped — the written file is unsigned. */
      signatureDropped: boolean;
    }
  /** The scene has no property overrides; the file would be an exact copy. */
  | { kind: 'nothing-to-save' }
  /** Edits that cannot live in node extras — listed for the user. */
  | { kind: 'structural-ops'; details: string[] }
  /** An empty base has no model file to write into. */
  | { kind: 'no-model-base' }
  | { kind: 'no-writable-project'; reason: string }
  /** A folder project on a browser without File System Access. */
  | { kind: 'unsupported' }
  /** The user switched scenes mid-write; the file exists but was not adopted. */
  | { kind: 'scene-changed'; fileName: string; relPath: string }
  | { kind: 'error'; message: string };

// ─── Internal state ─────────────────────────────────────────────────────

const DRAFT_AUTOSAVE_DEBOUNCE_MS = 2000;
const DEFAULT_SETTINGS: SceneEditsSettings = { catalogUrls: [], gridSizeMm: 500 };

export interface TransactionToken { readonly _depth: number }

/**
 * Where a save writes (plan-716 §2.5).
 *
 * `plannedName` is the discriminant, not a decoration: when it is present the
 * document does not exist yet, so the write is create-only and the manifest row
 * is added after the bytes land. When it is absent the document is there and the
 * write carries the revision this session last saw.
 */
interface SaveTarget {
  entryId: string;
  relPath: string;
  plannedName?: string;
}

/** Everything `openTransient()` puts back when a foreign load fails (§2.5, F19). */
interface WorkspaceSnapshotState {
  documentOpenIntent: 'explicit' | 'resume';
  workspace: WorkspaceShell | null;
  settings: SceneEditsSettings;
  rootComponentBase: RootComponentPatch;
  baseComponentKeys: SceneBaseComponentKeys | null;
  baselineOps: RvOp[];
  ops: RvOp[];
  redoStack: RvOp[];
  saved: RvScene | null;
}

/// ─── Store ──────────────────────────────────────────────────────────────

export type DocumentExperimentSyncHook = (viewer: RVViewer, docId: string, action: 'open' | 'save', valid: () => boolean) => Promise<void>;
let documentExperimentSyncHook: DocumentExperimentSyncHook | null = null;
const experimentSyncStores = new Set<SceneStore>();
export async function setDocumentExperimentSyncHook(hook: DocumentExperimentSyncHook | null): Promise<void> {
 documentExperimentSyncHook = hook;
 if (hook) await Promise.all([...experimentSyncStores].map(store => store.syncOpenDocumentExperiments()));
}

/**
 * The PLANNER's session on a document — not a document kind (plan-777 #6).
 *
 * There is one kind of document (plan-716): one GLB, one `project.json` row.
 * This store is what the planner holds while one is open: the op log against
 * the document's base bytes, the draft slots, the save that bakes them, and the
 * identity it publishes. Its twin is `AssetDocument`, the EDITOR's session on
 * a document. The class name is historical and kept on purpose; "Scene" here
 * is the 3D scene the planner shows, never a second kind of file.
 */
export class SceneStore {
  private readonly _viewer: RVViewer;

  // Workspace
  /**
   * Which behaviour layer over {@link RvDocument} this is (plan-710 F5) —
   * `'planner'`. An `AssetDocument` carries no tag and is the editor's side; the
   * same pair is spelled `'planner'`/`'editor'` in `SaveSubject` (plan-777 F8 —
   * it was `'scene'`/`'asset'`, which named two document kinds that do not exist).
   *
   * The discriminant `saveDocument()` routes on. A field rather than an
   * `instanceof`: the one save path lives in `core/editor` and must not import
   * this module back, and a compile-time tag beats duck-typing a method name.
   */
  readonly lineage = 'planner';

  private _workspace: WorkspaceShell | null = null;
  private _settings: SceneEditsSettings = { ...DEFAULT_SETTINGS };
  private _rootComponentBase: RootComponentPatch = {};
  private _saved: RvScene | null = null;
  /**
   * The open DOCUMENT was resumed from its draft slot (`draft/<documentId>`),
   * so what is on screen holds changes its file does not. The resume bakes
   * those changes into the base and installs an EMPTY op log, which left the
   * document clean by every op-based measure: no "Unsaved", no exit guard, no
   * "Discard changes" — and on a read-only project a draft that can never be
   * saved came back silently on every open. Folded into `snapshot.dirty`;
   * cleared by the next open and by a save that writes the file.
   */
  private _draftBacked = false;

  /**
   * The ONE op-log document (plan-703 Phase 1/3), in `'scene'` mode.
   *
   * This store used to carry its own copy of the queue, transactions,
   * coalescing, undo/redo stacks, history cap and baseline realignment — the
   * same machinery `AssetDocument` carried a second time. All of it is now here,
   * once. What stays in this class is what is genuinely scene-specific: the
   * workspace shell, the scene catalogue, the GLB body persistence, the settings
   * block and the save/fork/discard lifecycle.
   *
   * Ops are authored, applied and PERSISTED in the ONE vocabulary since
   * plan-710. Nothing is converted at this boundary any more; a log written
   * BEFORE the merge is renamed once, where it enters the session
   * (`normalizePersistedSceneOps` in `_installOps`).
   */
  private readonly _doc: RvDocument;
  private _baseSwitch: SceneBaseSwitch | null = null;
  /** plan-2492: the stored base a RESUMED delta draft stands on — the root of the log (`scene-base-store.ts`). */
  private _deltaRoot: DraftBaseRef | null = null;

  // Sources (plan-716 Phase 6 — the scene CATALOGUE that used to sit here is
  // gone; both of these are read-only origins, not owned artefacts).
  private _builtins: BuiltinSceneEntry[] = [];

  // UI state flags
  private _busy = false;
  private _loading = false;
  private readonly _openOwner = new SceneStoreOpenOwner<WorkspaceSnapshotState>();

  // Debounced draft autosave timer
  private _draftAutosaveTimer: number | null = null;

  /**
   * A projection of THIS document is active somewhere else (plan-711 R2-Q1).
   *
   * Set for as long as the editor holds the shared `RvDocument` — see
   * {@link beginProjectionHandover}. While it is set the body autosave is
   * SUSPENDED, because `_writeBody` bakes `materialise(this._ops)` against
   * `viewer.registry` and the base bytes, and in the editor projection both are
   * wrong at once: the registry belongs to the authored tree, and `materialise`
   * drops all eleven asset-lineage kinds without a word (plan-711 Spike (b)).
   * A write from here would therefore not merely read the wrong tree — it would
   * persist a body with the editor's half silently missing.
   */
  private _projectionSuspended = false;
  /** What {@link beginProjectionHandover} bound — checked on the way back. */
  private _handoverBase: AssetBase | null = null;
  /**
   * The borrowing projection's tree, as bytes, on demand.
   *
   * Registered through the handover and valid for exactly as long as the
   * suspension: it is what {@link _bakeAuthoredTree} saves from, because during
   * a binding the authored tree — not this store's base bytes — is the document.
   */
  private _authoredSource: (() => Promise<ArrayBuffer | null>) | null = null;
  /** The borrowing editor owns its stack frame, including any in-flight autosave. */
  private _flushEditorDraft?: () => Promise<void>;
  /**
   * A change arrived while suspended and still owes a write.
   *
   * Keeps `hasUnpersistedWork()` truthful for the whole suspension (R2-Q1): the
   * work is real and unwritten, and answering "nothing outstanding" would open
   * a tab-close window that did not exist before the binding.
   */
  private _projectionDeferredWrite = false;
  /**
   * plan-2624 (R2): the return from the editor this document has not taken yet.
   * State only, set BEFORE the base-switch module is asked, so the lock stands
   * even when that module cannot be loaded; `SceneBaseSwitch.settleReturn` acts on it.
   */
  private _returnOwed: OwedEditorReturn | null = null;
  /** The last autosave, if it succeeded: its slot, the revision it wrote, the document's `changeSeq` it started on. */
  private _draftWritten: { slot: string; revision: string; seq: number } | null = null;
  /**
   * What this store's last successful body write holds of the op log
   * (plan-711 §2.4).
   *
   * The scene's baked bytes are the DERIVED projection of the shared log, and
   * this is the stamp that says which prefix of it they contain. It travels
   * with the handover so the ops-draft writer can put it into every record,
   * which is what later lets {@link decideDocumentRecovery} tell a usable cache
   * from bytes that have moved on — instead of the recovery having to guess how
   * much of the log the bytes already show.
   */
  private _bytesCache: RvDraftBytesCache | null = null;
  /**
   * A frame draft for the SHARED document may exist (plan-711 §2.4).
   *
   * Set when a binding starts, because that is when the other projection begins
   * writing one. It is cleared — and so is the record — the moment this
   * document is clean again, which is the only way that record can be dropped
   * at all: the writer is the editor facade, and by then it is gone.
   */
  private _sharedFrameMayExist = false;

  // ── GLB persistence (plan-397 phase 6) ────────────────────────────────
  //
  // The answer to "a debounced write cannot re-fetch 35 MB every two seconds".
  //
  // `_saveSettingsIntoModel` re-fetches its source on purpose and says why:
  // holding a 35 MB buffer for the lifetime of every model is the
  // double-buffering that produced blank scenes on mobile. That reasoning is
  // about *every model*; this buffer is one, for the scene that is open and
  // being edited, and it is fetched lazily — a session that never edits never
  // pays for it. Re-fetching per autosave was the alternative and is plainly
  // worse: the same megabytes over the wire every two seconds.
  //
  // Keyed by what it was read from, so a workspace switch cannot silently bake
  // the new scene's edits onto the old scene's bytes.
  private _baseBytes: { key: string; bytes: ArrayBuffer } | null = null;
  /** Immutable source membership survives byte eviction and saves with the same log. */
  private _baseComponentKeys: SceneBaseComponentKeys | null = null;
  /** Object URL of the body currently handed to the viewer; revoked on switch. */
  private _bodyObjectUrl: string | null = null;
  /** Owner of the object URL a non-self-contained project asset needed (§2.5). */
  private _assetSourceRelease: (() => void) | null = null;
  /**
   * Revision of each body slot as this session last saw it — the
   * compare-and-swap baseline, **per slot** (plan-709 §2.2.1-2).
   *
   * It used to be one field for two slots, and that was a latent bug rather
   * than a simplification: `_commitBody` wrote the revision of the COMMITTED
   * body (`<id>`) into it, and the very next autosave handed that value to the
   * DRAFT slot (`draft/<id>`) as its precondition. The draft slot holds
   * something else — usually nothing at all right after a save — so the
   * compare failed, the autosave read it as "another tab wrote this", and it
   * stood down and told the user so. A map keyed by slot removes the confusion
   * by construction: two slots, two baselines, one meaning.
   */
  private readonly _slotRevisions = new Map<string, string>();
  /**
   * The document's FILE is being replaced from outside (plan-527, ported for
   * plan-764 — `rv-document-replace`) — see {@link tryLockForReplace}.
   *
   * The scene lineage's counterpart of `AssetDocument`'s `'replace'` lock, with
   * the same token shape and the same `DocumentLockedError`: while it is held,
   * every mutation entry of this store (edit, undo, redo, save, save as,
   * discard, settings-into-model, stale-draft restore) is refused, because
   * whatever it did would land on the version that is about to be swapped for
   * the new bytes.
   *
   * `documentId` is the document that was open when the lock was taken (LOP
   * #180): {@link reloadOpenDocumentForReplace} reloads only that one.
   */
  private _replaceLock: {
    token: symbol;
    generation: number;
    startedAt: number;
    documentId: string | null;
  } | null = null;
  /** Monotonic, never reset — a stale token can never release a later lock. */
  private _replaceGeneration = 0;
  /**
   * The autosave write currently running, so a Restore can wait for it rather
   * than swap a slot a write is about to move (plan-546 AC 14).
   */
  private _autosaveInFlight: Promise<void> | null = null;

  // Lazy-hydration pre-fetch (installed by ProjectStore; null when no project)
  private _hydrator: ((id: string) => Promise<boolean>) | null = null;

  // React subscribers
  private _listeners = new Set<() => void>();
  private _snapshot: SceneSnapshot;

  constructor(viewer: RVViewer) {
    this._viewer = viewer;
    experimentSyncStores.add(this);
    this._doc = new RvDocument({
      id: 'scene',
      name: '',
      mode: 'scene',
      executor: new RvUnifiedExecutor(viewer, 'scene'),
      // `_afterOpsChanged` used to be called by hand from five places; this is
      // that one hook, and it fires at exactly the same cadence — once per
      // committed change, never inside a transaction or a rollback.
      onChanged: () => { this._afterOpsChanged(); },
      // Ops queued just before a load are stale by the time they run — and so
      // are ops that slipped onto the queue while the document's file was being
      // replaced from outside (plan-527): the entry points refuse those loudly,
      // this is the floor for anything that reached `document` directly.
      canApply: () => !this._loading && this._replaceLock === null,
      // plan-710 F7 — the scene's half of the page unload guard's question.
      // The timer IS the answer here: a scheduled bake that has not run is the
      // only way a non-transient scene loses work to a reload — plus, since
      // plan-711, a change made while the autosave was suspended for an editor
      // projection, which is the same statement about a timer that was never
      // allowed to be armed.
      hasUnpersistedWork: () => this._draftAutosaveTimer !== null || this._projectionDeferredWrite,
      // plan-2599: every op the document records is stamped with the placement that owns it.
      placementOwnerOf: (op) => resolvePlacementOwner(op, viewer.registry),
    });
    const locate = (path: string) => viewer.registry?.getNode(path) ?? null;
    this._doc.addOpGuard(op => guardSceneComponentOp(op, {
      viewer, registry: viewer.registry, locate, ops: this._ops, mode: this._doc.mode,
      baseSwitch: this._baseSwitch, baseComponentKeys: this._baseComponentKeys,
    }));
    this._doc.addHistoryGuard((op) => structuralDerivedRefusal(op, locate) === null);
    this._refreshBuiltins();
    this._snapshot = this._buildSnapshot();
    viewerSceneStores.set(viewer, this);
    // plan-2852 P1b A: the session-only unload guard asks this document "differs from the clean point?",
    // and a successful download re-bases the clean point (undo back to it warns no more).
    this._releaseSessionProbe = attachSessionDirtyProbe(
      () => this._workspace !== null && this._doc.dirty,
      () => { if (this._workspace) this._doc.markSaved(); },
    );
  }

  private _releaseSessionProbe: (() => void) | null = null;

  /**
   * The unified document behind this store.
   *
   * Exposed for the document stack (plan-703 Phase 4) and the unified draft
   * layer, which speak `RvOp`. Op AUTHORING still goes through this class.
   */
  get document(): RvDocument { return this._doc; }

  /** plan-2492: the base-switch markers of the log ("integrate reference"); loaded with the first use. */
  async baseSwitch(): Promise<SceneBaseSwitch> {
    const { sceneBaseSwitchFor } = await import('./scene-base-switch');
    return sceneBaseSwitchFor(this._viewer, this, sceneGlbIo);
  }

  /**
   * The living document, for the editor's draft filter (plan-616 §2.4).
   *
   * A plain READ, and that is why it exists beside
   * {@link beginProjectionHandover}: the handover suspends this store's
   * autosave and arms the shared-frame cleanup, so it may only run once the
   * editor has decided to bind — while this is asked BEFORE that decision, to
   * learn which draft records a bound editor of this document wrote in this
   * session. Always the same object as {@link document}; named for the
   * question it answers.
   */
  livingDocument(): RvDocument | null { return this._doc; }

  /** The op log — what gets persisted into `RvScene`. */
  private get _ops(): readonly RvOp[] { return this._doc.ops; }

  /**
   * Install a whole op log without replaying it.
   *
   * Every open path does this: the viewer has already been handed the resolved
   * scene, so the ops are ALREADY reflected in what is on screen. Replaying them
   * would apply each a second time.
   */
  private _installOps(ops: readonly RvOp[], baseline: readonly RvOp[]): void {
    // The document OBJECT survives every open (it is readonly here), but the
    // history it held does not: what a bound editor wrote before this point is
    // no longer on screen, so its drafts are crash drafts again and must be
    // offered back (plan-616 F4, the "scene rebuilt" case).
    forgetSessionDraftsOf(this._doc);
    this._doc.restoreHistory({
      ops: normalizePersistedSceneOps(ops),
      redoOps: [],
      baselineIds: baseline.map((o) => o.id),
      baselineFloor: baseline.length,
      metaDirty: false,
    });
    // Not during a load: a failed one puts the previous log back (`_restoreWorkspace`),
    // and its markers need their bytes. A load that succeeds settles the cache itself.
    if (!this._loading) this._baseSwitch?.reconcile();
  }

  // ─── React useSyncExternalStore API ─────────────────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  };

  getSnapshot = (): SceneSnapshot => this._snapshot;

  // ─── External notifications ─────────────────────────────────────────

  refreshGlbList(): void {
    this._refreshBuiltins();
    this._notify();
  }

  /** A lazy document extension changed state that contributes to this snapshot. */
  refreshExternalState(): void { this._notify(); }

  /**
   * Boot path: a GLB was loaded directly via loadModelWithProgress (e.g.
   * `?model=` URL) without going through SceneStore. Synthesise a fresh
   * draft on top of that base so the Scene panel highlights the right row.
   *
   * No-op while an `openScene` / `openBuiltin` / `newEmpty` is in flight —
   * those paths already set up the workspace correctly *before* awaiting
   * `viewer.loadScene`, and the inner `loadModelWithProgress` call would
   * otherwise stomp it. In particular for `newEmpty`, the synthesized empty
   * GLB is a `blob:` URL with a random UUID — markGlbActive would clobber
   * the workspace name with that UUID. (`?model=`/`?scene=builtin:` URL
   * routing also reaches loadModel, but at that point `_loading` is true
   * for the whole openBuiltin call.)
   */
  markGlbActive(url: string, label: string, opts: { transient?: boolean } = {}): void {
    if (this._loading) return;
    const base: SceneBase = { kind: 'builtin', url, label };
    if (this._workspace?.base.kind === 'builtin' && this._workspace.base.url === url
      && this.isTransient() === (opts.transient === true)) return;
    this._cancelAutosave();
    this._baseBytes = null;
    const source = this._viewer.lastLoadResult?.sourceGlb;
    this._baseComponentKeys = source ? componentsInBase(source) : null;
    this._documentOpenState.intent = 'explicit';
    this._workspace = freshShell(base, label);
    if (opts.transient) this._workspace.transient = true;
    this._settings = { ...DEFAULT_SETTINGS };
    this._rootComponentBase = {};
    this._installOps([], []);
    this._saved = null;
    this._draftBacked = false;
    this._viewer.currentScene = this._buildDraft();
    setOpenDocumentBase(isBytesSourceUrl(url) ? null : { kind: 'builtinModel', url, name: label });
    if (!opts.transient) setActiveSceneId(null);
    this._notify();
  }

  // ─── Sources ────────────────────────────────────────────────────────
  //
  // Nothing is left here after plan-731. plan-716 Phase 6 had already removed
  // `listScenes()` (the `rv-scenes-index` catalogue) and `listBuiltins()`; what
  // it kept was `listPublished()`, on the argument that "a SOURCE is still a
  // concept: opening one persists nothing and saving it materialises a
  // document".
  //
  // That sentence was true about the BEHAVIOUR and wrong about the LIST. The
  // behaviour is a property of a row (`tier: 'bundled'` — read-only, saving
  // forks), not a reason for a second catalogue with a second id space beside
  // `documents[]`. plan-731 removed the list and kept the behaviour: an example
  // is a document row, opened by `openDocument()` like every other one.

  // ─── Workspace lifecycle ────────────────────────────────────────────

  /**
   * Install a pre-fetch hook consulted when a scene body is missing from the
   * cache. Set by `ProjectStore` so a lazily-hydrated project scene can be
   * pulled off disk on demand; null restores the plain cache-only behaviour.
   */
  setSceneHydrator(fn: ((id: string) => Promise<boolean>) | null): void {
    this._hydrator = fn;
  }

  /**
   * Ensure a scene body is present in the cache, pulling it through the
   * hydrator if one is installed. Returns false when it cannot be produced.
   */
  async ensureSceneHydrated(id: string): Promise<boolean> {
    if (readScene(id)) return true;
    if (!this._hydrator) return false;
    try {
      return await this._hydrator(id);
    } catch {
      return false;
    }
  }

  // ─── The one open verb (plan-716 §2.5, F5) ──────────────────────────

  private readonly _documentOpenState: { intent: 'explicit' | 'resume' } = { intent: 'resume' };

  /** Intent of the document on screen, independent of the selected workspace mode. */
  documentOpenIntent(): 'explicit' | 'resume' { return this._documentOpenState.intent; }

  /**
   * Open a GLB DOCUMENT by its manifest row id. **The** open path.
   *
   * Every owned artefact is one of these since plan-716: what used to be a
   * "scene" (catalogue row + id-keyed OPFS body) and what used to be a "project
   * document" (manifest row + file) are the same thing, so they are opened by
   * the same verb and saved by the same one. {@link openScene} and the
   * `rvproject:` half of {@link openBuiltin} are thin forwards onto this;
   * {@link openTransient} deliberately is NOT (a source is not a document, see
   * there).
   *
   * Alias-tolerant on the way in: an id that was a `scn_` before the §2.3
   * migration resolves through the permanent map, so a bookmark, a restored
   * pointer and an MCP call all reach the same row.
   *
   * What it does that the forwarded paths could not:
   *
   *  - binds the workspace to the row (`documentId` + `documentPath`) BEFORE the
   *    load, so the draft slot probed by `_resolveLoad` is `draft/<documentId>`
   *    — the exact string the migration renamed the old Form-C slot to (§2.3e);
   *  - normalises the address bar to `?doc=<documentId>`;
   *  - publishes the cross-mode identity, so a mode switch binds the living
   *    document instead of reopening the file (plan-711 F1);
   *  - records the project's resume pair, so the NEXT boot on a bare URL comes
   *    back here instead of the demo model (plan-702 Phase 3, see below).
   */
  async openDocument(
    documentId: string,
    opts: {
      name?: string;
      updateUrl?: boolean;
      intent?: 'explicit' | 'resume';
      /**
       * plan-513 F5 — the caller has already decided the mode this open ends
       * in and activates it itself, so the row's declared mode is NOT applied
       * here. Opt-in: every caller that does not set it (MCP, the CONNECT
       * embed, the boot's other branches) keeps `_applyMode` exactly
       * as before.
       */
      modeDecidedByCaller?: boolean;
      startLayoutEditorExplicit?: boolean;
      openContext?: DocumentOpenContext;
      /**
       * plan-776 #20 — a BACKGROUND open (Regenerate thumbnails): the document
       * is loaded exactly as every open loads it (same funnel, placements
       * materialised), but it leaves no trace of a user open — no address-bar
       * change, no row mode applied, no resume pair, no recents entry. The run
       * opens every document of a project and re-opens the previous one at the
       * end; without this the recents ring would list the whole project.
       */
      background?: boolean;
      /** Re-open of the document already on screen (editor exit): no new logical open, a pending mode switch survives. */
      preserveDocumentOpen?: boolean;
    } = {},
  ): Promise<void> {
    let failureName = opts.name ?? this._documentRow(documentId)?.name ?? documentId;
    const openContext = documentOpenContext(failureName, opts.openContext, opts.preserveDocumentOpen);
    let preflightPassed = false;
    try {
      const { assertProjectFolderAvailable } = await import('../../project/rv-project-folder-error');
      await assertProjectFolderAvailable(getProjectStore().getBackend());
      // The project the row is read from, captured with the row: a switch during
      // the awaits below must not re-label this document as the arriving
      // project's (B1, stability test 2026-12-09).
      assertOwns(openContext);
      preflightPassed = true;
      beginSceneOpen(this._viewer, failureName, opts.openContext, openContext);
      opts = { ...opts, openContext };
      const rowProjectId = currentProjectId();
      const row = await this._documentRowOrAdopt(documentId);
      assertOwns(openContext);
      if (!row) throw new DocumentNotMemberError(documentId);
      if (!opts.modeDecidedByCaller && row.mode === 'editor') this._viewer.startLayoutEditorExplicit = true;
      const name = opts.name?.trim() || row.name || row.id;
      failureName = name;
      const base: SceneBase = { kind: 'builtin', url: projectAssetUrl(row.path), label: name };
      await this._loadIntoWorkspace(makeDraftScene(base, name), null, {
        document: { id: row.id, path: row.path, projectId: rowProjectId },
        intent: opts.intent, openContext, preserveDocumentOpen: opts.preserveDocumentOpen,
      });
      assertOwns(openContext);
      if (!opts.background && !opts.preserveDocumentOpen && this._workspace?.documentId === row.id
        && (!opts.openContext || opts.openContext.openId === this._viewer.documentOpenId)) {
        this._documentOpenState.intent = opts.intent ?? 'explicit';
      }
      if (this.isTransient()) {
        // A foreign project's source is not a local document/resume target.
        this._notify();
        return;
      }
      if (opts.background || opts.preserveDocumentOpen) {
        this._publishDocumentIdentity();
        this._notify();
        return;
      }
      if (opts.updateUrl !== false) updateUrlDocumentParam(row.id);
      // The row's preferred workspace mode (plan-731 2e). It used to be a property
      // of a catalogue ENTRY and was applied by `openPublishedExample`; it is a
      // property of the manifest ROW now, so it is applied here — the one place
      // every document is opened. Absent on all but the demo's example rows, and a
      // no-op when absent, so nothing else changes behaviour.
      //
      // The row's mode RESTRICTION (`documents[].modes`) was installed by the
      // load's first `_notify` (see `_syncModeRestriction`); here the workspace
      // leaves a mode the document forbids, for the default (`mode`) or the first
      // allowed one. This also protects direct boot callers before they switch.
      if (!opts.modeDecidedByCaller) {
        this._applyMode(typeof row.mode === 'string' ? row.mode : undefined);
      }
      // Awaited before recording recents, including opens whose caller decides the mode.
      await this._enforceModeRestriction();
      assertOwns(openContext);
      // AFTER the load, never inside it: `_loadIntoWorkspace`'s own
      // `setOpenDocumentBase` block is a pinned characterisation surface
      // (plan-716 §9.3) and Phase 4 owns the decision to rewrite it. This is the
      // documented upgrade-only write instead — it can only ADD an identity the
      // funnel could not express, never clear one.
      this._publishDocumentIdentity();
      // The project's resume point, written HERE and not at the call sites
      // (plan-702 Phase 3). Every opening way — the dashboard, `openScene`,
      // `openBuiltin(rvproject:)`, `newEmpty`, the `?doc=` route, the boot resume,
      // the MCP openers — comes through this method, so the pair exists for all of
      // them without any caller having to remember it. Instrumenting the call
      // sites instead is exactly what produced the bug this fixes: two of them had
      // the write, the funnel had none, and Save / `?doc=` / MCP therefore left the
      // pair empty and every bare-URL reload fell back to the demo model.
      //
      // The mode comes from the viewer the store already holds; no new dependency
      // is created for it. An open is never transient here — `openDocument` calls
      // `_loadIntoWorkspace` WITHOUT `transient`, and the transient opener
      // (`openTransient`) deliberately does not forward onto this verb (§2.5: a
      // source is not a document). So the rule
      // `_loadIntoWorkspace` applies to the active-scene pointer — foreign content
      // leaves no trace — holds here by construction rather than by a guard.
      // `modes?.` although the type says it is always there: a resume hint is
      // "never a precondition for a working viewer" (`rv-project-resume-store`),
      // and reading one must not be the thing that fails an open. A viewer built
      // without a mode manager — an embedding, a harness — records a pair without
      // a mode, which `rememberedSessionOf` treats as valid and the boot completes
      // from the globally persisted mode.
      rememberSession(
        getProjectStore().getProject()?.id,
        row.id,
        this._viewer.modes?.activeMode ?? null,
      );
      // The cross-project ring (plan-478 F1), beside the per-project slot and for
      // the same reason. The two are NOT the same thing: the slot answers "where
      // was I in THIS project" and is overwritten on every document change, the
      // ring answers "what have I been working on lately" across all of them.
      //
      // Deliberately AFTER `_applyMode`: that call may have activated the row's
      // declared mode, and the mode a recording carries must be the one the
      // document is actually used in. It still sets no mode itself (plan-703
      // decision 24) — it only reads the live one, or the intent of the open
      // that is running (`withOpenIntentMode`).
      await this._syncDocumentExperiments(row.id, 'open', openContext);
      assertOwns(openContext);
      this._recordRecentDocument(row.id, name, row.path);
      this._notify();
    } catch (error) { await reportSceneOpenFailure(this, openContext, failureName, error, false, !preflightPassed); throw error; }
  }

  /**
   * Put the document that is open RIGHT NOW at the head of the recents ring.
   *
   * One private helper for the three moments a document identity is taken on:
   * an open ({@link openDocument}), a Save-as, and the first save of a draft
   * that places a new document. The last two never pass the open funnel — no
   * load happens, the workspace simply becomes a different document — and
   * without them the ring would list the file the user saved AWAY from
   * (plan-478 R3-6). An ordinary in-place save changes no identity and is
   * deliberately not recorded.
   *
   * Never throws, never blocks: the store's own guards live inside
   * `recordRecentForOpen` (kiosk lock, missing project, unwritable storage).
   */
  private _recordRecentDocument(
    documentId: string,
    documentName: string,
    /**
     * The project-relative path of that document (plan-482 F3). Passed IN from
     * each of the three sites rather than looked up here: all three already
     * hold it (`row.path`, `target.relPath`, `created.relPath` — the very
     * strings they hand to `projectAssetUrl`/`writeDocument`), and a lookup
     * fallback would be a silent second source that only ever fires when a
     * future fourth site forgets the path. Better the type breaks there.
     */
    documentPath: string,
  ): void {
    const project = getProjectStore().getProject();
    const backend = getProjectStore().getBackend()?.kind ?? null;
    recordRecentForOpen({
      projectId: project?.id,
      // The verb that brings this project back — see `openProjectById`. A
      // browser project cannot be reopened through the folder verb at all, so
      // the backend travels IN the entry rather than being guessed at click
      // time.
      //
      // Read off the LIVE backend, not off `getSnapshot()`: the snapshot is
      // recomputed on the store's own `_notify`, and this runs inside an open
      // that has not notified yet — a snapshot read here answers with the
      // backend of the previous project, or with none at all on the first one.
      backend,
      documentId,
      documentName,
      documentPath,
      projectName: project?.name ?? project?.id ?? '',
      sourceKey: getProjectStore().getSourceKey?.() ?? null,
      activeMode: this._viewer.modes?.activeMode ?? null,
      lockedMode: this._viewer.modes?.lockedMode ?? null,
    });
    // The second sink (plan-513 F1/F3): the document's own last mode, with the
    // ring's mode rule. Unlike the ring it has no size limit, and it is the ONE
    // place a mode is read back from. A demo project records nothing and loses
    // what it had; a kiosk records nothing. Fired, never awaited — the store
    // decides synchronously and only writes asynchronously.
    void recordDocumentMode({
      projectId: project?.id,
      backend,
      documentId,
      activeMode: this._viewer.modes?.activeMode ?? null,
      lockedMode: this._viewer.modes?.lockedMode ?? null,
      isDemo: project?.kind === 'demo',
    });
  }

  /**
   * The manifest row id of the open document, or null.
   *
   * Exposed for the recents mode tracking (plan-478 R3-5), which has to answer
   * "which document is a `mode-changed` about" without a React snapshot — the
   * event fires during boot, long before the HMI is mounted.
   */
  get openDocumentId(): string | null {
    return this._workspace?.documentId ?? null;
  }

  /**
   * The manifest row `idOrScn` names, or null.
   *
   * One lookup for all four call sites (open, the save-target resolution, the
   * `openScene` forward, the `openBuiltin` forward) so the alias tolerance
   * cannot be applied in three places and forgotten in the fourth.
   */
  /**
   * Adopt a rename the MANIFEST already records for the open document.
   *
   * {@link rename} does this inline for the rename it performs itself, but it is
   * not the only route: the dashboard tree's F2 (`applyTreeMove`, and the detail
   * pane's inline title edit through it) writes the row and rescans, which moves
   * the tree row and the card and leaves everything reading the LIVING document
   * — the hero card and the hierarchy card — on the old title until the next
   * reload (field finding 2026-09-01, the same symptom as 2026-08-26 on the
   * other route).
   *
   * Silent and idempotent: the file and the row are already written, so this
   * adopts a completed rename rather than authoring one, and a call with nothing
   * to adopt does nothing at all.
   */
  adoptDocumentRename(): void {
    const ws = this._workspace;
    if (!ws?.documentId || ws.documentProjectId !== currentProjectId()) return;
    const row = this._documentRow(ws.documentId);
    if (!row) return;
    const name = row.name || ws.name;
    if (name === ws.name && row.path === ws.documentPath) return;

    let next: WorkspaceShell = { ...ws, name, documentPath: row.path };
    if (ws.documentPath && ws.documentPath !== row.path) this._moveDocumentRevision(ws.documentPath, row.path);
    // A moved file is a new address for the same bytes — re-point the base the
    // way `rename` does, or the next save writes to the path the row left.
    if (row.path !== ws.documentPath && ws.base.kind === 'builtin') {
      const base: SceneBase = { kind: 'builtin', url: projectAssetUrl(row.path), label: name };
      const oldKey = baseKeyOf(ws.base);
      if (this._baseBytes?.key === oldKey) this._setBaseBytes(baseKeyOf(base), this._baseBytes.bytes);
      next = { ...next, base };
      if (this._saved) this._saved = { ...this._saved, base };
    }
    this._workspace = next;
    if (this._saved) {
      this._saved = { ...this._saved, name };
      this._viewer.currentScene = this._saved;
    }
    this._doc.setNameSilently(name);
    this._publishDocumentIdentity();
    this._notify();
  }

  private _documentRow(idOrScn: string): RvDocumentEntry | null {
    if (!idOrScn) return null;
    const id = resolveDocumentId(idOrScn);
    const documents = documentsOf(getProjectStore().getProject());
    return documents.find(d => d.id === id) ?? null;
  }

  /**
   * {@link _documentRow}, with one recovery for a file that is on disk but has
   * no manifest row yet: a GLB copied into an OPEN folder project through the
   * file explorer (customer field finding 2026-09-02). Its card shows a DERIVED
   * row whose id is path-minted (`stableDocumentId`), and the adopt verb mints
   * the same id — so one rescan, which runs the adopt and writes the row,
   * makes the very id that just missed resolve. Without this, the open falls
   * through to the identity-less legacy path and the later save fails its
   * "expected it to be new" precondition against the document's own file.
   *
   * Cheap on a genuine miss: `rescanDocuments()` is single-flighted with a
   * dirty re-run (plan-777 P7) — a call arriving mid-scan waits for the
   * follow-up scan, which lists the file this lookup is after — skips bundled
   * backends, and writes nothing when there is nothing to adopt.
   */
  private async _documentRowOrAdopt(idOrScn: string): Promise<RvDocumentEntry | null> {
    const row = this._documentRow(idOrScn);
    if (row) return row;
    await getProjectStore().rescanDocuments().catch(() => {});
    return this._documentRow(idOrScn);
  }

  /**
   * Open a saved scene by id.
   *
   * A thin forward since plan-716 Phase 3: an id that names a document (which,
   * after the eager migration, is every id the user can still reach) goes
   * straight to {@link openDocument}. The legacy catalogue read below survives
   * only for what the migration deliberately did not convert — a folder
   * project's cache rows (§2.3 step 0) and a profile whose migration has not run
   * yet — and it goes with the rest of the catalogue in Phase 6.
   */
  async openScene(id: string, opts: { modeDecidedByCaller?: boolean; intent?: 'explicit' | 'resume'; openContext?: DocumentOpenContext; preserveDocumentOpen?: boolean } = {}): Promise<void> {
    // `modeDecidedByCaller` travels to both `openDocument` calls below
    // (plan-513 F5): the dashboard's open chain decides the mode itself.
    const inherited = opts.preserveDocumentOpen ? documentOpenContext(id, opts.openContext, true) : opts.openContext;
    const request = prepareOpen('document', id, inherited);
    const begin = () => beginSceneOpen(this._viewer, id, opts.openContext, request.commit());
    let switchRefused = false;
    try {
      request.check();
      const row = await this._documentRowOrAdopt(id);
      request.check();
      if (row) return this.openDocument(row.id, { ...opts, openContext: begin() });
      // ── The cross-project hop (plan-726 follow-up) ───────────────────────
      //
      // Since the deploy root carries a manifest, the boot's active project is
      // the deploy's own — but the documents the eager migration converted
      // live in "My Workspace", and an old `?scene=scn_…` link resolves to
      // exactly such a document. A miss against the ACTIVE manifest is
      // therefore not yet "not found": when the workspace owns the id, switch
      // to it and open there. Guarded on ownership (a cheap localStorage
      // manifest read), so a genuinely dead id still falls through to the
      // legacy read and its honest throw — and on the user's dirty-guard veto
      // inside the switch, which must keep beating a deep link.
      const store = getProjectStore();
      if (!isWorkspaceDefaultProject(store.getProject()) && workspaceDefaultExists()) {
        const docId = resolveDocumentId(id);
        const workspace = await openWorkspaceDefaultBackend({ requestPersistence: false })
          .readManifest().catch(() => null);
        request.check();
        if (workspace && documentsOf(workspace).some(d => d.id === docId)) {
          switchRefused = !await store.openWorkspaceProject({ openContext: request });
          request.check();
          if (switchRefused) throw new Error(`Scene ${id} not found`);
          return this.openDocument(docId, { ...opts, openContext: begin() });
        }
      }
      // With lazy project hydration the body may not be cached yet. Without
      // this pre-fetch, a Models-panel click and `web_scene_open` would both
      // throw "Scene <id> not found" on a perfectly valid project scene.
      const openContext = begin();
      if (!readScene(id)) await this.ensureSceneHydrated(id);
      assertOwns(openContext);
      const scene = readScene(id);
      if (!scene) throw new Error(`Scene ${id} not found`);
      // The op-log draft slot used to be consulted here. It is gone (plan-413
      // phase 6) — an autosave has been a GLB body since plan-397 phase 6, and
      // `_loadIntoWorkspace` resolves that through the storage layer.
      await this._loadIntoWorkspace(scene, scene, { intent: opts.intent, openContext, ...(opts.preserveDocumentOpen ? { preserveDocumentOpen: true } : {}) });
      assertOwns(openContext);
      // Reflect the choice in the URL so a browser reload re-opens the same
      // saved scene. Without this, `?scene=` stays empty and reload falls
      // through to the legacy default-model boot path (which then clears the
      // active-id pointer via markGlbActive — see scene-store.ts).
      updateUrlSceneParam(scene.id, baseLabelForOption(scene.base));
    } catch (error) {
      if (request.context) await reportSceneOpenFailure(this, request.context, id, error, false, switchRefused);
      throw error;
    }
  }

  /**
   * Open a built-in on a fresh workspace.
   *
   * `opts.updateUrl: false` keeps the address bar untouched — used by the
   * default-model boot in main.ts so a bare `/` stays a bare `/` instead of
   * being rewritten to `?scene=builtin:<default>.glb` on every reload.
   */
  async openBuiltin(url: string, label: string, opts?: { updateUrl?: boolean; intent?: 'explicit' | 'resume'; openContext?: DocumentOpenContext; preserveDocumentOpen?: boolean }): Promise<void> {
    // plan-716 §2.5 — the `rvproject:` half is a DOCUMENT open wearing a URL.
    // Forwarded so it gains the three things only `openDocument` provides (draft
    // slot by document id, `?doc=`, cross-mode identity) while the bundled/http
    // half — a SOURCE — keeps every byte of its behaviour.
    const context = documentOpenContext(label, opts?.openContext, opts?.preserveDocumentOpen);
    const openContext = beginSceneOpen(this._viewer, label, opts?.openContext, context);
    const relPath = projectAssetRelPath(url);
    if (relPath !== null) {
      const row = documentsOf(getProjectStore().getProject()).find(d => d.path === relPath);
      if (row) {
        return this.openDocument(row.id, {
          name: label, openContext,
          intent: opts?.intent,
          ...(opts?.preserveDocumentOpen ? { preserveDocumentOpen: true } : {}),
          ...(opts?.updateUrl !== undefined ? { updateUrl: opts.updateUrl } : {}),
        });
      }
    }
    const base: SceneBase = { kind: 'builtin', url, label };
    const scene = makeDraftScene(base, label);
    await this._loadIntoWorkspace(scene, null, { intent: opts?.intent, openContext, ...(opts?.preserveDocumentOpen ? { preserveDocumentOpen: true } : {}) });
    assertOwns(openContext);
    if (opts?.updateUrl !== false) {
      updateUrlSceneParam(urlValueForBase(base), baseLabelForOption(base));
    }
  }

  /** URL intent selects a workspace; only the loader can confirm byte provenance. */
  async openModelUrl(url: string, label: string, opts: { intent?: 'explicit' | 'resume'; openContext?: DocumentOpenContext } = {}): Promise<void> {
    if (!isSameOriginBytes(url)) {
      return this.openTransient(makeDraftScene({ kind: 'builtin', url, label }, label), opts);
    }
    return this.openBuiltin(url, label, { ...opts, updateUrl: false });
  }

  /** Keep the transient document/history in step with the consent replay. */
  async allowCurrentModelLiveConnections(): Promise<void> {
    const workspace = this._workspace;
    const matches = workspace?.transient && workspace.base.kind === 'builtin'
      && workspace.base.url === this._viewer.currentModelUrl;
    await this._viewer.allowCurrentModelLiveConnections();
    if (!matches || this._workspace !== workspace) return;
    this._installOps([], []);
    this._saved = null;
    this._adoptFromLoadedGlb({ persistCamera: false });
    this._viewer.currentScene = this._buildDraft();
    this._notify();
  }

  /*
   * `openPublished(url, name, label)` used to sit here (removed in plan-731 2e).
   *
   * It opened an "Example" as a TRANSIENT over a `builtin` base and wrote
   * `?scene=published:<name>` into the address bar — the write half of the
   * second document identity space. Both halves are gone: an example is a
   * `documents[]` row, {@link openDocument} opens it, and the address bar gets
   * `?doc=<id>`. Old `published:` links keep working through the alias in
   * `rv-published-scenes`, which resolves them to a document id BEFORE any
   * store verb is reached.
   *
   * {@link openTransient} is untouched and is still the verb for foreign content
   * that must leave no trace (a shared `?glb=` link) — that need was never about
   * examples, which is why the two were separable at all.
   */

  /**
   * Open foreign content that must leave **no trace** on the visitor
   * (plan-386 §2.5).
   *
   * One caller since plan-731 removed `openPublished()`: the plan-386
   * escalation, which shows a GLB somebody mailed a link to. It may not write
   * the visitor's active-scene pointer, his draft bodies or his address bar —
   * and it may not READ from his slots either:
   * without `transient`, an empty-based scene probes `draft/empty`, which is
   * exactly where an unsaved empty workspace autosaves, so the visitor's own
   * draft would load *instead* of the content and the content's op log would be
   * discarded on the way.
   *
   * Editing stays fully available. The op log, undo and redo are in memory and
   * always were; only the writes are gone. That is deliberate — a viewer who
   * may not move anything is not a viewer, and the escalation exists precisely
   * so he can try things out.
   *
   * ## Failure leaves nothing behind
   *
   * `_loadIntoWorkspace` installs the new workspace *before* awaiting the load,
   * so a foreign GLB that fails to parse would otherwise leave a half-built
   * workspace on screen — worse than the failure itself, because the visitor
   * would then be looking at the wreck of somebody else's file instead of his
   * own scene. The workspace state is therefore captured and restored on
   * failure (§9.4 `transient_FailedLoad_LeavesStateUntouched`), and the error
   * is re-thrown for the caller to report.
   */
  async openTransient(scene: RvScene, opts: { intent?: 'explicit' | 'resume'; openContext?: DocumentOpenContext } = {}): Promise<void> {
    // The contract phase 3 made enforceable: foreign content arrives as BYTES.
    // Every caller builds its scene locally over a GLB base (`makeDraftScene`),
    // so the op log is empty by construction — and a future caller that goes
    // back to parsing a `.scene.json` off the network and handing the result in
    // here finds out at the door — phase 6 removed both the executors that
    // would have replayed those ops and the reader that produced them.
    if (scene.edits.ops.length > 0) {
      throw new Error(
        'A transient scene carries no op log of its own — its body is the GLB it names (plan-413 §2.6).',
      );
    }
    await this._loadIntoWorkspace(scene, null, { transient: true, rollback: true, intent: opts.intent, openContext: opts.openContext });
  }

  private _captureWorkspace(): WorkspaceSnapshotState { return captureWorkspace.call(this); }

  private _restoreWorkspace(state: WorkspaceSnapshotState): void { restoreWorkspace.call(this, state); }

  /** Is the open workspace holding foreign content that persists nothing? */
  isTransient(): boolean {
    return this._workspace?.transient === true;
  }

  // ─── Projection handover (plan-711 §2.2, F2) ────────────────────────

  /** Document identity; see scene-store-document-identity.ts. */
  documentIdentity(): AssetBase | null {
    return documentIdentityOf(this._workspace, this._saved);
  }

  /** Owning project; see scene-store-document-identity.ts. */
  documentProjectId(): string | null {
    return documentProjectIdOf(this._workspace);
  }

  /**
   * Publish {@link documentIdentity} into the cross-mode handle (plan-711 F1).
   *
   * `_loadIntoWorkspace` writes that handle for every OPEN, which is where the
   * identity comes from when a scene is loaded. It is not the only way a
   * workspace acquires one: the FIRST SAVE of a draft mints the scene id, turns
   * the workspace base into `scene-glb` and thereby makes the document
   * identifiable — without going through a load. Until this call existed the
   * handle kept saying what the workspace was BEFORE the save (for the demo
   * scene: `builtinModel`), so `_resolveOpenPlan` compared the pre-save base
   * against a post-save identity, `sameDocumentBase` answered false, and the
   * editor opened the raw base model as a SECOND document — the bind branch was
   * unreachable for every document saved in this session (e2e
   * `shared-document-continuity.spec.ts` skipped on exactly this).
   *
   * Only ever an upgrade, never a clear: when the save produced no identity
   * (a scene whose body write returned no revision keeps its `builtin` base),
   * the handle still describes what is on screen correctly, and overwriting it
   * with `null` would throw that fact away for no gain.
   */
  private _publishDocumentIdentity(): void {
    const identity = this.documentIdentity();
    if (identity) setOpenDocumentBase(identity);
  }

  /**
   * Hand the LIVING document over to another projection (plan-711 §2.2).
   *
   * Explicit passing, not a lookup — the whole point of "bind at transition".
   * The caller (the asset editor) has already established that the base it is
   * about to open is `sameDocumentBase` as {@link documentIdentity}; this is
   * where the instance itself crosses over, together with the two things the
   * other side cannot produce for itself:
   *
   *  - `bakeBytes()` — the scene state as BYTES. Per Spike (a) that is the only
   *    way scene ops reach the editor at all: `applyForward` cannot materialise
   *    a placement without the layout planner, while the bake writes exactly
   *    the reference nodes the editor then authors against.
   *  - `release()` — the way back, which adopts the authored tree as the new
   *    bake SOURCE (Spike (b), the "projizierter Baum" rule) and flushes the
   *    autosave that was suspended for the whole binding.
   *
   * The store keeps the document: it is shared, not surrendered. What it gives
   * up for the duration is the right to WRITE — see `_projectionSuspended`.
   */
  beginProjectionHandover(): RvSceneProjectionHandover | null {
    const base = this.documentIdentity();
    if (!base || this._projectionSuspended) return null;
    // A write scheduled but not yet run is work this store still owes, and the
    // suspension is about to take its timer away — so it is carried, not lost.
    this._projectionDeferredWrite = this._draftAutosaveTimer !== null;
    this._cancelAutosave();
    this._projectionSuspended = true;
    // From here the OTHER projection writes this document's op draft, and the
    // record outlives its writer — so this store has to know one exists in
    // order to drop it when the document is clean again (plan-711 §2.4).
    this._sharedFrameMayExist = true;
    this._notify();
    // Remembered for the way back: `endProjectionHandover` must be able to
    // tell whether the workspace it returns INTO is still the document it was
    // handed FROM. A dashboard double-click can open another document while
    // the editor's async recompose is still exporting — without this fact the
    // old document's authored bytes would be adopted under the new document's
    // key (the "new name, old content" defect).
    this._handoverBase = base;
    // plan-2624: the way back records a base-switch marker; its module loads now.
    void this.baseSwitch().catch(() => {});
    return {
      document: this._doc,
      entryChangeSeq: this._doc.changeSeq,
      base,
      name: this._workspace?.name ?? '',
      modelUrl: this._viewer.currentModelUrl ?? null,
      bakeBytes: () => this._bakeCurrent(),
      bytesCache: () => this._bytesCacheFor(),
      setAuthoredSource: (source, flushDraft) => { this._authoredSource = source; this._flushEditorDraft = flushDraft; },
      returnAuthored: async (bytes) => (await this.baseSwitch()).returnAuthored(
        bytes, () => this._handoverBase === base && sameDocumentBase(this.documentIdentity(), base),
      ),
      release: (opts) => this.endProjectionHandover(opts),
    };
  }

  /** plan-2624: a return from the editor is still owed — also after the edit lock ended (shown, draft not proven). */
  get returnOwed(): boolean { return this._returnOwed !== null; }

  /** True while another projection of this document is on screen. */
  get projectionSuspended(): boolean { return this._projectionSuspended; }

  /**
   * Take the document back (plan-711 §2.2, R2-Q1).
   *
   * `authoredBytes` is the export of the tree the editor was authoring; it becomes
   * the base as the "Return from editor" marker (plan-2624). That is the §2.3 rule the spike
   * settled: the eleven asset-lineage kinds have no overlay vocabulary
   * (`materialise` drops them silently, MESSUNG b1/b2), so the only way a scene
   * save can carry the editor's structural work is for the bake to start from
   * the authored tree instead of from the untouched base bytes. The scene
   * overlay is then baked on top exactly as before — the format is untouched,
   * which is the plan-710 decision this had to respect.
   *
   * plan-2624 (B1): with bytes the binding is NOT given up here. The suspension
   * and the bound identity stay until the document confirmed the marker; the
   * base-switch module then calls this again without bytes. A refusal leaves the
   * store suspended with the return owed (`_returnOwed`).
   */
  endProjectionHandover(opts?: { authoredBytes?: ArrayBuffer; exportFailed?: string }): void {
    if (!this._projectionSuspended) return;
    const boundTo = this._handoverBase;
    // Adopt the authored tree ONLY when the workspace still is the document
    // the handover was taken from. The editor's return is asynchronous (an
    // export of the whole tree), and an open that lands in that window has
    // already replaced the workspace — installing the OLD document's bytes as
    // the NEW document's bake source is exactly the corruption this guard
    // exists to refuse. The authored bytes are not lost work: they are the
    // projection of the old document's op log, which that document still has.
    const stillCurrent = boundTo !== null
      && sameDocumentBase(this.documentIdentity(), boundTo);
    const bytes = opts?.authoredBytes ?? null;
    if ((bytes || opts?.exportFailed) && stillCurrent) {
      // Until the marker is recorded a save writes THIS export, not whatever tree
      // the projection that is leaving has left on screen (no export: nothing).
      this._authoredSource = bytes ? () => Promise.resolve(bytes) : null;
      this._returnOwed = { bytes, startedAt: Date.now(), why: opts?.exportFailed ?? '' };
      const sw = this._baseSwitch;
      if (sw) {
        sw.returnFromHandover();
      } else {
        // The module is still loading. Held on the document's queue, so whatever
        // drains the document before it writes waits for the marker (never a file fetch).
        void this._doc.runExclusive(async () => (await this.baseSwitch()).returnFromHandover())
          .catch(reportEditorReturnNotTaken);
      }
      return;
    }
    this._handoverBase = null;
    // The exporter belongs to the projection that is leaving, and so does the
    // tree it would export.
    this._authoredSource = null;
    this._flushEditorDraft = undefined;
    if (bytes) {
      console.warn(
        '[scene-store] editor handback arrived after another document was opened — '
        + 'its authored bytes were dropped instead of being adopted by the wrong document.');
    }
    this._projectionSuspended = false;
    // Flush what the suspension held back. Through `_afterOpsChanged` rather
    // than straight into `_autosaveBody`, so the write goes through the one
    // path that knows about transient workspaces, the pristine-saved case and
    // the debounce — the flush is "the change is announced now", not "write
    // this instant".
    if (this._projectionDeferredWrite) {
      this._projectionDeferredWrite = false;
      this._afterOpsChanged();
      return;
    }
    this._notify();
  }

  /** See the byte reload implementation in `scene-store-base-lifecycle.ts`. */
  async reprojectFromBaseBytes(over?: { bytes: ArrayBuffer; ops: readonly RvOp[] }, replayAfterLoad = false): Promise<void> {
    const workspace = this._workspace;
    if (!workspace) return;
    const { reprojectSceneStoreFromBaseBytes } = await import('./scene-store-base-lifecycle');
    if (this._workspace !== workspace) return;
    return reprojectSceneStoreFromBaseBytes(this._viewer, this, over, replayAfterLoad ? [] : opsAfterBaseSwitch(this._ops));
  }

  /**
   * Install `bytes` as what this workspace's overlay is baked onto.
   *
   * Keyed exactly like `_ensureBaseBytes` computes its key, so the next bake
   * finds these bytes instead of re-fetching the base.
   */
  adoptProjectedBaseBytes(bytes: ArrayBuffer, root = false): void {
    const base = this._workspace?.base;
    // plan-2492: with a base-switch marker in the log, ITS bytes are the bake source.
    if (!base || (!root && this._baseSwitch?.adoptEffective(bytes))) return;
    this._baseComponentKeys = componentsInBase(bytes);
    this._setBaseBytes(base.kind === 'empty' ? 'empty' : baseKeyOf(base), bytes);
  }

  // ─── The one draft truth (plan-711 §2.4, F5) ─────────────────────────

  /**
   * The stamp for the slot this workspace would autosave into, or null.
   *
   * Slot-checked rather than returned raw: `_writeBody` also writes COMMITTED
   * bodies, and a stamp describing the committed slot would tell a recovery
   * that the draft slot holds a prefix it does not hold.
   */
  private _bytesCacheFor(): RvDraftBytesCache | null {
    const cache = this._bytesCache;
    if (!cache) return null;
    return cache.slot === this._bodySlots().draft ? cache : null;
  }

  /**
   * Drop the shared document's op draft once the document is clean.
   *
   * The record's WRITER is the editor facade, and it is gone by the time a
   * planner save makes the document clean — so without this the one truth would
   * outlive the work it describes and come back at the next open as unsaved
   * changes that were saved. Best-effort and fire-and-forget, exactly like
   * every other draft write: a net that fails to clear is a nuisance, a save
   * that waits on IndexedDB is a stall.
   */
  private _dropSharedDraftIfClean(): void {
    if (!this._sharedFrameMayExist || this._doc.dirty) return;
    const frame = sharedDocumentFrame(this.documentIdentity());
    this._sharedFrameMayExist = false;
    if (frame) void clearDocumentDraft(frame);
  }

  /**
   * What a crash left behind for the scene this store is about to open.
   *
   * Both records are read here and arbitrated by ONE rule
   * ({@link decideDocumentRecovery}) rather than by whichever path happens to
   * look first — that is the whole of "one recovery truth". Null whenever the
   * scene has no shared identity to recover under, which is every scene that
   * was never bound into the editor.
   */
  private async _planDocumentRecovery(
    scene: RvScene,
    saved: RvScene | null,
  ): Promise<RvDocumentRecovery | null> {
    const base = scene.base;
    if (!saved || base.kind !== 'scene-glb' || base.sceneId !== saved.id) return null;
    const frame = sharedDocumentFrame(sceneDocumentBase(saved.id, scene.name, this._workspace?.documentProjectId));
    if (!frame) return null;
    const record = await loadDocumentDraft(frame);
    if (!record) return null;
    const slot = `draft/${saved.id}`;
    let revision: string | null = null;
    try {
      revision = (await (await sceneGlbIo()).sceneGlbBodyRevision?.(slot)) ?? null;
    } catch {
      // A revision that cannot be read is a cache that cannot be proven, which
      // is the `unstamped` verdict below — never a reason to drop the record.
      revision = null;
    }
    return decideDocumentRecovery({
      frame: record,
      bytes: revision ? { slot, revision } : null,
      projection: 'scene',
    });
  }

  /**
   * Would a reload lose work? A stricter question than `dirty`, and the one the
   * unload guard has to ask.
   *
   * `dirty` means "differs from the named save", which for a normal workspace is
   * a routine state: the debounced body autosave carries those edits across an
   * F5, so warning about them would train the user to click through the warning.
   * Two states genuinely lose work:
   *
   *   • **transient** — `_afterOpsChanged` never even schedules the timer, by
   *     design (a shared link must not write itself into the visitor's profile).
   *     Every edit here lives only in memory, so any edit at all is at risk.
   *   • **a scheduled write that has not run** — the debounce window is real
   *     time, and a reload inside it drops whatever the timer was going to save.
   */
  hasUnpersistedWork(): boolean {
    if (!this._workspace) return false;
    // A `?fresh=1` document (plan-2677) writes no draft either: every edit is at risk, like transient.
    // Session-only (plan-2852 P1b A) is the same statement for every document of the page.
    if (this._workspace.transient || isSessionOnly() || (this._workspace.documentId && isFreshLoad())) return this._doc.dirty;
    // The timer criterion moved to the document as a callback (plan-710 F7), so
    // both lineages answer the unload guard through one mechanism. The value is
    // unchanged — this still reads `_draftAutosaveTimer`, one indirection out.
    return this._doc.hasUnpersistedWork();
  }

  /**
   * `openPublishedExample(entry)`, `materializePublishedExample(entry)` and
   * `_fetchPublishedGlb(entry)` used to sit here (removed in plan-731 2e).
   *
   * All three took a `PublishedSceneEntry` — a row of the catalogue this plan
   * abolished — and each was a second spelling of a verb the document layer
   * already had:
   *
   *  - opening one is {@link openDocument}, which now also applies the row's
   *    declared `mode`, the one thing the example path did that the document
   *    path did not;
   *  - making one your own is the ordinary bundled-tier fork (`saveAs` /
   *    `duplicate`), which is what plan-716 Phase 6 had already routed
   *    `materializePublishedExample` through internally;
   *  - fetching its bytes is the backend's job, reached through the same
   *    `rvproject:` resolution as every other document.
   */

  /**
   * Install the open document's mode restriction (`documents[].modes`) on the
   * mode manager, or lift it when the workspace holds no document / one without
   * `modes`. Runs on every `_notify`, so every path that changes the workspace's
   * document — open, transient source, new empty, save-as — keeps it current
   * without each having to remember it; `setRestriction` is idempotent.
   */
  private _syncModeRestriction(): void {
    const modes = this._viewer?.modes;
    if (!modes || typeof modes.setRestriction !== 'function') return;
    const documentId = this._workspace?.documentId ?? null;
    const row = documentId ? this._documentRow(documentId) : null;
    const allowed = allowedModesOf(row);
    modes.setRestriction(allowed && row
      ? { allowed, defaultMode: typeof row.mode === 'string' && row.mode ? row.mode : null, owner: row.id }
      : null);
  }

  /**
   * Leave a mode the open document forbids (see `ModeManager.enforceRestriction`).
   * A failed switch is logged, never thrown: the document is open, and the
   * restriction still refuses every forbidden switch that follows.
   */
  private async _enforceModeRestriction(): Promise<void> {
    try {
      const ok = await this._viewer.modes?.enforceRestriction?.();
      if (ok === false) {
        console.warn(`[SceneStore] could not leave mode '${this._viewer.modes?.activeMode}' `
          + 'that the open document does not allow');
      }
    } catch { /* mode system unavailable (e.g. tests) — ignore */ }
  }

  /** Switch workspace mode if the id is a registered mode. No-op when absent. */
  private _applyMode(mode?: string): void {
    if (!mode) return;
    try {
      if (this._viewer.modes.has(mode)) this._viewer.modes.setMode(mode);
      else console.warn(`[SceneStore] example declares unknown mode '${mode}' — not applied`);
    } catch { /* mode system unavailable (e.g. tests) — ignore */ }
  }

  /**
   * A transient scratch workspace: blank, unsaved, and NO document minted.
   * The MCP `web_document_open("empty")` path — an agent clearing the viewport
   * must not leave an "Untitled N.glb" + manifest row behind on every call.
   * The first explicit save turns it into a document (`_resolveSaveTarget`).
   * Discards the prior empty draft, like `newEmpty`.
   */
  async openScratch(openContext = beginSceneOpen(this._viewer, 'Untitled')): Promise<void> {
    assertOwns(openContext);
    clearDraft({ kind: 'empty' });
    return this._openEmptyDraft(openContext);
  }

  /**
   * Create a fresh empty scene. Always discards any prior autosaved empty
   * draft and always names the new scene "Untitled" — this is the explicit
   * "New empty scene" gesture from the user (e.g. the SceneWindow button)
   * and from `discard()` for an unsaved empty workspace.
   *
   * For the boot path (reload after editing an Untitled scene) use
   * `openEmpty()` instead — that one resumes the autosaved per-base draft.
   */
  async newEmpty(inherited?: DocumentOpenContext): Promise<void> {
    const request = prepareOpen('document', 'Untitled', inherited);
    if (needsTermsForAction() && !await requireTermsForAction('Create document')) throw new Error(TERMS_REFUSAL);
    const openContext = beginSceneOpen(this._viewer, 'Untitled', inherited, request.commit());
    // plan-716 F5 — "New" MINTS A DOCUMENT. It used to leave an anonymous draft
    // that only became real on the first save (and, before Phase 3, became a
    // `scn_` catalogue row when it did). A document from the outset is what
    // makes the row survive a reload, be renamable, and be openable by `?doc=`
    // before anything has been saved into it.
    //
    // Only when there is somewhere to put it. Without a writable project — a
    // read-only deploy, a bundled demo, a unit test — the empty-base draft below
    // is still the honest answer: the workspace works, and the first save is the
    // moment the question "where does this live?" has to be answered anyway.
    const created = await this._createDocument('Untitled').catch((e) => {
      console.warn('[scene-store] a new document could not be created:', e);
      return null;
    });
    if (created) {
      assertOwns(openContext);
      await this.openDocument(created.documentId, { openContext });
      return;
    }
    assertOwns(openContext);
    clearDraft({ kind: 'empty' });
    return this._openEmptyDraft(openContext);
  }

  /**
   * Place an empty (or byte-seeded) document in the writable project, or null.
   *
   * The one create seam of this store, shared by "New", the first save of a
   * draft and `saveAs` — so the name probe, the create-only write and the
   * manifest row can only be spelled one way.
   */
  private async _createDocument(
    name: string,
    bytes?: Uint8Array,
    folder?: string,
  ): Promise<{ documentId: string; relPath: string; name: string } | null> {
    const store = getProjectStore();
    const backend = store.getBackend();
    if (!backend?.writable) return null;
    const { createDocument } = await import('../../project/rv-document-ops');
    const created = await createDocument(store, name, {
      ...(bytes !== undefined ? { bytes } : {}),
      // `!== undefined`, not truthiness: '' is the project root, a real folder.
      ...(folder !== undefined ? { folder } : {}),
    });
    nativeLifecycleHooks.markCreation?.(backend, created.documentId, bytes);
    // A document that was just CREATED cannot have unsaved edits. Before #992
    // path-derived IDs meant a document deleted outside `delete()` — the dashboard
    // tree, a file manager — could leave `draft/<id>` behind for its namesake.
    // New IDs are independent of the path. Keep the clean-slot guarantee too.
    await (await sceneGlbIo()).dropSceneGlbBody(`draft/${created.documentId}`).catch(() => {});
    this._slotRevisions.delete(`draft/${created.documentId}`);
    clearSceneDraft(created.documentId);
    // No post-save step here (plan-777 P8): this seam is shared with "New",
    // which writes no bytes and is not a save. `saveAs` — the one caller that
    // passes bytes — runs `finishDocumentSave` itself once the copy's identity,
    // URL and recent-document entry are final.
    return created;
  }

  /**
   * The one post-save step for a planner save (plan-777 F5): thumbnail of the
   * open document → `document-saved` → background rescan. The scene store owns
   * the viewer, `savePlannerDocument` only a facade.
   */
  private _finishSave(documentId: string | null, relPath: string, nativeOpeningId?: number): Promise<{ thumbnail: string | null }> {
    const store = getProjectStore();
    return finishDocumentSave({
      viewer: this._viewer,
      store,
      backend: store.getBackend(),
      documentId,
      relPath,
      nativeOpeningId,
    });
  }

  async openPlannerEntryEmpty(openContext = beginSceneOpen(this._viewer, 'Untitled')): Promise<void> {
    await this._loadIntoWorkspace(makeDraftScene({ kind: 'empty' }, 'Untitled'), null, { transient: true, openContext });
  }

  /**
   * Open an empty scene, **resuming** the autosaved per-base empty draft if
   * one exists. Used by the boot path (`?scene=empty`) so a reload preserves
   * edits the user has made on an "Untitled" empty workspace — the same
   * resume semantics `openBuiltin()` provides for built-in bases.
   *
   * Compare to `newEmpty()`, which always discards the prior draft and
   * starts fresh.
   */
  async openEmpty(opts?: { fresh?: boolean; openContext?: DocumentOpenContext }): Promise<void> {
    const openContext = beginSceneOpen(this._viewer, 'Untitled', opts?.openContext);
    // An explicit `?scene=empty` starts empty: the old draft is set aside, not resumed.
    if (opts?.fresh) await (await sceneGlbIo()).setAsideDraftBody(`draft/${baseKeyOf({ kind: 'empty' })}`, 'empty').catch(() => false);
    // plan-716 §2.5 — a forward, and deliberately not to `openDocument`.
    //
    // This is the BOOT path (`?scene=empty`), and its whole job is to resume
    // what the user had. Minting a document here would create one on every
    // reload of an untitled workspace — a new row per F5 — which is the opposite
    // of resuming. So it forwards to the shared draft routine that `newEmpty`
    // falls back to, and the first SAVE is what turns the resumed workspace into
    // a document (one save path, §2.5).
    return this._openEmptyDraft(openContext);
  }

  /** The empty-base draft, resumed. Shared by `openEmpty` and `newEmpty`. */
  private async _openEmptyDraft(openContext = beginSceneOpen(this._viewer, 'Untitled'), preserveDocumentOpen = false): Promise<void> {
    const base: SceneBase = { kind: 'empty' };
    const scene = makeDraftScene(base, 'Untitled');
    await this._loadIntoWorkspace(scene, null, { openContext, preserveDocumentOpen });
    assertOwns(openContext);
    updateUrlSceneParam('empty', null);
  }

  /** Duplicate a saved scene as a fresh draft. */
  async forkFromBase(baseId: string, inherited?: DocumentOpenContext): Promise<void> {
    const src = readScene(baseId);
    if (!src) throw new Error(`Scene ${baseId} not found`);
    const openContext = beginSceneOpen(this._viewer, baseId, inherited);
    const fork: RvScene = {
      ...src,
      id: 'draft',
      name: `${src.name} (copy)`,
      parentId: src.id,
    };
    return this._loadIntoWorkspace(fork, null, { newEmptyModel: false, openContext });
  }

  /**
   * Internal: cancel any pending autosave, set state, await viewer.loadScene,
   * then snapshot the baseline. Used by all four open* entry points.
   */
  private async _loadIntoWorkspace(
    scene: RvScene,
    saved: RvScene | null,
    opts: {
      transient?: boolean;
      rollback?: boolean;
      newEmptyModel?: boolean;
      intent?: 'explicit' | 'resume';
      openContext?: DocumentOpenContext;
      /** The load belongs to the logical open already on screen (editor exit restore). */
      preserveDocumentOpen?: boolean;
      /** `projectId`: the project the row was read from (B1); absent = the current one. */
      document?: { id: string; path: string; projectId?: string | null };
      /**
       * plan-527 — a reload of the SAME document (a replace from outside): the
       * document's camera preset is neither applied nor persisted; the caller
       * restores the camera it captured before the load.
       */
      keepCamera?: boolean;
    } = {},
  ): Promise<void> {
    // Before the first await (B1): the project this load was asked for.
    const openContext = beginSceneOpen(this._viewer, scene.name, opts.openContext);
    const projectIdAtLoad = currentProjectId();
    // plan-2624 (R2): a load never replaces a document whose return from the editor is still
    // pending — it is given back first (and its draft written), or the load is refused.
    if (this._returnOwed) {
      try { await (await this.baseSwitch()).settleReturn('Opening a document', true); }
      catch (error) {
        if (error instanceof Error) returnRefusals.set(error, openContext.openId);
        throw error;
      }
    }
    assertOwns(openContext);
    const before = this._openOwner.baseline(() => this._captureWorkspace(), this._loading);
    try {
      opts = { ...opts, openContext };
      this._cancelAutosave();
      this._loading = true;
      this._busy = true;
      // A real open starts a new provenance lifetime, including a reopen of the
      // same file. Cache invalidation within that lifetime leaves it intact.
      this._baseComponentKeys = null;
      // The document binding is installed with the shell and BEFORE `_resolveLoad`
      // runs (plan-716 §2.5): the slot that load probes is `draft/<documentId>`,
      // and a binding applied afterwards would have it probe the base-keyed slot
      // instead — i.e. miss the draft the migration moved onto the new id (§2.3e).
      if (!opts.preserveDocumentOpen) this._documentOpenState.intent = opts.intent ?? 'explicit';
      this._workspace = {
        ...workspaceShellOf(scene),
        transient: opts.transient === true,
        documentProjectId: documentProjectIdAtLoad(opts.document?.projectId, projectIdAtLoad),
        ...(opts.document ? { documentId: opts.document.id, documentPath: opts.document.path } : {}),
      };
      this._openOwner.candidate(this._workspace);
      this._settings = { ...scene.edits.settings };
      this._rootComponentBase = rootComponentsBeforeOps(scene.edits.ops);
      // Baseline = the scene's clean (last-persisted) state. `_installOps` puts
      // it in as the document's baseline ids AND its undo floor; dirty falls out
      // of comparing the log against those ids.
      //   • Saved scene  → baseline = the saved scene's ops; identical to
      //                    current on open, so dirty=false until the user
      //                    edits.
      //   • Built-in / fork / restored draft (saved=null) → baseline = empty
      //                    (the unmodified base GLB). On a fresh open, ops=[]
      //                    so dirty=false. On a draft RESTORE the draft's
      //                    ops are non-empty, so dirty=true correctly — the
      //                    UI surfaces "Unsaved" immediately on reload until
      //                    the user explicitly saves or discards.
      this._installOps(scene.edits.ops, saved ? saved.edits.ops : []);
      assertOwns(openContext);
      noteSessionDocumentReplaced(); // plan-2852 P1b A: a new working state starts without a leftover unload warning
      // plan-2852 P1b B: the first project document of a session-only page is what Reset returns to.
      if (opts.document && !opts.transient) noteSessionOrigin({
        projectId: projectIdAtLoad ?? null, documentId: opts.document.id, name: scene.name, backend: getProjectStore().getBackend(),
      });
      this._saved = saved;
      const candidate: SceneOpenCandidate = { context: openContext, workspace: this._workspace, slots: this._bodySlots() };
      this._draftBacked = false;
      this._notify();
      let io: SceneGlbIo;
      try { io = await sceneGlbIo(); }
      catch (error) {
        if (owns(openContext)) { this._loading = this._busy = false; this._notify(); }
        throw error;
      }
      await io.loadSceneOpen.call(this, scene, saved, opts, candidate, io);
    } catch (error) {
      if (opts.rollback && owns(openContext)) this._restoreWorkspace(before);
      if (!opts.transient || opts.rollback) await reportSceneOpenFailure(this, openContext, scene.name, error, opts.transient);
      throw error;
    }
  }

  // ─── GLB bodies (plan-397 phase 6) ──────────────────────────────────

  /**
   * The storage slot a workspace's body lives in.
   *
   * Three slots, mirroring the three localStorage draft keyspaces exactly:
   * a saved scene's committed body, a saved scene's unsaved draft, and an
   * unsaved workspace's draft keyed by its base. The split is not cosmetic —
   * folding the draft into the committed body would overwrite the saved scene
   * on every keystroke and make "discard changes" a lie.
   */
  private _bodySlots(): { draft: string; saved: string | null } {
    const saved = this._saved?.id ?? null;
    // A DOCUMENT owns no committed body slot — its file is the persistence — but
    // it does own a draft slot, and since plan-716 §2.4 that slot is named after
    // the document id rather than after the base key. Two reasons, both hard:
    // the migration renames Form-C drafts to exactly `draft/<documentId>`
    // (§2.3e), so any other spelling makes a converted autosave unreachable; and
    // a base key derived from the `rvproject:` URL moves when the file is
    // renamed, which would silently orphan the draft of a renamed document.
    const documentId = this._workspace?.documentId;
    if (documentId) return { draft: `draft/${documentId}`, saved: null };
    // A workspace bound to a document by an in-place save but opened before this
    // phase (no `documentId` on the shell) keeps the base-keyed slot it has been
    // writing all session.
    if (saved && !this._workspace?.documentPath) return { draft: `draft/${saved}`, saved };
    const base = this._workspace ? baseKeyOf(this._workspace.base) : 'unknown';
    return { draft: `draft/${base}`, saved: null };
  }


  // ─── Stale document drafts (plan-546) ───────────────────────────────

  /**
   * May this document draft resume, or was it made on an older file?
   *
   * The FILE is resolved first and its revision — what the backend hashed for
   * this read — decides (AC 2/3). Every answer that cannot be sure resumes the
   * draft as before: an unreadable file or a source without a revision (AC 8,
   * AC 12), a matching stamp (AC 7, which also notes the revision so a later
   * Save is a real compare-and-swap), and a move that lost a race (AC 15).
   *
   * Stale: the draft is moved, compare-and-swap on its sha, to
   * `draft/~stale/<documentId>/<sha12>` — never deleted — and the caller loads
   * the already-resolved file. The notice is reported after the load by
   * {@link _reportStaleDraftNotice}.
   */
  private async _decideDocumentDraft(
    slot: string,
    body: { revision: string; baseSha?: string; updatedAt?: string },
    documentId: string,
    relPath: string,
  ): Promise<{ kind: 'resume' } | { kind: 'set-aside'; source: ResolvedAssetSource }> {
    let source: ResolvedAssetSource | null = null;
    try {
      source = await getProjectStore().resolveAssetSource(relPath);
    } catch {
      source = null;
    }
    const resume = (): { kind: 'resume' } => {
      if (source?.kind === 'url') source.release();
      return { kind: 'resume' };
    };
    const revision = source?.revision;
    if (!source || !revision) return resume();

    if (!(await import('./rv-url-draft-freshness')).isDocumentDraftStale(body, this._documentRow(documentId)?.mtimeMs, revision)) {
      this._noteSlotRevision(SceneStore._docRevisionKey(relPath), revision);
      return resume();
    }

    let moved: string;
    try {
      const io = await sceneGlbIo();
      moved = io.moveSceneGlbBody(
        slot,
        io.setAsideSlotFor(documentId, body.revision),
        body.revision,
        { movedAt: new Date().toISOString() },
      );
    } catch {
      // An IO without the move (an older module, a test double) cannot set
      // anything aside, and a draft that cannot be kept must not be hidden.
      return resume();
    }
    if (moved !== 'moved' && moved !== 'same') return resume();
    this._noteSlotRevision(slot, null);
    if (this._bytesCache?.slot === slot) this._bytesCache = null;
    return { kind: 'set-aside', source };
  }

  /** The project-relative path of the open document's file, or null. */
  private _openDocumentPath(): string | null {
    const ws = this._workspace;
    if (!ws?.documentId) return null;
    if (ws.documentPath) return ws.documentPath;
    return ws.base.kind === 'builtin' ? projectAssetRelPath(ws.base.url) : null;
  }

  /**
   * The `baseSha` a body written to `slot` carries (plan-546 AC 1).
   *
   * Only a document's own draft slot is stamped, and with the revision of the
   * FILE this session last saw (`doc:<relPath>`) — kept current across open,
   * in-place save and rename. Never derived from `_baseBytes`, which hold the
   * draft itself after a resume.
   */
  private _draftBaseShaFor(slot: string): string | undefined {
    const documentId = this._workspace?.documentId;
    if (!documentId || slot !== `draft/${documentId}`) return undefined;
    const relPath = this._openDocumentPath();
    return relPath ? this._slotRevisions.get(SceneStore._docRevisionKey(relPath)) : undefined;
  }

  /**
   * Report — or clear — the stale-draft notice after an open (AC 2, AC 10).
   *
   * Runs after every open, the load succeeded or not: a document with
   * set-aside entries reports the notice, worded after its NEWEST entry
   * (AC 14); any other open clears it.
   */
  private async _reportStaleDraftNotice(documentId: string | undefined, transient: boolean, openContext?: DocumentOpenContext): Promise<void> {
    try {
      const live = await import('./rv-scene-live-sync');
      if (openContext && !owns(openContext)) return;
      if (transient || !documentId || isSessionOnly()) {
        live.clearStaleDraftNotice();
        return;
      }
      // A later open already took over; it reports for itself.
      if (this._workspace?.documentId !== documentId) return;
      let entries: ReturnType<SceneGlbIo['listSetAsideBodies']> = [];
      try {
        entries = (await sceneGlbIo()).listSetAsideBodies(documentId);
      } catch {
        entries = [];
      }
      if (openContext && !owns(openContext)) return;
      const newest = entries[0];
      if (!newest) {
        live.clearStaleDraftNotice();
        return;
      }
      const relPath = this._openDocumentPath();
      const current = relPath ? this._slotRevisions.get(SceneStore._docRevisionKey(relPath)) : undefined;
      const variant = newest.baseSha && current && newest.baseSha.toLowerCase() === current.toLowerCase()
        ? 'other-changes'
        : 'older-file';
      live.reportStaleDraft(documentId, this._workspace?.name || documentId, variant, currentDraftScope(), newest.sha);
    } catch {
      // A notice that cannot be shown loses nothing: the entries stay and the
      // next open of the document reports them again.
    }
  }

  /** The open document no longer differs from its file by a resumed draft. */
  private _clearDraftBacked(): void {
    if (!this._draftBacked) return;
    this._draftBacked = false;
    void import('./rv-scene-live-sync').then((live) => live.clearDraftRestoredNotice()).catch(() => {});
  }

  /**
   * Drop the resumed draft of `documentId` and reload its file — "Discard" on
   * the draft-restored notice. A no-op when another document is open by now.
   */
  async discardRestoredDraft(documentId: string): Promise<void> {
    if (this._workspace?.documentId !== documentId) return;
    await this.discard();
  }

  /**
   * Can this store write drafts right now? The rule the autosave follows, and
   * the one the stale-draft notice uses to offer Restore (plan-546).
   */
  canWriteDrafts(): boolean {
    return this._workspace?.transient !== true && !this._projectionSuspended && !isSessionOnly();
  }

  /**
   * Bring back the newest set-aside draft of `documentId` (plan-546 AC 4, 14).
   *
   * Flushes — never cancels — a pending autosave first, then SWAPS whatever
   * `draft/<documentId>` holds by now into a set-aside slot (never deletes it),
   * moves the newest entry into the draft slot re-stamped with the current file
   * revision, and (re)opens the document with it. Acts on `documentId` only;
   * when another document is open, that document is replaced by this one.
   *
   * @returns false when nothing was restored (no entry, or a slot changed
   *          underneath — in which case nothing was touched).
   */
  async restoreStaleDraft(documentId: string): Promise<boolean> {
    if (needsTermsForAction() && !await requireTermsForAction('Restore document draft')) throw new Error(TERMS_REFUSAL);
    // Not on the plan-527 branch (plan-546 came later): a restore moves a draft
    // into `draft/<id>` and reopens — exactly what a replace's reload drops and
    // replaces, so the two must not interleave.
    this._refuseWhileReplacing('Restoring a set-aside draft');
    const io = await sceneGlbIo();
    const entries = io.listSetAsideBodies(documentId);
    const newest = entries[0];
    const row = this._documentRow(documentId);
    if (!newest || !row) return false;

    if (this._workspace?.documentId === documentId) await this._flushAutosave();
    else if (this._autosaveInFlight) await this._autosaveInFlight;

    const draftSlot = `draft/${documentId}`;
    const now = new Date().toISOString();
    const live = io.sceneGlbBodyPointer(draftSlot);
    if (live) {
      const swapped = io.moveSceneGlbBody(
        draftSlot, io.setAsideSlotFor(documentId, live.sha), live.sha, { movedAt: now },
      );
      if (swapped === 'conflict') return false;
    }

    const revision = await this._currentDocumentRevision(documentId, row.path);
    const restored = io.moveSceneGlbBody(newest.slot, draftSlot, newest.sha, {
      // `null` when the file cannot be read: an unstamped draft written NOW
      // resumes under the legacy rule instead of being set aside again.
      baseSha: revision ?? null,
      movedAt: null,
      updatedAt: now,
    });
    if (restored === 'conflict') return false;

    this._cancelAutosave();
    this._noteSlotRevision(draftSlot, null);
    if (this._bytesCache?.slot === draftSlot) this._bytesCache = null;
    this._baseBytes = null;
    await this.openDocument(row.id);
    return true;
  }

  /**
   * Drop every set-aside draft of `documentId` — pointers and (reference-safe)
   * blobs — and nothing else (plan-546 AC 5). Clears the notice when it is
   * about this document.
   *
   * @returns how many entries were removed.
   */
  async discardStaleDraft(documentId: string): Promise<number> {
    if (needsTermsForAction() && !await requireTermsForAction('Discard document drafts')) throw new Error(TERMS_REFUSAL);
    const io = await sceneGlbIo();
    const entries = io.listSetAsideBodies(documentId);
    for (const entry of entries) await io.dropSceneGlbBody(entry.slot);
    const { clearStaleDraftNotice } = await import('./rv-scene-live-sync');
    clearStaleDraftNotice(documentId);
    return entries.length;
  }

  /** The revision of a document's file now, or undefined when unreadable. */
  private async _currentDocumentRevision(documentId: string, relPath: string): Promise<string | undefined> {
    if (this._workspace?.documentId === documentId) {
      const known = this._slotRevisions.get(SceneStore._docRevisionKey(this._openDocumentPath() ?? relPath));
      if (known) return known;
    }
    try {
      const source = await getProjectStore().resolveAssetSource(relPath);
      if (source?.kind === 'url') source.release();
      return source?.revision;
    } catch {
      return undefined;
    }
  }

  /**
   * Write a pending debounced autosave now. A document switch cancels the
   * timer (`_loadIntoWorkspace`), so a caller that leaves a document it wants
   * to come back to — the reference navigation's Back — flushes first, or the
   * last two seconds of edits are not in the draft that Back resumes.
   */
  flushAutosave(): Promise<boolean> { // false: the write failed and is re-armed (LOP #777)
    return this._flushAutosave();
  }

  /**
   * Run a pending debounced autosave NOW and wait for any write in flight.
   * The work is kept, never dropped — the difference to `_cancelAutosave`.
   */
  private async _flushAutosave(): Promise<boolean> {
    if (needsTermsForAction()) return true; // Background persistence never opens a consent dialog.
    await whenDocumentSettled(this);
    if (this._draftAutosaveTimer !== null) {
      clearTimeout(this._draftAutosaveTimer);
      this._draftAutosaveTimer = null;
      const ws = this._workspace;
      if (ws && !ws.transient && !this._projectionSuspended && !isSessionOnly()
        && (this.canUndo() || this.canRedo() || !this._saved || isVariantsDirty())) {
        await this._autosaveBody();
        if (!this._draftWritten) { this._afterOpsChanged(); return false; } // retry later, own tree
      }
    }
    if (this._autosaveInFlight) await this._autosaveInFlight;
    return true;
  }

  /**
   * Take ownership of the object URL a project asset needed, releasing the
   * previous one.
   *
   * One slot, exactly like `_installBodyUrl` next door and for the same reason:
   * a document displaces its predecessor, so the moment a new base resolves is
   * the moment the old one's bytes are provably unreachable. `dispose()` closes
   * the last one. No `FinalizationRegistry` (plan-709 §7).
   */
  private _installAssetSourceRelease(release: (() => void) | null): void {
    this._assetSourceRelease?.();
    this._assetSourceRelease = release;
  }

  /** Remember what a slot held, so the next write can say what it replaces. */
  private _noteSlotRevision(slot: string, revision: string | null): void {
    if (revision) this._slotRevisions.set(slot, revision);
    else this._slotRevisions.delete(slot);
  }

  /**
   * The revision this session believes `slot` holds, or `undefined`.
   *
   * `undefined` — not `null` — is the honest answer for "I have never looked".
   * `null` would mean "I expect nothing to be there", which for an existing
   * scene is a guaranteed false conflict.
   */
  private _expectedRevisionOf(slot: string): string | undefined {
    return this._slotRevisions.get(slot);
  }

  // ─── Document revisions — the CAS basis of the one save (plan-716 §2.5) ──

  /**
   * The revision key of a document FILE.
   *
   * Kept in the same map as the body slots and namespaced so it cannot collide
   * with one: `draft/<id>` and `<id>` are the body keyspace, `doc:<relPath>` is
   * the manifest one, and the two describe different bytes at different
   * addresses.
   */
  private static _docRevisionKey(relPath: string): string {
    return `doc:${relPath}`;
  }

  /** Remember what a document's file held when we last saw it. Best-effort. */
  private async _noteDocumentRevisionOf(relPath: string, bytes: ArrayBuffer, openContext?: DocumentOpenContext): Promise<void> {
    try {
      const { revisionOfBytes } = await import('../../project/rv-scene-record');
      const revision = await revisionOfBytes(bytes);
      if (!openContext || owns(openContext)) this._noteSlotRevision(SceneStore._docRevisionKey(relPath), revision);
    } catch {
      // A hash we cannot compute degrades to an unconditional write, which is
      // the direction `_commitBody` already documents as safe: never `null`,
      // because "expect nothing stored" is a guaranteed false conflict.
    }
  }

  /**
   * The precondition for the next write of `relPath`.
   *
   * `undefined` — never `null` — when this session has not seen the file, for
   * exactly the reason `_commitBody` gives: `null` means "expect nothing to be
   * there", which for an existing document is a guaranteed false conflict.
   * A freshly CREATED document is the one case that legitimately passes `null`,
   * and it does so explicitly at the create site.
   */
  private _expectedDocumentRevision(relPath: string): string | undefined {
    return this._expectedRevisionOf(SceneStore._docRevisionKey(relPath));
  }

  private _moveDocumentRevision(from: string, to: string): void {
    const revision = this._expectedDocumentRevision(from);
    if (!revision) return;
    this._noteSlotRevision(SceneStore._docRevisionKey(to), revision);
    this._noteSlotRevision(SceneStore._docRevisionKey(from), null);
  }

  /** Publish bytes as an object URL, revoking the previous body's. */
  private _installBodyUrl(glb: Uint8Array): string {
    if (this._bodyObjectUrl) URL.revokeObjectURL(this._bodyObjectUrl);
    this._bodyObjectUrl = URL.createObjectURL(
      new Blob([glb as unknown as BlobPart], { type: 'model/gltf-binary' }),
    );
    return this._bodyObjectUrl;
  }

  private _setBaseBytes(key: string, bytes: ArrayBuffer): void {
    this._baseBytes = { key, bytes };
    // Save/Save As may re-key bytes while keeping the log. Only a genuine
    // open or explicit base adoption replaces that log's source membership.
    this._baseComponentKeys ??= componentsInBase(bytes);
  }

  /**
   * The bytes the current workspace's edits are baked onto.
   *
   * Fetched once per workspace and held for as long as it is open. Every
   * autosave re-bakes the FULL op log onto these same bytes, which is what
   * makes repeated saves deterministic rather than cumulative: nothing is ever
   * applied twice, because the source never carries the previous result.
   */
  private _ensureBaseBytes(): Promise<ArrayBuffer | null> {
    // plan-2492: the last base-switch marker of the log owns the base; else the root.
    if (opsAfterBaseSwitch(this._ops) === this._ops) return this._ensureRootBytes();
    return this._baseSwitch?.effectiveBase(this._ops) ?? Promise.resolve(null);
  }

  /** The bytes the op log STARTS on — see {@link _ensureBaseBytes}. */
  private async _ensureRootBytes(): Promise<ArrayBuffer | null> {
    const guarded = !this._projectionSuspended && !this._returnOwed;
    const workspace = this._workspace, intent = guarded ? currentOpenIntent() : undefined;
    const check = () => { if (guarded && (workspace !== this._workspace || (intent && !owns(intent)))) throw new OpenSupersededError(workspace?.name); };
    const base = workspace?.base;
    if (!base) return null;

    const key = base.kind === 'empty' ? 'empty' : baseKeyOf(base);
    if (this._baseBytes && this._baseBytes.key === key) return this._baseBytes.bytes;
    // A body already loaded from a slot is the right source too — it is what
    // the viewer is showing — and its key form is distinct so it never
    // collides with a base key.
    if (this._baseBytes?.key.startsWith('slot:')) return this._baseBytes.bytes;

    let bytes: ArrayBuffer;
    if (base.kind === 'empty') {
      const { buildEmptyGlbBlob } = await import('./empty-glb');
      bytes = await buildEmptyGlbBlob().arrayBuffer();
    } else if (base.kind === 'builtin') {
      // A project asset names itself by PATH; `fetch('rvproject:…')` is not a
      // request any browser can make. Resolved through the store instead —
      // the same seam `_resolveLoad` uses — so a document whose bytes were
      // dropped (a second store, a discard) can still be baked onto.
      const relPath = projectAssetRelPath(base.url);
      if (relPath !== null) {
        const source = await getProjectStore().resolveAssetSource(relPath);
        if (!source) return null;
        bytes = source.kind === 'bytes'
          ? source.bytes
          : await (async () => {
              try { return await (await fetch(source.url)).arrayBuffer(); }
              finally { source.release(); }
            })();
        check();
        if (source.revision) {
          this._noteSlotRevision(SceneStore._docRevisionKey(relPath), source.revision);
        } else {
          void this._noteDocumentRevisionOf(relPath, bytes, intent ? { openId: intent.id } : undefined);
        }
        check();
        this._setBaseBytes(key, bytes);
        return bytes;
      }
      const response = await fetch(base.url);
      if (!response.ok) throw new Error(`Could not read the model file (${response.status}).`);
      bytes = await response.arrayBuffer();
      // Only a plain-URL built-in's autosave (`draft/builtin:`) is stamped with the file; every other
      // workspace keeps main's path without the lazy module and the hash.
      check();
      if (this._bodySlots().draft.startsWith('draft/builtin:')) {
        const freshness = await import('./rv-url-draft-freshness');
        check();
        await freshness.noteFileBytes(workspace, base, bytes, () => !guarded || (!intent || owns(intent)));
      }
    } else {
      const body = await (await sceneGlbIo()).readSceneGlbBody(base.sceneId);
      if (!body) return null;
      bytes = toArrayBuffer(body.glb);
    }
    check();
    this._setBaseBytes(key, bytes);
    return bytes;
  }

  /**
   * Take over what the freshly loaded GLB carries: placements, workspace
   * settings, camera preset.
   *
   * The counterpart of the bake. `loadGLB` already composed the reference
   * nodes and registered everything under them, so this is pure adoption —
   * see `adoptPlacedNode` for why rebuilding would be wrong.
   */
  private _adoptFromLoadedGlb(opts: { persistCamera?: boolean; ops?: readonly RvOp[] } = {}): void {
    const root = this._viewer.currentModelRoot;
    if (!root) return;

    const settings = readSceneSettingsFromScene(root);
    this._rootComponentBase = rootComponentsBeforeOps(opts.ops ?? opsAfterBaseSwitch(this._ops));
    if (settings) this._settings = { ...this._settings, ...settings };
    // plan-2492: the log folded onto THESE bytes is the ops after the last base switch.
    this._settings = sceneSettingsPredecessor(this._settings, settings, root, opts.ops ?? opsAfterBaseSwitch(this._ops));

    const entries = collectPlacementNodes(root);
    if (entries.length > 0) {
      const planner = this._viewer.getPlugin<RVViewerPlugin & {
        adoptPlacements?: (e: readonly { node: Object3D; placement: PlacedComponent }[]) => number;
        ensureAttached?: (viewer: unknown) => void;
      }>('layout-planner');
      // Attach FIRST: `adoptPlacements` bails out silently when the planner has
      // never been attached, and a GLB document opened straight from a
      // boot (`?doc=…&mode=planner`) reaches here before anything else attached
      // it — loadScene only calls ensureAttached for op-based placements and
      // empty bases, not for placements already baked into the tree
      // (2026-08-31 — the DemoPlanner deploy: composed, visible, unselectable).
      planner?.ensureAttached?.(this._viewer);
      planner?.adoptPlacements?.(entries);
    }

    const preset = readCameraStartFromScene(root);
    if (preset && opts.persistCamera !== false) {
      const key = deriveModelKey(this._viewer.currentModelUrl);
      if (key) saveStartPos(key, preset);
    }
  }

  // ─── Persistence ────────────────────────────────────────────────────

  /**
   * Save the current draft (creates a new id on first save, else overwrites).
   *
   * Runs ON the op queue (plan-709 §2.2.1-2). It did not, and the reason it
   * got away with it was accidental: until this plan a planner save only ever ran
   * from the project exit dialog, which had already sequenced everything before
   * it. A Save button the user can press at any moment removes that accident,
   * so the guarantees are stated instead of inherited — see {@link _save}.
   */
  async save(): Promise<SceneSaveVerdict> {
    if (needsTermsForAction() && !await requireTermsForAction('Save document')) throw new Error(TERMS_REFUSAL);
    getProjectStore().selectCurrentProject?.();
    requireSharedModelExportAllowed();
    // plan-2624 (R2): a pending return from the editor is given back first, outside the queue.
    if (this._returnOwed) await (await this.baseSwitch()).settleReturn('Saving the scene');
    this._refuseWhileReplacing('Saving the scene');
    await whenDocumentSettled(this);
    return this._doc.runExclusive(async () => {
      // Re-asked ON the queue: a replace takes its lock from inside the queue,
      // so a save queued just before it would otherwise run after it.
      this._refuseWhileReplacing('Saving the scene');
      const backend = getProjectStore().getBackend?.() ?? null;
      const connect = connectFolderOf((backend as { directory?: unknown } | null)?.directory);
      if (connect) { await backend!.flush(); connect.ops.beginSave(); }
      try { return await this._save(); }
      finally {
        if (connect) {
          try { await backend!.flush(); } finally { connect.ops.finishSave(); }
        }
      }
    });
  }

  async syncOpenDocumentExperiments(): Promise<void> {
    const id = this._workspace?.documentId;
    if (id) await this._syncDocumentExperiments(id, 'open');
  }

  /** Experiment IO is best effort, including when the document itself has no changes. */
  private async _syncDocumentExperiments(docId: string, action: 'open' | 'save', openContext?: DocumentOpenContext): Promise<void> {
    try {
      const generation = this._replaceGeneration;
      await documentExperimentSyncHook?.(this._viewer, docId, action, () => (!openContext || owns(openContext)) && generation === this._replaceGeneration && this._workspace?.documentId === docId);
    } catch (error) {
      const { reportProblem } = await import('../problems-store');
      if (openContext && !owns(openContext)) return;
      reportProblem({ id: `experiment-project-${action}:${docId}`, code: `experiment-project-${action}`,
        severity: 'warning', title: 'Experiment project sync failed', detail: `${docId}: ${String(error)}` });
    }
  }

  private async _save(): Promise<SceneSaveVerdict> {
    if (!this._workspace) return 'no-op';
    if (this._workspace.documentId && this._workspace.documentProjectId !== currentProjectId()) return 'target-changed';
    // §2.2.1-4 — a clean, already-committed scene is a TRUE no-op. Without
    // this, pressing Save twice on an untouched draft minted a second scene id
    // and a second catalogue row for the same content, purely because the
    // button was pressed again.
    if (this._saved && !this._workspace.transient && !this._doc.dirty && !this._draftBacked && !isVariantsDirty()) {
      if (this._workspace.documentId) await this._syncDocumentExperiments(this._workspace.documentId, 'save');
      return 'no-op';
    }

    // ── The alt-session weiche (plan-716 §2.4, R2-S4b) ───────────────────
    //
    // This tab opened a scene, another tab's migration converted it, and the
    // user presses Save. Without this branch the save would fall through to
    // "place a new document", silently FORKING the very content the migration
    // just converted — two files, and no way for the user to tell which one the
    // migration kept. The autosave path has made this distinction since Phase 2
    // (`hasDocumentAlias` before `reportSceneConflict`); this is the second
    // propagation path R2-S4b names.
    //
    // Only when the alias points somewhere ELSE than what this workspace is
    // already bound to: a document that was aliased onto ITSELF (a folder
    // project's self-alias, §2.3 step 5) has not moved anywhere.
    const movedTo = resolveDocumentAlias(this._saved?.id);
    if (movedTo && movedTo !== this._workspace.documentId) {
      const { reportMovedScene } = await import('./rv-scene-autosave-failure');
      reportMovedScene(this._workspace.name || 'This scene', currentDraftScope(), this._workspace.documentId, this._bodySlots().draft);
      return 'target-changed';
    }

    // ── The one save path (plan-716 §2.5, F5) ────────────────────────────
    //
    // There used to be a second one below this line: mint a `scn_` id, write a
    // GLB body into the id-keyed OPFS slot, write a catalogue row. It is gone.
    // Every save now writes a DOCUMENT FILE, and the only question left is
    // WHICH document — an existing one for a workspace that has one, a freshly
    // placed one for a draft. That question is the whole of
    // {@link _resolveSaveTarget}, and the answer goes to the single writer.
    const target = await this._resolveSaveTarget();
    if (!target) {
      // No writable project — a read-only deploy, a bundled demo, a hostile
      // storage environment. Reported rather than silently swallowed: the user
      // pressed Save and nothing was written, and before Phase 3 this case
      // produced a catalogue row that the same environment could not reload.
      console.error('[scene-store] there is no writable project to save into.');
      return 'no-op';
    }
    return this._saveIntoDocument(target);
  }

  /**
   * Which document this save writes, placing one when the workspace has none.
   *
   * Three cases, in order:
   *
   *  1. the workspace is already bound to a document (opened via
   *     {@link openDocument}, or bound by an earlier in-place save) — that one;
   *  2. its base is an `rvproject:` URL the manifest lists — that row, which is
   *     the Stage-1 behaviour `_projectDocumentTarget` describes;
   *  3. anything else that is genuinely the user's (a draft, a fork, a
   *     just-escalated transient) — a NEW document, name-probed, create-only.
   *
   * Case 3 is where the deleted `scn_` mint used to be, and the substitution is
   * exact: same moment, same trigger, a file and a manifest row instead of a
   * body slot and a catalogue row.
   */
  private async _resolveSaveTarget(): Promise<SaveTarget | null> {
    // The manifest is the authority on where the open document lives. A rename
    // or move through the dashboard tree rewrites the row but not this
    // workspace, and a save against the stale `documentPath` wrote a SECOND file
    // under the old name while reporting success (field finding 2026-09-17:
    // "saved" landed in Untitled.glb, the renamed document stayed empty).
    this.adoptDocumentRename();
    const ws = this._workspace;
    if (!ws) return null;
    if (ws.documentId && ws.documentPath) {
      return { entryId: ws.documentId, relPath: ws.documentPath };
    }
    const bound = this._projectDocumentTarget();
    if (bound) return bound;

    // Saving IS the conversion from "somebody else's content" to "mine"
    // (plan-386 §2.5 transition contract). The document is only PLANNED here —
    // a free name, a free path, a fresh id — and neither its bytes nor its row
    // exist yet. `_saveIntoDocument` writes the baked bytes create-only and adds
    // the row afterwards, which buys two things over creating it outright: the
    // file is written ONCE instead of an empty GLB followed immediately by the
    // real one (a 35 MB scene would pay that twice), and the order stays "bytes
    // first, row second" — a torn save leaves an orphan file the next plan
    // recognises, never a row pointing at nothing.
    const store = getProjectStore();
    const backend = store.getBackend();
    if (!backend?.writable) return null;
    try {
      const { planDocument } = await import('../../project/rv-document-ops');
      const planned = await planDocument(backend, store.getProject(), ws.name || 'Untitled');
      return { entryId: planned.documentId, relPath: planned.relPath, plannedName: planned.name };
    } catch (e) {
      console.error('[scene-store] the document could not be placed:', e);
      return null;
    }
  }

  /**
   * The project document this workspace would save back into, or null.
   *
   * Conservative on purpose: only a non-transient workspace whose base is an
   * `rvproject:` URL, in a writable project whose manifest actually lists a
   * document at that path. Everything else — saved scenes, builtins, published
   * examples, empty drafts — keeps its existing save path.
   */
  private _projectDocumentTarget(): { entryId: string; relPath: string } | null {
    const ws = this._workspace;
    if (!ws || ws.transient) return null;
    // A workspace that has already saved as a SCENE keeps saving as one; the
    // in-place path is only for drafts and for workspaces already bound to a
    // document by a previous in-place save.
    if (ws.id !== 'draft' && !ws.documentPath) return null;
    const base = ws.base;
    if (base.kind !== 'builtin') return null;
    const relPath = projectAssetRelPath(base.url);
    if (!relPath) return null;
    const store = getProjectStore();
    if (!store.getBackend()?.writable) return null;
    const entry = documentsOf(store.getProject()).find(e => e.path === relPath);
    return entry ? { entryId: entry.id, relPath } : null;
  }

  /**
   * Save the workspace back into the project document it was opened from
   * (GLBs only — scene = asset).
   *
   * The bytes replace the document's own file through the backend held at
   * start; no scene id is minted, no catalogue row is written and the URL keeps
   * whatever identity the open gave it. The manifest row is the one identity,
   * and `rescanDocuments()` afterwards is what keeps its caches (mtime,
   * classification) describing the new bytes.
   *
   * ## Compare-and-swap (plan-716 §2.5, Phase 3)
   *
   * The write used to be unconditional, with the reasoning that there was no
   * revision to hold as a precondition. There is one now, and it is the same one
   * `_commitBody` uses for the body slot: the revision the FILE had when this
   * session last saw it, recorded at load and re-derived after every write. Both
   * writable backends implement the precondition in full
   * (unified-document-write-cas.test.ts), so this is the last unconditional
   * asset write in the save path, and it is now conditional.
   *
   * The degradation is deliberate and matches `_commitBody` word for word: a
   * file this session has never seen is written UNCONDITIONALLY, never with
   * `expectedRevision: null` — "expect nothing to be stored" is a guaranteed
   * false conflict for a document that plainly exists.
   *
   * ## The two conflict outcomes (§2.4, R2-S4b)
   *
   * A refused write is not always a conflict. After the §2.3 migration a refusal
   * can mean the IDENTITY moved rather than the bytes, and the two need opposite
   * words: "somebody edited this, save a copy" versus "this is now a document,
   * reload". The autosave path has made that distinction since Phase 2; this is
   * the second propagation path R2-S4b names, and the choice is made here so
   * both spellings live in one place.
   *
   * The bake runs first and the destination is verified between bake and write,
   * same statement as `_save` §2.2.1-1.
   */
  private async _saveIntoDocument(target: SaveTarget): Promise<SceneSaveVerdict> {
    const nativeOpeningId = this._viewer.documentOpenId, scope = currentDraftScope();
    const ws = this._workspace;
    if (!ws) return 'no-op';
    if (ws.documentId && ws.documentProjectId !== currentProjectId()) return 'target-changed';
    const store = getProjectStore();
    const backendAtStart = store.getBackend();
    const projectIdAtStart = currentProjectId();
    if (!backendAtStart?.writable) return 'no-op';

    // BEFORE the re-binding below, because the binding changes the answer: a
    // workspace that becomes a document by saving has been autosaving under its
    // OLD slot all along, and that is the body the cleanup has to drop. Reading
    // it afterwards would drop `draft/<documentId>` — a slot nothing has written
    // yet — and leave the real draft standing, to be resumed on the next open as
    // unsaved changes that were saved.
    const draftSlotBefore = this._bodySlots().draft;
    this._workspace = {
      ...ws,
      transient: false,
      documentPath: target.relPath,
      documentId: target.entryId,
      documentProjectId: projectIdAtStart,
    };
    const workspaceAtStart = this._workspace;
    const floorAtBakeStart = this._doc.opCount;
    this._cancelAutosave();

    // plan-711 R2-Q1, the explicit-save half. While another projection holds
    // the document, `_bakeCurrent` is the wrong writer for the same two reasons
    // the autosave is suspended: its source predates the session's asset-lineage
    // ops, and `materialise` drops those without a word. The autosave can wait
    // for the handback; a save the user asked for cannot, so it is taken from
    // the authored tree instead.
    const projected = this._projectionSuspended;
    const variants = getVariantsSavePayload();
    const bake = () => projected ? this._bakeAuthoredTree(variants) : this._bakeCurrent(variants);
    const { bytes, baseBytes } = target.plannedName === undefined
      ? { bytes: await bake(), baseBytes: null }
      : await bakeWithRetainedRoot({
        projected, cachedRootBytes: this._baseBytes?.bytes ?? null,
        rootBytes: () => this._ensureRootBytes(), bake,
      });
    if (!bytes) {
      console.error('[scene-store] the document could not be baked — nothing was written.');
      return 'no-op';
    }

    if (
      this._workspace !== workspaceAtStart
      || store.getBackend() !== backendAtStart
      || currentProjectId() !== projectIdAtStart
    ) {
      console.warn('[scene-store] the save target changed while writing — result discarded.');
      return 'target-changed';
    }

    // A planned document is written CREATE-ONLY: `null` here means "expect
    // nothing to be stored", which for a path this save just reserved is the
    // truth and the guard — a second tab that reserved the same name in between
    // is refused rather than overwritten.
    const expected = target.plannedName !== undefined
      ? null
      : this._expectedDocumentRevision(target.relPath);
    let revision: string;
    try {
      ({ revision } = await backendAtStart.writeDocument(
        target.relPath,
        bytes,
        // `expected` is the revision this save was based on where one is known.
        // Without a known base, deliberately overwrite, as for browser folders (E26).
        { expectedRevision: expected ?? 'any' },
      ));
    } catch (e) {
      const moved = await this._reportSaveRefusal(e, target, scope);
      if (moved) return 'target-changed';
      throw e;
    }
    // What the file holds now, so the NEXT save states what it replaces.
    this._noteSlotRevision(SceneStore._docRevisionKey(target.relPath), revision);

    const now = new Date().toISOString();

    // The row, AFTER the bytes (see `_resolveSaveTarget`). Failing here leaves
    // an orphan file, which the next plan recognises by content and reuses; the
    // other order leaves a card the user can see and cannot open.
    if (target.plannedName !== undefined) {
      const { commitDocuments, documentRowFor } = await import('../../project/rv-document-ops');
      await commitDocuments(store, [
        ...documentsOf(store.getProject()),
        documentRowFor(
          { documentId: target.entryId, relPath: target.relPath, name: target.plannedName },
          now,
        ),
      ]);
      // The workspace now names a real file, so later opens and later saves
      // address it directly instead of re-planning a second one.
      const documentBase: SceneBase = {
        kind: 'builtin', url: projectAssetUrl(target.relPath), label: target.plannedName,
      };
      this._workspace = { ...this._workspace, base: documentBase };
      // Re-key the root of the retained log, keeping its component provenance.
      if (baseBytes) this._setBaseBytes(baseKeyOf(documentBase), baseBytes);
      // A draft just BECAME a document (plan-478 R3-6). No load happened, so
      // the open funnel never saw it — but the thing the user is working on now
      // has an identity it did not have a moment ago, and a ring that still
      // named the draft's origin would send the next click to the wrong file.
      // Inside the `plannedName` branch only: an in-place save changes no
      // identity and must leave the ring's order alone.
      this._recordRecentDocument(target.entryId, target.plannedName, target.relPath);
    }

    const saved: RvScene = {
      id: target.entryId,
      name: this._workspace.name,
      base: this._workspace.base,
      createdAt: this._workspace.createdAt,
      modifiedAt: now,
      schemaVersion: RV_SCENE_SCHEMA_VERSION,
      parentId: this._workspace.parentId,
      description: this._workspace.description,
      edits: { ops: [...this._ops], settings: { ...this._settings } },
      ...(this._workspace.classification
        ? { classification: this._workspace.classification }
        : {}),
    };
    this._saved = saved;
    this._publishDocumentIdentity();
    this._doc.markSaved({ floor: floorAtBakeStart });
    markVariantsSaved(variants);
    if (projected && this._doc.opCount === floorAtBakeStart) await this._flushEditorDraft?.();
    // The file now holds what the resumed draft carried.
    this._clearDraftBacked();

    // Same conditional as the deleted row save: ops that arrived mid-bake are
    // NOT in the file, and the draft is the only place they still exist.
    //
    // `_bodySlots()` rather than a base key spelled out here (plan-716 §2.4): a
    // document's draft slot is named after its ID now, and computing the name a
    // second way is how the save ends up dropping a different slot than the
    // autosave writes.
    if (this._doc.opCount === floorAtBakeStart) {
      const io = await sceneGlbIo();
      // Every slot this workspace could have been writing: the one it used
      // before the binding, the document's own, and the base-keyed one. A
      // workspace that becomes a document by SAVING has been using the first;
      // leaving any of them behind resumes a draft of work that is now in the
      // file, i.e. shows the user unsaved changes that were saved.
      const slots = new Set([
        draftSlotBefore,
        this._bodySlots().draft,
        `draft/${baseKeyOf(this._workspace.base)}`,
      ]);
      for (const slot of slots) {
        await io.dropSceneGlbBody(slot);
        this._slotRevisions.delete(slot);
        if (this._bytesCache?.slot === slot) this._bytesCache = null;
      }
      clearDraft(this._workspace.base);
      clearSceneDraft(target.entryId);
    } else {
      void this._autosaveBody();
    }

    this._viewer.currentScene = saved;
    // The document IS the identity now, so the address bar says so — the same
    // normalisation `openDocument` performs, applied to the save that MADE this
    // workspace a document (plan-716 §2.4/F5).
    updateUrlDocumentParam(target.entryId);
    // The one post-save step (plan-777 P8): identity, current scene and URL are
    // final, the row exists (a planned document's row was committed above).
    // Thumbnail → `document-saved` → background rescan, before `_notify()`.
    await this._finishSave(target.entryId, target.relPath, nativeOpeningId);
    this._notify();
    await this._syncDocumentExperiments(target.entryId, 'save');
    return 'saved';
  }

  /**
   * Say the right thing about a refused document write, and report whether the
   * refusal was a MOVE rather than a conflict (plan-716 §2.4, R2-S4b).
   *
   * Asked in this order because both can be true at once and only one of them is
   * actionable: if the id this workspace saves under has an alias, the migration
   * re-identified it, and telling the user to "save under a new name" would
   * leave them with a duplicate and no way to tell which copy the migration
   * kept.
   *
   * @returns true when the user was told the document moved — the caller then
   *          answers `target-changed`, which is precisely what happened: the
   *          destination is no longer the one this session was writing to.
   */
  private async _reportSaveRefusal(
    error: unknown,
    target: { entryId: string; relPath: string }, scope: string | null,
  ): Promise<boolean> {
    const { reportSaveRefusal } = await import('./rv-scene-autosave-failure');
    return await reportSaveRefusal(error, this._bodySlots().draft, this._workspace?.name ?? 'This document',
      this._saved?.id, () => getProjectStore().getBackend(), scope, target.entryId, true) === true;
  }

  /**
   * Write the committed body for a scene id and drop its draft body.
   *
   * ## Conditional, not unconditional — the plan-709 §2.3 decision
   *
   * This used to be unconditional, and the reason given was sound as far as it
   * went: a compare-and-swap against *the autosave's* revision would refuse the
   * very save the user asked for, because the last thing written near this
   * scene was almost certainly their own draft. What that argument missed is
   * that the autosave writes a DIFFERENT slot (`draft/<id>`), so the committed
   * slot's revision was never the autosave's to begin with — the two were only
   * conflated by the single `_lastWrittenRevision` field this plan splits.
   *
   * With the split, a precondition here costs nothing and catches the case the
   * unconditional write silently loses: another tab, or an editor in the
   * project folder, committed this same scene since we last looked. So:
   *
   *  - a revision this session has SEEN for the committed slot (from a load, or
   *    from the previous save) is used as the precondition;
   *  - otherwise the manifest/pointer revision is used — a free lookup, no file
   *    read (`sceneGlbBodyRevision`);
   *  - and when neither exists the write stays UNCONDITIONAL. Never `null`:
   *    "expect nothing to be stored" would be a guaranteed false conflict for
   *    every document saved by a build older than its manifest revisions.
   *
   * A genuine conflict is therefore reported to the caller instead of
   * overwriting somebody's work; every other failure keeps the previous
   * behaviour of a logged null, because a catalogue row is better skipped than
   * written against bytes that are not there.
   */
  private async _commitBody(id: string, base: SceneBase): Promise<string | null> {
    const io = await sceneGlbIo();
    // `?.` and the catch: this is a lookup for a BETTER precondition, never a
    // requirement. Anything it cannot answer degrades to the unconditional
    // write that was here before, which is the safe direction.
    const stored = await Promise.resolve()
      .then(() => io.sceneGlbBodyRevision?.(id))
      .catch(() => null);
    const expected = this._expectedRevisionOf(id) ?? stored ?? undefined;
    try {
      const revision = await this._writeBody(id, expected);
      if (!revision) return null;
      await io.dropSceneGlbBody(`draft/${id}`);
      await io.dropSceneGlbBody(`draft/${baseKeyOf(base)}`);
      this._noteSlotRevision(id, revision);
      // The draft slots are gone, so nothing is known about them any more.
      this._slotRevisions.delete(`draft/${id}`);
      this._slotRevisions.delete(`draft/${baseKeyOf(base)}`);
      return revision;
    } catch (e) {
      const { SceneRevisionConflictError } = await import('../../project/rv-scene-record');
      // A conflict is the ONE failure the user has to hear about: their save
      // did not happen because somebody else's did. Reporting it as "no
      // revision" and carrying on would write a catalogue row describing the
      // other person's bytes.
      if (e instanceof SceneRevisionConflictError) throw e;
      console.error('[scene-store] could not write the scene body:', e);
      return null;
    }
  }

  // ─── Export context facts (plan-764) ────────────────────────────────

  /**
   * What a non-GLB export provider may know about the open document, read
   * synchronously (the document card asks while it renders its menu).
   *
   *  - `documentId` / `documentPath` — the workspace's manifest row, null for
   *    an unsaved or transient workspace;
   *  - `revision` — the revision of the document FILE this session last saw
   *    (the CAS basis of the one save), null when it was never read;
   *  - `hasUsdPrimPaths` — the base bytes carry `rvUsdPrimPath` stamps from a
   *    USD import. Read off the authored base bytes, not the live tree: the bake
   *    drops unclaimed nodes, and the stamps sit on exactly those. Edits cannot
   *    add or remove a stamp (only the USD import writes one), so the base bytes
   *    answer for the edited document too.
   */
  documentExportFacts(): {
    documentId: string | null;
    documentPath: string | null;
    revision: string | null;
    hasUsdPrimPaths: boolean;
  } {
    const ws = this._workspace;
    const documentPath = ws && !ws.transient ? (ws.documentPath ?? null) : null;
    return {
      documentId: ws && !ws.transient ? (ws.documentId ?? null) : null,
      documentPath,
      revision: documentPath
        ? (this._expectedRevisionOf(SceneStore._docRevisionKey(documentPath)) ?? null)
        : null,
      hasUsdPrimPaths: this._baseBytes ? glbJsonMentions(this._baseBytes.bytes, '"rvUsdPrimPath"') : false,
    };
  }

  /** JSON-only preflight source. Never serialises the authored or rendered tree.
   * An edited/projection-owned document needs that serialisation for an exact snapshot;
   * refuse the optional count rather than hiding an expensive export in the dialog. */
  async documentExportJson(): Promise<Record<string, unknown>> {
    const workspace = this._workspace;
    const unavailable = () => new Error('Placement count is unavailable for edited documents until they are reopened. You can still export.');
    if (!workspace) throw new Error('No document is open.');
    if (this._projectionSuspended || this._ops.length > 0) throw unavailable();
    const [bytes, { parseGlbChunks }] = await Promise.all([
      this._ensureBaseBytes(), import('../../persistence/rv-glb-chunks'),
    ]);
    if (!bytes || this._workspace !== workspace || this._projectionSuspended || this._ops.length > 0) throw unavailable();
    return parseGlbChunks(bytes).json;
  }

  // ─── Flat export (plan-397 phase 8, F8) ─────────────────────────────

  /**
   * What a flat export of the open scene would weigh, without producing one.
   *
   * Summed over DISTINCT referenced assets — see `estimateFlattenedSize` for
   * why counting occurrences would mislead the user in the direction that
   * makes them not press the button.
   */
  async estimateFlatExport(): Promise<FlattenSizeEstimate | null> {
    if (!this._workspace) return null;
    const source = await this._ensureBaseBytes().catch(() => null);
    if (!source) return null;
    const { estimateFlattenedSize } = await import('../../engine/rv-glb-flatten');
    return estimateFlattenedSize(
      source.byteLength,
      this._viewer.lastLoadResult?.composition?.frames ?? [],
    );
  }

  /**
   * The open scene as a GLB the user can take away.
   *
   * Two shapes, and the difference is what `embedReferences` buys:
   *
   *  - **off** — the scene as it is stored: references stay references, so the
   *    file is small and a library correction still reaches it. Useless to
   *    anyone who does not have the library.
   *  - **on** — the composed tree, with every reference marked `embedded` and
   *    its origin kept (`assetId` + `sha256`). Runs anywhere on its own, and
   *    `unflattenReferences()` can still take it apart again.
   *
   * The embedded path exports the LIVE tree, so the marks are put on and taken
   * off around the export. Leaving them on would tell the running session that
   * its references are already resolved, and the next save would write that.
   */
  async exportSceneGlb(opts: { embedReferences: boolean } = { embedReferences: false }): Promise<Uint8Array> {
    if (needsTermsForAction() && !await requireTermsForAction('Export model')) throw new Error(TERMS_REFUSAL);
    requireSharedModelExportAllowed();
    await whenDocumentSettled(this);
    if (!this._workspace) throw new Error('No scene is open.');
    if (opts.embedReferences) {
      const refusal = this.onlineLibraryCopyRefusal();
      if (refusal) throw new Error(refusal);
    }

    if (!opts.embedReferences) {
      const bytes = this._projectionSuspended
        ? await this._bakeAuthoredTree()
        : await this._bakeCurrent();
      if (!bytes) throw new Error('The scene could not be exported.');
      return bytes;
    }

    const root = this._viewer.currentModelRoot;
    if (!root) throw new Error('No model is loaded.');

    const frames = this._viewer.lastLoadResult?.composition?.frames ?? [];
    const { markReferencesEmbedded, unmarkReferencesEmbedded } =
      await import('../../engine/rv-glb-flatten');
    const { objectToGlb, sceneMirroringLoad } = await import('../../import/rv-import-object');

    // The uber bake's `rmPacked` is a WebViewer-private encoding and has no
    // business in a file this path hands out as self-contained (plan-752 I2).
    // Same mark/restore shape as the reference marks right below it.
    const { stripUberPrivateAttributes } = await import('../../engine/rv-uber-material');
    // Runtime content is never written (bake-picking 13): a scroll owner's material
    // and map clones and still-face splits carry the applied tiling and the moving
    // offset; the file gets the authored ones (plan-2333 review). Same shape.
    const { withAuthoredScrollTargets } = await import('../../engine/rv-texture-scroll');
    const { withAuthoredComponentMaterials } = await import('../../engine/rv-authored-materials');
    // Authored geometry first, so the uber strip below sees what is exported.
    const scrollShield = withAuthoredScrollTargets(root);
    const materialShield = withAuthoredComponentMaterials(root);
    const uberShield = stripUberPrivateAttributes(root);

    markReferencesEmbedded(frames);
    try {
      // The model root IS the document's scene, so it is exported as one and
      // not as a node inside an invented wrapper (plan-752 F4) — a take-away
      // file has the same shape as the document it came from.
      // `sceneMirroringLoad` BORROWS the children; it never re-parents, so the
      // live scene is untouched by this call.
      const { authoredToolPoseExportView } = await import('../../engine/rv-robot-tool-change-port');
      const glb = await objectToGlb(sceneMirroringLoad(authoredToolPoseExportView(root)));
      // plan-769 Phase 3b: the live tree goes out without the editor sanitizer — the
      // runtime keys are folded (authored names, seeded ids) and dropped, and the file
      // is written ID-only like every other save (ids, addresses, `idVersion`).
      const [{ parseGlbChunks, rebuildGlbWithJson }, { promoteRuntimeKeysInJson, stampJsonIdentity }] = await Promise.all([
        import('../../persistence/rv-glb-chunks'),
        import('../../engine/rv-json-identity'),
      ]);
      const chunks = parseGlbChunks(glb);
      promoteRuntimeKeysInJson(chunks.json);
      stampJsonIdentity(chunks.json);
      return rebuildGlbWithJson(chunks);
    } finally {
      // Always — an export that threw must not leave the live scene claiming
      // its references are already inlined, nor rendering without the
      // per-vertex roughness/metalness it was baked with.
      unmarkReferencesEmbedded(frames);
      uberShield.restore();
      materialShield.restore(() => scrollShield.restore());
      this._viewer.markRenderDirty?.();
    }
  }

  /** The scene-level policy is shared with command enablement and the document card. */
  onlineLibraryCopyRefusal(): string | null {
    return sceneOnlineLibraryCopyRefusal(this._viewer.currentModelRoot);
  }

  /** Bake the current edit state onto the base bytes and return the result. */
  private async _bakeCurrent(variants: SavePayload | undefined = getVariantsSavePayload()): Promise<Uint8Array | null> {
    const perfT0 = performance.now(); // TEMP open-perf instrumentation
    const source = await this._ensureBaseBytes();
    const registry = this._viewer.registry;
    if (!source || !registry) return null;

    const { bakeIntoGlb, makeRegistryBakeResolver } = await import('./rv-scene-glb-bake');
    // TEMP open-perf instrumentation
    debug('perf', '[open-perf] _bakeCurrent begins', {
      baseBytesMs: Math.round(performance.now() - perfT0),
      sourceKb: Math.round(source.byteLength / 1024),
      ops: this._ops.length,
    });
    const result = await bakeIntoGlb(
      source,
      materialise(opsAfterBaseSwitch(this._ops)),
      makeRegistryBakeResolver(registry, this._viewer.lastLoadResult?.composition?.frames ?? []),
      {
        expectedNames: registry.getGltfNodeNames(),
        settings: { ...this._settings },
        rootComponentBase: this._rootComponentBase,
        // plan-780 R4: references are written by id in the document's own project.
        documentScope: this._viewer.currentModelScope ?? null,
        // plan-641 M5: the document's macros (undefined = keep what the bytes hold).
        macros: macrosForEmbed(this._doc),
        variants,
      },
    );
    // TEMP open-perf instrumentation
    debug('perf', '[open-perf] _bakeCurrent done', {
      totalMs: Math.round(performance.now() - perfT0),
    });
    return result.glb;
  }

  /**
   * The document as bytes while ANOTHER projection is authoring it.
   *
   * The counterpart of {@link _bakeCurrent} for the span of a binding, and the
   * same rule `endProjectionHandover` applies on the way back, stated for a save
   * that does not wait for it: the authored tree is the node-level truth, so the
   * bytes start from its export and only what a tree cannot carry is baked on
   * top ({@link editsBeyondAuthoredTree}). No resolver and no `expectedNames` —
   * `viewer.registry` indexes the bytes that tree was loaded from, not this
   * export, and nothing node-level is left to address.
   *
   * This store's base bytes are deliberately NOT replaced here. The projection
   * rebuilds its tree from them plus a replay of the asset half of the log
   * (undo-by-recompose); bytes that already contain that half would receive it
   * twice. Adoption stays where it is, in the handback.
   *
   * Throws rather than falling back to `_bakeCurrent`: that fallback is a save
   * that reports success and leaves the editor's work out of the file.
   */
  private async _bakeAuthoredTree(variants: SavePayload | undefined = getVariantsSavePayload()): Promise<Uint8Array | null> {
    const source = this._authoredSource;
    if (!source) {
      throw new Error(
        'This document is open in the editor, which has not said how to export it — '
        + 'leave the editor and save again.',
      );
    }
    const authored = await source();
    if (!authored) return null;

    const { bakeIntoGlb } = await import('./rv-scene-glb-bake');
    const result = await bakeIntoGlb(
      authored,
      editsBeyondAuthoredTree(materialise(opsAfterBaseSwitch(this._ops))),
      { locate: () => null },
      {
        settings: { ...this._settings },
        rootComponentBase: this._rootComponentBase,
        // plan-780 R4: references are written by id in the document's own project.
        documentScope: this._viewer.currentModelScope ?? null,
        macros: macrosForEmbed(this._doc),
        variants,
      },
    );
    for (const warning of result.warnings) console.warn('[scene-store]', warning);
    return result.glb;
  }

  /** Save under a new name — always creates a new id. */
  async saveAs(name: string): Promise<string> {
    if (needsTermsForAction() && !await requireTermsForAction('Save document as')) throw new Error(TERMS_REFUSAL);
    requireSharedModelExportAllowed();
    if (this._returnOwed) await (await this.baseSwitch()).settleReturn('Save as');
    this._refuseWhileReplacing('Save as');
    await whenDocumentSettled(this);
    const draftSaveAs = await import('../../project/draft-save-as');
    const sourcePath = this._documentRow(this._saved?.id ?? this._workspace?.documentId ?? '')?.path
      ?? this._workspace?.documentPath;
    await draftSaveAs.drainDraftAutosave(sourcePath, () => this._cancelAutosave(), this._autosaveInFlight);
    return this._doc.runExclusive(async () => {
      this._refuseWhileReplacing('Save as');
      return draftSaveAs.withSaveBackend(() => this._saveAs(name));
    });
  }

  private async _saveAs(requestedName: string): Promise<string> {
    const nativeOpeningId = this._viewer.documentOpenId;
    if (!this._workspace) throw new Error('Nothing to save');
    const sourceBase = this.documentIdentity();
    const projectIdAtStart = currentProjectId();
    if (sourceBase?.kind === 'document' && (sourceBase.projectId ?? null) !== projectIdAtStart) throw new Error('The open project changed.');
    // plan-716 F5 — "Save as" is a NEW DOCUMENT, not a new scene id.
    //
    // A copy gets a new identity; a source draft is retired once the copy is
    // saved. It used to mint `scn_`, write a body slot
    // and add a catalogue row; it now places a file and a manifest row through
    // the same create-only primitive "New" and the first save use.
    //
    // The name goes into the workspace BEFORE anything is written, for the
    // reason the row path documented and which survives verbatim: the file name
    // is derived from it, and a stale name here puts the bytes somewhere the
    // manifest row does not point (plan-921 field finding).
    this._workspace = { ...this._workspace, transient: false, name: requestedName };
    const workspaceAtStart = this._workspace;
    const store = getProjectStore();
    const backendAtStart = store.getBackend();
    const { prepareSaveAsSource, followSavedCopy } = await import('../../project/draft-save-as');
    const source = prepareSaveAsSource(store,
      this._documentRow(this._saved?.id ?? workspaceAtStart.documentId ?? ''), workspaceAtStart.documentPath);
    this._cancelAutosave();

    // Bake FIRST, then place: the copy carries the CURRENT state, and a document
    // created before a bake that then fails would leave an empty row behind.
    const floorAtBakeStart = this._doc.opCount;
    // Same writer choice and same base-bytes rule as `_saveIntoDocument`.
    const projected = this._projectionSuspended;
    const variants = getVariantsSavePayload();
    const { bytes, baseBytes } = await bakeWithRetainedRoot({
      projected, cachedRootBytes: this._baseBytes?.bytes ?? null,
      rootBytes: () => this._ensureRootBytes(),
      bake: () => projected ? this._bakeAuthoredTree(variants) : this._bakeCurrent(variants),
    });
    if (!bytes) throw new Error('The document could not be saved under a new name.');

    if (
      this._workspace !== workspaceAtStart
      || store.getBackend() !== backendAtStart
      || currentProjectId() !== projectIdAtStart
    ) {
      throw new Error('The save target changed while writing — nothing was adopted.');
    }

    // Save As on a draft uses the browser project's root. Other documents
    // keep the existing Save As placement beside their source.
    const created = await this._createDocument(
      requestedName,
      bytes,
      source.folder,
    );
    if (!created) throw new Error('There is no writable project to save into.');
    await this._noteDocumentRevisionOf(created.relPath, toArrayBuffer(bytes));
    const name = created.name;

    // The workspace now IS the new document: same op log, same bytes on screen,
    // a different file underneath. The base is re-pointed at it so the next save
    // is an ordinary in-place write rather than a second copy.
    const base: SceneBase = { kind: 'builtin', url: projectAssetUrl(created.relPath), label: name };
    const now = new Date().toISOString();
    const saved: RvScene = {
      id: created.documentId,
      name,
      base,
      createdAt: now,
      modifiedAt: now,
      schemaVersion: RV_SCENE_SCHEMA_VERSION,
      parentId: this._saved?.id,
      description: this._workspace.description,
      edits: { ops: [...this._ops], settings: { ...this._settings } },
    };
    this._workspace = {
      ...this._workspace,
      id: created.documentId,
      name,
      base,
      documentId: created.documentId,
      documentPath: created.relPath,
      documentProjectId: projectIdAtStart,
    };
    this._setBaseBytes(baseKeyOf(base), baseBytes);
    this._saved = saved;
    this._doc.setNameSilently(name);
    this._publishDocumentIdentity();
    this._doc.markSaved({ floor: floorAtBakeStart });
    markVariantsSaved(variants);
    if (projected && this._doc.opCount === floorAtBakeStart) await this._flushEditorDraft?.();
    // The file now holds what the resumed draft carried.
    this._clearDraftBacked();
    // See the in-place save for the conditional-cleanup rationale: ops that
    // arrived mid-bake are not in the copy, so their draft must survive.
    if (this._doc.opCount === floorAtBakeStart) {
      clearDraft(base);
      clearSceneDraft(created.documentId);
    } else {
      void this._autosaveBody();
    }
    this._viewer.currentScene = saved;
    updateUrlDocumentParam(created.documentId);
    followSavedCopy(sourceBase, this.documentIdentity(), this._handoverBase);
    // Save-as: the workspace IS the copy now, and the copy is what the user
    // will come back to (plan-478 R3-6). The source keeps its own, older ring
    // entry. For a draft, its source is retired below.
    this._recordRecentDocument(created.documentId, name, created.relPath);
    await source.retire(name, this._slotRevisions);
    // The one post-save step (plan-777 P8) — the same point as an in-place
    // save: identity → current scene → URL → recent entry, then this, then
    // `_notify()`. Retirement precedes its background rescan so the dashboard
    // lists the final manifest. Not inside `_createDocument`, which "New" shares.
    await this._finishSave(created.documentId, created.relPath, nativeOpeningId);
    this._notify();
    return created.documentId;
  }

  /** Revert to the last-saved state (or to bare base for fresh drafts). */
  async discard(clearFrames?: (shared: RvDraftFrameKey | null) => Promise<void>): Promise<void> {
    if (needsTermsForAction() && !await requireTermsForAction('Discard document changes')) throw new Error(TERMS_REFUSAL);
    this._refuseWhileReplacing('Discarding changes');
    // plan-546 AC 6 — the slot the autosave actually writes. For a DOCUMENT
    // that is `draft/<documentId>`, which neither spelling below names: without
    // it "Discard changes" reopened the document and resumed the very draft it
    // was meant to throw away. Dropped in both branches.
    // A switch's discard reloads the leaving document without superseding the pending request.
    const active = clearFrames && currentOpenIntent();
    const restore = active ? { openContext: { openId: active.id }, preserveDocumentOpen: true } : undefined;
    const documentDraft = this._workspace?.documentId ? this._bodySlots().draft : null;
    this._cancelAutosave();
    // A write already running would land after the drop and bring it back.
    if (this._autosaveInFlight) await this._autosaveInFlight;
    const shared = sharedDocumentFrame(this.documentIdentity());
    if (clearFrames) await clearFrames(shared);
    else if (shared) await clearDocumentDraft(shared);
    const dropDocumentDraft = async () => {
      if (!documentDraft) return;
      await (await sceneGlbIo()).dropSceneGlbBody(documentDraft);
      this._noteSlotRevision(documentDraft, null);
      if (this._bytesCache?.slot === documentDraft) this._bytesCache = null;
    };
    if (this._saved) {
      // Clear the per-saved-scene draft slot BEFORE re-opening — without
      // this, openScene would just restore the same draft we're trying to
      // throw away. Both slots: the op-log one for pre-phase-6 drafts still
      // in the field, and the GLB body that replaced it.
      clearSceneDraft(this._saved.id);
      await (await sceneGlbIo()).dropSceneGlbBody(`draft/${this._saved.id}`);
      this._noteSlotRevision(`draft/${this._saved.id}`, null);
      await dropDocumentDraft();
      this._baseBytes = null;
      await this.openScene(this._saved.id, restore);
    } else if (this._workspace) {
      const base = this._workspace.base;
      clearDraft(base);
      await (await sceneGlbIo()).dropSceneGlbBody(`draft/${baseKeyOf(base)}`);
      this._noteSlotRevision(`draft/${baseKeyOf(base)}`, null);
      await dropDocumentDraft();
      this._baseBytes = null;
      if (base.kind === 'builtin') await this.openBuiltin(base.url, base.label, restore);
      else if (base.kind === 'empty') await (restore ? this._openEmptyDraft(restore.openContext, true) : this.newEmpty());
      else await this.openScene(base.sceneId, restore);
    }
  }

  /**
   * Rename a document: the row's NAME and its FILE, at a stable id.
   *
   * ## Why the file moves too (plan-717 F6)
   *
   * Until plan-717 this changed `name` only, and moving the bytes was the tree's
   * `applyTreeMove` — "a different gesture with a different confirmation". That
   * split was the last place where a scene and a library asset were renamed by
   * two different mechanisms, and it left every renamed scene with a file called
   * after a name nobody uses any more. Now there is ONE rename: the display name
   * and the file name are the same string, and the `id` is what does not move —
   * which is precisely why a rename can no longer break a reference (F8).
   *
   * ## The order, and what each failure costs
   *
   *  1. **Probe the destination** through `planDocument` with the row's own path
   *     excluded. Nothing is written; a taken name yields a suffix rather than an
   *     overwrite.
   *  2. **Copy the bytes, create-only.** `expectedRevision: null` refuses a
   *     destination another writer created between the probe and the write.
   *  3. **Delete the original.** If THIS fails the rename is abandoned and
   *     reported: the row still points at the old file, both files exist, and the
   *     stray copy is adopted as its own document on the next scan. That is the
   *     same trade the cross-source move makes — "a duplicate is a tidy-up, a
   *     loss is not" — and it is why the row is repointed only after the delete.
   *  4. **The row**, through `applyManifestDelta`: durable-first and merging, so
   *     a second tab's rows are not overwritten by a snapshot captured before the
   *     copy, and nothing appears on screen that did not reach the disk.
   *     Browser storage keeps the source alias until the row commits, even when quota runs out.
   *
   * `id`, the draft slot (`draft/<documentId>`) and `?doc=` are id-based and are
   * untouched throughout; the open workspace is re-pointed at the new path so the
   * next in-place save writes the file it just renamed.
   *
   * A missing row is a no-op, exactly as a missing catalogue row was — the
   * dashboard can call this on a stale card without it throwing.
   */
  async rename(id: string, name: string): Promise<void> {
    if (needsTermsForAction() && !await requireTermsForAction('Rename document')) throw new Error(TERMS_REFUSAL);
    const row = this._documentRow(id);
    if (!row) return;
    const wanted = (name ?? '').trim();
    if (!wanted) return;

    const store = getProjectStore();
    const backend = store.getBackend();
    const { commitDocuments, documentFolderOf, finishBrowserRename, planDocument, safeDocumentFileName } =
      await import('../../project/rv-document-ops');

    // ── 1. Plan the destination. Nothing written yet. ──
    let target: { relPath: string; name: string } | null = null;
    if (backend?.writable && safeDocumentFileName(wanted) !== '') {
      const planned = await planDocument(backend, store.getProject(), wanted, {
        folder: documentFolderOf(row.path),
        exclude: row.path,
      });
      if (planned.relPath !== row.path) {
        target = { relPath: planned.relPath, name: planned.name };
      }
    }

    // ── 2./3. The bytes: copy, then delete. ──
    if (target && backend) {
      const record = await backend.readDocument(row.path).catch(() => null);
      const bytes = record?.bytes ?? null;
      if (!bytes) {
        // A row whose file is already gone renames its name and nothing else —
        // there is no byte to move and inventing one would create a document.
        target = null;
      } else {
        await backend.writeDocument(target.relPath, bytes, { expectedRevision: 'create' });
        try {
          // plan-2394 B1: remove exactly the bytes that were copied (a CONNECT folder compares).
          if (backend.kind !== 'browser') await backend.deleteDocument(row.path);
        } catch (e) {
          throw new Error(
            `"${row.name}" was copied to "${target.relPath}" but "${row.path}" could not be `
            + `removed (${e instanceof Error ? e.message : String(e)}). The rename was NOT `
            + 'recorded — the document still lives at its old path; delete the stray copy.',
          );
        }
      }
    }

    // ── 4. The row. ──
    const rowName = target?.name ?? wanted;
    const at = new Date().toISOString();
    const patch = (d: RvDocumentEntry): RvDocumentEntry => (
      d.id === row.id
        ? { ...d, name: rowName, ...(target ? { path: target.relPath } : {}), modifiedAt: at }
        : d
    );
    const written = await store.applyManifestDelta(current => {
      const rows = documentsOf(current);
      if (backend !== store.getBackend() || !rows.some(d => d.id === row.id && d.path === row.path)) throw new Error('The document changed. Select it again.');
      return { ...current, documents: rows.map(patch) };
    });
    if (target && backend?.kind === 'browser') {
      if (!written) throw new Error('The project manifest could not be written.');
      try { await finishBrowserRename(store, backend, row, patch(row)); }
      catch (error) { this.adoptDocumentRename(); throw error; }
    }
    if (written === null) {
      // No writable manifest to merge into (a read-only project, a backend with
      // neither a folder nor `writeManifest`). The display rename still lands
      // in memory, which is the behaviour this verb had before Phase 3.
      await commitDocuments(store, documentsOf(store.getProject()).map(patch));
    }

    if (this._workspace?.documentId === row.id) {
      let next: WorkspaceShell = { ...this._workspace, name: rowName };
      // Re-point the workspace only when it was bound to the file that moved:
      // `documentPath` is the binding, and a workspace whose base is something
      // else (a transient) must keep it.
      if (target && this._workspace.documentPath === row.path) {
        const base: SceneBase = { kind: 'builtin', url: projectAssetUrl(target.relPath), label: rowName };
        // The cached base bytes and the CAS precondition describe the SAME bytes
        // at a new address — re-key them, or the next save re-fetches and writes
        // unconditionally.
        const oldKey = baseKeyOf(this._workspace.base);
        if (this._baseBytes?.key === oldKey) this._setBaseBytes(baseKeyOf(base), this._baseBytes.bytes);
        this._moveDocumentRevision(row.path, target.relPath);
        next = { ...next, base, documentPath: target.relPath };
        if (this._saved) this._saved = { ...this._saved, base };
      }
      this._workspace = next;
      if (this._saved) {
        this._saved = { ...this._saved, name: rowName };
        this._viewer.currentScene = this._saved;
      }
      // The LIVING document carries the name too, and it is what both cards
      // render (`snap.name` on the editor side, `draft.name` here). Renaming
      // the row without it left the hero and the hierarchy card on the old
      // title until the next reload (field finding 2026-08-26). Silently,
      // because the file and the manifest row have already been written: this
      // adopts a completed rename, it does not author a new one, and
      // `renameDocument` would mark the document meta-dirty for it.
      this._doc.setNameSilently(rowName);
      // The cross-mode handle carries the NAME beside the id; a stale one makes
      // the editor announce a document nobody can find under that title.
      this._publishDocumentIdentity();
    }
    // The recents ring holds a RECORDED path (plan-482 §2.7), and this verb has
    // just made that copy wrong. Outside the workspace block on purpose: the
    // renamed document need not be the one that is open — the ring's whole
    // point is telling two same-named rows in different folders apart, and a
    // stale path in the middle of the list is exactly the lie the field exists
    // to prevent. Only the path moves; order, mode and `openedAt` stay, because
    // a rename is not an open. No manifest is loaded for this: the id comes
    // from the row that was just written and the project is the open one.
    if (target) {
      retagRecentDocumentPath(store.getProject()?.id, row.id, target.relPath, store.getSourceKey());
    }
    this._notify();
  }

  /**
   * Create an empty DOCUMENT **without** opening it.
   *
   * `newEmpty()` is the other half of this pair and replaces the workspace,
   * which is the right gesture from the viewport but the wrong one from the
   * Projects dashboard: there the user is cataloguing, not switching. Creating
   * the file first lets them name it and choose when to leave the screen.
   *
   * Returns the new documentId so the caller can select the card it just made.
   *
   * Throws when there is nowhere to put it. Since Phase 1 that means a genuinely
   * read-only deploy and nothing else — a browser without a folder project has
   * "My Workspace" — so the honest answer is an error the UI can show, not the
   * catalogue row this used to fall back to (plan-716 F1, Phase 6).
   */
  async createEmpty(name = 'Untitled', folder?: string): Promise<string> {
    if (needsTermsForAction() && !await requireTermsForAction('Create document')) throw new Error(TERMS_REFUSAL);
    const created = await this._createDocument(name, undefined, folder);
    if (!created) throw new Error('There is no writable project to create a document in.');
    this._notify();
    return created.documentId;
  }

  /**
   * Copy a document next to itself.
   *
   * A copy of the FILE, not of the open workspace: duplicating the scene you are
   * editing gives you the last SAVED state, which is what every other duplicate
   * verb in this product means and what the deleted row path did too (it cloned
   * the stored row, never `_ops`).
   */
  async duplicate(id: string): Promise<string> {
    if (needsTermsForAction() && !await requireTermsForAction('Duplicate document')) throw new Error(TERMS_REFUSAL);
    const row = this._documentRow(id);
    if (!row) throw new Error(`Document ${id} not found`);
    const { duplicateDocument } = await import('../../project/rv-document-ops');
    const copy = await duplicateDocument(getProjectStore(), row.id);
    this._notify();
    return copy.documentId;
  }

  /**
   * Delete a document.
   *
   * A RETIRE, not an erase: the row goes and the bytes move to `.trash/` — see
   * `retireDocument` for why a delete gesture in this codebase is recoverable.
   */
  async delete(id: string): Promise<void> {
    if (needsTermsForAction() && !await requireTermsForAction('Delete document')) throw new Error(TERMS_REFUSAL);
    const row = this._documentRow(id);
    if (!row) throw new Error(`Document ${id} not found`);
    const wasActive = this._saved?.id === id || this._workspace?.documentId === row.id;
    const { retireDocument } = await import('../../project/rv-document-ops');
    await retireDocument(getProjectStore(), row.id);
    // The draft body of a deleted document has nothing left to belong to.
    await (await sceneGlbIo()).dropSceneGlbBody(`draft/${row.id}`).catch(() => {});
    this._slotRevisions.delete(`draft/${row.id}`);
    // The dead per-saved-scene slot of an earlier release, swept under the id
    // the caller used: an alias-resolved delete must still reach the key the
    // pre-migration session wrote.
    clearSceneDraft(id);
    if (row.id !== id) clearSceneDraft(row.id);
    if (wasActive) {
      this._documentOpenState.intent = 'resume';
      this._workspace = null;
      this._saved = null;
      this._installOps([], []);
      this._viewer.currentScene = null;
      // The deleted document is no longer what is on screen (stability test
      // 2026-12-09, B1); the builtin fallback publishes its own identity.
      setOpenDocumentBase(null);
      const fb = this._builtins[0];
      if (fb) await this.openBuiltin(fb.url, fb.label);
      else await this._viewer.loadEmptyScene();
    }
    this._notify();
  }

  /**
   * Drop a scheduled (debounced) draft autosave without writing it.
   *
   * For a FORCED project switch (MCP `web_project_open` with `force=true`, the
   * agent's "Discard"): the timer must not fire while the switch runs, because
   * by then the draft scope belongs to the arriving project and the old
   * document's body would be written into it. The edits stay in memory — if the
   * switch fails, the next change schedules the autosave again. Returns whether
   * a write was pending.
   */
  cancelPendingAutosave(): boolean {
    const pending = this._draftAutosaveTimer !== null;
    this._cancelAutosave();
    return pending;
  }

  /**
   * Unload the working document after a SUCCESSFUL project switch (decision
   * Thomas, 2026-11-13: "when switching the project, unload the model").
   *
   * A project switch used to leave the previous project's document on screen
   * and in `?doc=`: the activity bar named the new project while the viewport,
   * the URL and every later autosave still belonged to the old one. The switch
   * itself never asked the viewer for anything; this is the one step that does.
   *
   * Preconditions are the CALLER's (`unloadAfterProjectSwitch`): the switch has
   * already gone through the unsaved-work guard (the dashboard's dialog, MCP's
   * refusal / `force`), and it succeeded — a failed switch never reaches here,
   * so its model stays. What this method guarantees:
   *
   *  - **nothing is written.** A pending draft autosave is CANCELLED, not
   *    flushed: the draft scope already belongs to the new project, so a flush
   *    here would write the old document's body into it (contract
   *    documents-projects 6/7 — no write without its own expectation, no third
   *    save case);
   *  - **the existing teardown, not a new one.** The same steps `delete()` takes
   *    for an active document without a fallback: workspace, op log and current
   *    scene cleared, then `RVViewer.loadEmptyScene()` — `clearModel()`, which
   *    fires `model-cleared` and releases placements through the one
   *    `PlacementInstancer` path (bake-picking 2/11, plugins 4);
   *  - `?doc=` (and `?scene=` / `?model=`) leave the address bar, so a reload
   *    resolves the NEW project's start instead of the old document.
   *
   * Refused (nothing touched) while the asset editor holds a projection of this
   * document or while the document's file is being replaced: both own the tree
   * on screen, and tearing it down under them is the half-switch this verb
   * exists to end.
   */
  async unloadForProjectSwitch(inherited?: DocumentOpenContext): Promise<ProjectSwitchUnloadOutcome> {
    const previousDoc = this._workspace?.documentId ?? null;
    if (this._projectionSuspended) return { unloaded: false, previousDoc, reason: 'editor-projection' };
    if (this._replaceLock) return { unloaded: false, previousDoc, reason: 'replacing' };
    const openContext = inherited ?? { openId: beginIntent({ kind: 'project-switch', label: 'project switch' }).id };
    assertOwns(openContext);
    await (await import('./scene-stale-draft')).resetForProjectSwitch(this._documentOpenState, () => owns(openContext));
    assertOwns(openContext);
    // Stability test 2026-12-09, B1: the cross-mode "what is on screen" handle
    // must not outlive the document. Left standing, the dashboard took a card of
    // the arriving project with the same id for "already open", closed itself
    // and left the user on the empty scene.
    setOpenDocumentBase(null);
    if (!this._workspace && !this._viewer.currentModelUrl) {
      updateUrlDocumentParam(null);
      return { unloaded: false, previousDoc, reason: 'nothing-loaded' };
    }
    this._cancelAutosave();
    this._workspace = null;
    this._saved = null;
    this._draftBacked = false;
    this._baseBytes = null;
    this._baseComponentKeys = null;
    this._bytesCache = null;
    this._installOps([], []);
    this._viewer.currentScene = null;
    this._loading = true;
    try {
      await this._viewer.loadEmptyScene();
    } finally {
      if (owns(openContext)) this._loading = false;
    }
    assertOwns(openContext);
    if (this._bodyObjectUrl) {
      URL.revokeObjectURL(this._bodyObjectUrl);
      this._bodyObjectUrl = null;
    }
    this._installAssetSourceRelease(null);
    updateUrlDocumentParam(null);
    this._notify();
    this._openOwner.commit(this._captureWorkspace());
    return { unloaded: true, previousDoc };
  }

  // ─── GLB bake ───────────────────────────────────────────────────────

  /**
   * Write the working scene's property overrides INTO a copy of its base GLB,
   * then adopt that GLB as the new baseline.
   *
   * The point is portability: after this the configuration travels with the
   * file. A signal binding made here survives a cleared localStorage, a
   * different browser, and a customer who only ever receives the `.glb`.
   *
   * The geometry is not re-encoded — only the JSON chunk is rewritten (see
   * `rv-scene-glb-bake.ts`). Structural edits (planner placements, added or
   * moved nodes, connections) cannot be expressed as node extras, so a scene
   * carrying any of them is refused rather than half-baked.
   *
   * Must be called from a user gesture — a folder project prompts for File
   * System Access permission.
   */
  async saveSettingsIntoModel(name: string): Promise<SaveSettingsIntoModelOutcome> {
    if (needsTermsForAction() && !await requireTermsForAction('Save settings into model')) throw new Error(TERMS_REFUSAL);
    requireSharedModelExportAllowed();
    // The WHOLE transaction runs inside the op queue, not just a drain in front
    // of it. Fetching 35 MB and writing it back takes seconds, and `applyOp` /
    // `undo` / `redo` all queue here — draining first and then working outside
    // would let an edit land mid-flight, be visibly applied, and then be erased
    // by the empty op log this method installs at the end.
    const refused = this._replaceRefusal('Saving settings into the model');
    if (refused) return Promise.reject(refused);
    await whenDocumentSettled(this);
    return this._enqueueResult(() => this._saveSettingsIntoModel(name));
  }

  private async _saveSettingsIntoModel(name: string): Promise<SaveSettingsIntoModelOutcome> {
    const { describeStructuralEdits, sanitizeModelFileName, uniqueModelFileName, writeSettingsIntoModel } = await import('./scene-store-settings-save');
    const workspaceAtStart = this._workspace;
    if (!workspaceAtStart) return { kind: 'error', message: 'No scene is open.' };

    const base = workspaceAtStart.base;
    if (base.kind !== 'builtin') return { kind: 'no-model-base' };

    // The WHOLE log, markers included: an integrated reference is structural (plan-2492),
    // and so is a return from the editor (plan-2624, until plan-576).
    const edits = materialise(this._ops);
    const blocking = this._ops.some((op) => op.kind === 'editorReturn')
      ? ['changes made in the editor ("Return from editor" in the history)']
      : describeStructuralEdits(edits);
    if (blocking.length > 0) return { kind: 'structural-ops', details: blocking };
    if (Object.keys(edits.overlay.nodes).length === 0) return { kind: 'nothing-to-save' };

    // Same guard sequence as `saveAssetToCustomLibrary` — the distinction
    // between "no project", "read-only project" and "browser cannot do folder
    // projects" is what makes the message actionable.
    const backend = getProjectStore().getBackend();
    const projectIdAtStart = currentProjectId();
    if (!backend) return { kind: 'no-writable-project', reason: 'No project is open.' };
    if (!backend.writable) {
      return {
        kind: 'no-writable-project',
        reason: backend.kind === 'bundled'
          ? 'This project ships with the application and cannot be written to. Create or open your own project to save into a model.'
          : 'The open project is read-only.',
      };
    }
    if (backend.kind === 'folder' && !isFileSystemAccessSupported()) return { kind: 'unsupported' };

    const registry = this._viewer.registry;
    if (!registry) return { kind: 'error', message: 'No model is loaded.' };

    this._busy = true;
    this._notify();
    // Set once the blob is on disk. Any later failure has to take it back down
    // again — an orphan in `models/` looks exactly like a finished delivery.
    let writtenPath: string | null = null;
    try {
      // The deduplicated name is the ONLY name from here on: reporting the
      // requested one would tell the user about a file that does not exist.
      const fileName = uniqueModelFileName(
        documentsOf(getProjectStore().getProject()),
        `${sanitizeModelFileName(name)}.glb`,
      );
      const relPath = `models/${fileName}`;

      // Re-fetched rather than retained: holding a 35 MB source buffer for the
      // lifetime of every model is exactly the double-buffering that caused
      // out-of-memory blank scenes on mobile (see `loadAndPrepareGLTF`). This is
      // a rare, explicit action, so one fetch is the better trade — and
      // `expectedNames` below covers the risk that fetch brings back a
      // different file than the one the node indices were captured from.
      const response = await fetch(base.url);
      if (!response.ok) throw new Error(`Could not read the model file (${response.status}): ${base.url}`);
      const source = await response.arrayBuffer();

      const result = writeSettingsIntoModel(
        source,
        edits.overlay,
        (path) => registry.getGltfNodeIndex(path),
        { expectedNames: registry.getGltfNodeNames() },
      );

      // `expectedRevision: null` — create only (plan-709 §2.3, path 4). The
      // name was just deduplicated against the project snapshot, and this closes the
      // window between that listing and this write: if anything is at the path
      // by now the write is refused instead of silently replacing a file the
      // dedup was there to protect.
      await backend.writeDocument(
        relPath,
        result.glb,
        { expectedRevision: 'create' },
      );
      writtenPath = relPath;
      const label = fileName.replace(/\.glb$/i, '');
      const recordCreation = () => getProjectStore().addCreatedDocument(backend, projectIdAtStart, relPath, label);

      // Scene loads do NOT go through the op queue, so the user can still have
      // switched scenes while we fetched and wrote. Adopting now would install
      // this model over whatever they moved to. The file stays (it is valid and
      // named after their scene); only the adoption is abandoned.
      //
      // Project and backend are checked for the same reason and by the same
      // rule as `_save` (plan-709 §2.2.1-1) — a scene switch inside the project
      // is not the only way the destination can move under a multi-second write.
      if (
        this._workspace !== workspaceAtStart
        || getProjectStore().getBackend() !== backend
        || currentProjectId() !== projectIdAtStart
      ) {
        writtenPath = null;
        if (getProjectStore().getBackend() === backend && currentProjectId() === projectIdAtStart) await recordCreation();
        return { kind: 'scene-changed', fileName, relPath };
      }

      // Same reference the Projects dashboard uses to open a project model
      // (`ProjectsDashboardHost.openModel`): the asset's PATH, not a URL for it
      // (plan-709 §2.5). `_resolveLoad` turns it into bytes — or, where the
      // file names siblings, into a URL it then owns and releases. The previous
      // form resolved an object URL here and dropped its `release()`.
      //
      // Adopting the new file as the base reloads from the bytes we just wrote,
      // which is also the cheapest possible proof that the result is loadable —
      // a file that cannot be resolved back fails the open, loudly, below.
      // `openBuiltin` gives the empty op log and the fresh draft slot for free.
      await this.openBuiltin(projectAssetUrl(relPath), label);
      writtenPath = null; // adopted — the file is the scene's base now, never roll it back
      await recordCreation();
      // A create-only new document: its picture is the model that just loaded
      // from it (plan-776 F3). Rendered once the placements have settled. The
      // store has registered the new ID before the scan. As before, `finishDocumentSave`
      // resolves the row by path and announces with its id when available.
      await (this._viewer as { whenSceneReady?: () => Promise<void> }).whenSceneReady?.();
      await this._finishSave(null, relPath);
      // The old base's autosave snapshot still holds the ops we just wrote in;
      // left alone it would re-apply them on top of the new model next time
      // that base is opened.
      clearDraft(base);

      // The camera preset lives outside the model file, keyed by model URL —
      // carry it across by hand rather than refuse over it.
      if (edits.cameraStart) {
        const key = deriveModelKey(this._viewer.currentModelUrl);
        if (key) saveStartPos(key, edits.cameraStart);
      }

      return {
        kind: 'saved',
        fileName,
        relPath,
        nodes: result.nodes,
        fields: result.fields,
        signatureDropped: result.signatureDropped,
      };
    } catch (e) {
      console.error('[scene-store] saving settings into the model failed:', e);
      if (writtenPath) {
        // Best-effort: a failed run must not leave a file that looks finished.
        try { await backend.deleteDocument(writtenPath); } catch (cleanup) {
          console.warn('[scene-store] could not remove the partially written model:', cleanup);
          return {
            kind: 'error',
            message: `${e instanceof Error ? e.message : String(e)} — and "${writtenPath}" could not be removed; delete it by hand.`,
          };
        }
      }
      return { kind: 'error', message: e instanceof Error ? e.message : String(e) };
    } finally {
      this._busy = false;
      this._notify();
    }
  }

  // ════════════════════════════════════════════════════════════════════
  // Op API — applyOp / undo / redo / transactions
  // ════════════════════════════════════════════════════════════════════

  /**
   * Route declared root-component fields to scene extras, then apply through
   * the document's single-flight queue. The `canApply` gate drops ops while
   * a load is replaying canonical state.
   *
   * If a transaction is open, the op is buffered instead of pushed onto the
   * log; the composite is committed by `endTransaction`.
   *
   * plan-2516: a scene composite (`makeSceneComposite`) is accepted as ONE step —
   * how a point move with its angles reaches the atomic transform-commit path.
   */
  applyOp(op: RvScenePrimitiveOp | RvCompositeOp, options?: import('../../ops/rv-document').RvApplyOptions): Promise<void> {
    if (runLeaseBlocker()) return Promise.reject(new Error('experiment-running'));
    const refused = this._replaceRefusal('Applying an edit');
    if (refused) return Promise.reject(refused);
    return this._doc.applyOp(routeRootComponentField(op, this._viewer?.registry), options);
  }

  /** {@link applyOp} with the op planned in its queue slot (plan-2343); null = dropped. */
  applyPlanned<T>(plan: () => { op: RvScenePrimitiveOp | RvCompositeOp | null; result: T },
    opts?: { ownEntry?: boolean }): Promise<T | null> {
    if (runLeaseBlocker()) return Promise.reject(new Error('experiment-running'));
    const refused = this._replaceRefusal('Applying an edit');
    if (refused) return Promise.reject(refused);
    return this._doc.applyPlanned(plan, opts);
  }

  /** Undo the last op (down to the baseline floor). */
  undo(): Promise<void> {
    if (runLeaseBlocker()) return Promise.reject(new Error('experiment-running'));
    const refused = this._replaceRefusal('Undo');
    if (refused) return Promise.reject(refused);
    return this._doc.undo();
  }

  /** Redo the most-recently undone op. */
  redo(): Promise<void> {
    if (runLeaseBlocker()) return Promise.reject(new Error('experiment-running'));
    const refused = this._replaceRefusal('Redo');
    if (refused) return Promise.reject(refused);
    return this._doc.redo();
  }

  // ─── Replace from outside (plan-527, ported for plan-764) ────────────────────────────────

  /** False while a load or a replace holds the document: an op queued now would be dropped (`canApply`). */
  get acceptsOps(): boolean {
    return !this._loading && this._replaceLock === null;
  }

  /** What holds the document — a replace, or a pending return from the editor (plan-2624) — or null. */
  get replaceLockOwner(): DocumentLockOwner | null {
    if (this._replaceLock) return { kind: 'replace', startedAt: this._replaceLock.startedAt };
    // Until the scene shows the returned state; after that only a load still waits for its draft.
    const owed = this._returnOwed;
    return owed && !owed.shown ? { kind: 'editor-return', startedAt: owed.startedAt } : null;
  }

  /**
   * Take the document for a replace from outside (`rv-document-replace`), or fail — never wait for a
   * second replace.
   *
   * Acquired ON the op queue (the scene write serialisation `save()` uses), so
   * a save, a settings write or an op already queued finishes first, and
   * everything queued after it finds the lock and is refused. The long work of
   * a replace (fetch, parse, write, reload) runs OUTSIDE the queue on purpose:
   * the reload itself goes through `_loadIntoWorkspace`, which must not wait
   * for a queue the replace is holding.
   *
   * Deliberately NOT refused under the lock (assessed in the plan-764 port, an
   * open point for plan-764, not an oversight): `discardStaleDraft` (touches
   * only set-aside drafts, never the open document), `setHistoryInterceptor`
   * (configuration), `begin/end/abortTransaction` (`applyOp` is refused and
   * `canApply` is the floor). Also NOT refused, as on the plan-527 branch:
   * switching documents mid-replace (`openDocument` / `openScene` /
   * `newEmpty`). The lock remembers the document that was open when it was
   * taken, and {@link reloadOpenDocumentForReplace} refuses to reload any other
   * one (LOP #180, user decision 2026-10-16): after such a switch the replaced
   * file stays written, the newly opened document and its draft stay as they
   * are, and the replace reports `document-switched`.
   *
   * @returns the token for {@link unlockReplace}, or null when a replace
   *   already holds the document.
   */
  tryLockForReplace(): Promise<DocumentLockToken | null> {
    return this._doc.runExclusive(async () => {
      // Held already — by a replace, or by a pending return from the editor (plan-2624).
      if (this.replaceLockOwner) return null;
      const generation = ++this._replaceGeneration;
      const token = Symbol(`rv-scene-replace:${generation}`);
      this._cancelAutosave();
      this._replaceLock = {
        token, generation, startedAt: Date.now(), documentId: this._workspace?.documentId ?? null,
      };
      this._notify();
      return { kind: 'replace' as const, token, generation };
    });
  }

  /** Release the replace lock — only for the token that holds it (else a warned no-op). */
  unlockReplace(token: DocumentLockToken | null | undefined): void {
    const held = this._replaceLock;
    if (!held) return;
    if (!token || token.token !== held.token || token.generation !== held.generation) {
      console.warn('[scene-store] unlockReplace ignored — the token does not hold the replace lock.');
      return;
    }
    this._replaceLock = null;
    this._notify();
  }

  /** Does `token` hold the replace lock right now? */
  holdsReplaceLock(token: DocumentLockToken | null | undefined): boolean {
    const held = this._replaceLock;
    return !!held && !!token && token.token === held.token && token.generation === held.generation;
  }

  /**
   * Does a draft exist for `documentId` — whether or not it is the open one?
   *
   * The F10 check of plan-527 step 3: a body draft slot (`draft/<id>`, what the
   * autosave writes and `_resolveLoad` prefers over the file on the next open),
   * or — for the open document — a debounced draft write of unsaved work that
   * has not run yet.
   * Pushed bytes must never silently win over work that is sitting in a draft.
   * A slot that cannot be read is answered as "a draft exists" — the refusal is
   * the safe direction.
   */
  async hasDocumentDraft(documentId: string): Promise<boolean> {
    if (!documentId) return false;
    // A scheduled write counts only while there is work in it: after a save the
    // timer is still armed, but its job is to DROP the draft of a clean document.
    if (this._workspace?.documentId === documentId && this._draftAutosaveTimer !== null && this._doc.dirty) {
      return true;
    }
    try {
      const io = await sceneGlbIo();
      const slot = `draft/${documentId}`;
      if (io.sceneGlbBodyRevision) return (await io.sceneGlbBodyRevision(slot)) !== null;
      return (await io.readSceneGlbBody(slot)) !== null;
    } catch {
      return true;
    }
  }

  /**
   * Reload the open document from its (just replaced) file, keeping the
   * camera — the open-document half of a replace from outside (plan-527 F4).
   *
   * Only for the holder of the replace lock. The pushed bytes are a new clean
   * starting point, so the draft is dropped and the undo history starts empty
   * (`_loadIntoWorkspace` installs an empty log for a fresh draft scene); the
   * document's camera preset is neither applied nor persisted — the camera the
   * user had before the push is put back after the load AND again once the
   * placements have settled (their arrival may refit the view).
   *
   * LOP #180: when the open document is not the one the lock was taken on (the
   * user switched documents while the replace ran), nothing is reloaded and no
   * draft is touched — the answer is `'document-switched'`.
   */
  async reloadOpenDocumentForReplace(token: DocumentLockToken): Promise<'reloaded' | 'document-switched'> {
    if (!this.holdsReplaceLock(token)) {
      throw new Error('reloadOpenDocumentForReplace needs the replace lock.');
    }
    const ws = this._workspace;
    const documentId = ws?.documentId;
    if ((documentId ?? null) !== this._replaceLock!.documentId) return 'document-switched';
    if (!ws || !documentId) throw new Error('No document is open.');
    const openContext = { openId: currentOpenIntent()?.id ?? this._viewer.documentOpenId };
    const row = this._documentRow(documentId);
    const path = row?.path ?? ws.documentPath;
    if (!path) throw new Error(`Document ${documentId} has no file path.`);
    const name = ws.name || row?.name || documentId;
    const camera = captureSceneCamera(this._viewer);

    this._cancelAutosave();
    const slot = `draft/${documentId}`;
    await (await sceneGlbIo()).dropSceneGlbBody(slot).catch(() => {});
    if (!owns(openContext) || this._workspace !== ws) return 'document-switched';
    this._slotRevisions.delete(slot);
    clearSceneDraft(documentId);
    // The base bytes are the PREVIOUS file; the next bake must read the new one.
    this._baseBytes = null;

    const base: SceneBase = { kind: 'builtin', url: projectAssetUrl(path), label: name };
    try { await this._loadIntoWorkspace(makeDraftScene(base, name), null, {
      document: { id: documentId, path },
      keepCamera: true, openContext,
    }); } catch (error) { if (!owns(openContext)) return 'document-switched'; throw error; }
    if (!owns(openContext)) return 'document-switched';
    restoreSceneCamera(this._viewer, camera);
    try {
      await (this._viewer as { whenSceneReady?: () => Promise<void> }).whenSceneReady?.();
    } catch { /* never rejects by contract — and a camera restore is no reason to fail */ }
    if (!owns(openContext)) return 'document-switched';
    restoreSceneCamera(this._viewer, camera);
    this._notify();
    return 'reloaded';
  }

  /** The refusal a mutation gets while a replace holds the document, or null. */
  private _replaceRefusal(what: string): DocumentLockedError | null {
    const owner = this.replaceLockOwner;
    return owner ? new DocumentLockedError(owner, documentLockedMessage(owner, what)) : null;
  }

  private _refuseWhileReplacing(what: string): void {
    const refused = this._replaceRefusal(what);
    if (refused) throw refused;
  }


  /**
   * Route undo/redo of journaled entries (`meta.journalId`, plan-590 signal
   * rename) to `interceptor` — the signal-rename coordinator. {@link undo} and
   * {@link redo} reach it through the document before anything is applied.
   * `null` removes it.
   */
  setHistoryInterceptor(interceptor: RvHistoryInterceptor | null): void {
    this._doc.setHistoryInterceptor(interceptor);
  }

  canUndo(): boolean { return this._doc.canUndo(); }
  canRedo(): boolean { return this._doc.canRedo(); }

  describeUndo(): string | null { return this._doc.describeUndo(); }
  describeRedo(): string | null { return this._doc.describeRedo(); }

  /**
   * Begin a transaction. Subsequent `applyOp` calls accumulate into a
   * composite; commit on `endTransaction`. Reference-counted depth — nested
   * transactions commit when the OUTER one ends.
   */
  beginTransaction(label: string): TransactionToken {
    return this._doc.beginTransaction(label);
  }

  /** Commit (push the composite op). Empty transactions become no-ops. */
  endTransaction(token: TransactionToken): Promise<void> {
    return this._doc.endTransaction(token);
  }

  /**
   * Abandon the transaction and ROLL BACK everything it applied.
   *
   * Stronger than it used to be. This method previously discarded the buffer and
   * left the forward applies standing, documented as "caller is responsible for
   * any rollback" — a contract no caller ever honoured, and the mechanism behind
   * a scene that disagrees with its own history. The unified document rolls back
   * (plan-703 Phase 1), so the returned promise is now worth awaiting.
   */
  abortTransaction(token: TransactionToken): Promise<void> {
    return this._doc.abortTransaction(token);
  }

  /** RAII helper. */
  async withTransaction<T>(label: string, fn: () => T | Promise<T>,
    opts?: import('../../ops/rv-document').RvTransactionOptions): Promise<T> {
    return this._doc.withTransaction(label, fn, opts);
  }

  private _afterOpsChanged(): void {
    // Settle the marker cache before retaining the basis and scheduling a save.
    this._baseSwitch?.reconcile();
    // The first grid edit replaces the legacy save default with its authored basis.
    // Keep that basis after undo removes the op, so absence survives the next save.
    const before = sceneSettingsBeforeOps(opsAfterBaseSwitch(this._ops));
    if ('gridSizeMm' in before) {
      if (before.gridSizeMm === null) delete this._settings.gridSizeMm;
      else this._settings.gridSizeMm = before.gridSizeMm;
    }
    if (needsTermsForAction()) { this._notify(); return; }
    // plan-711 §2.4 — before every other gate, and deliberately not inside one:
    // a document going clean is exactly what a save does, and a save is also
    // the moment the suspension may still be on (the editor's Save button
    // routes here). The record has to go with the work it described.
    this._dropSharedDraftIfClean();
    // A transient workspace edits freely and persists nothing (plan-386 §2.5,
    // F7). Note where the gate sits: the timer is never even scheduled, so
    // there is no window in which a workspace switch could let a pending write
    // land on the next scene's slot. Undo/redo, dirty state and the op log all
    // keep working — they live in memory and always did.
    //
    // This one `return` covers every persistence path the autosave has,
    // including the ones plan-397 added after this plan was written:
    // `_autosaveBody()` (the GLB body via ProjectBackend/OPFS) and the
    // `dropSceneGlbBody` housekeeping branch. Gating the old `writeDraft` call
    // alone would have missed both.
    if (this._workspace?.transient) {
      this._notify();
      return;
    }
    // plan-2677 F6 — `?fresh=1` left the document's draft unread and never overwrites it; Save stays explicit.
    // plan-2852 P1b A: a session-only page schedules no write for ANY workspace (no timer, nothing to flush).
    if (isSessionOnly() || (this._workspace?.documentId && isFreshLoad())) { this._notify(); return; }
    // plan-711 R2-Q1 — the same gate, one reason further out: while another
    // projection of this document is on screen, a bake from here would write a
    // body baked against the wrong tree AND drop the editor's ops (Spike (b)).
    // The work is remembered instead and flushed by
    // `endProjectionHandover()`, with the new bake source in place.
    if (this._projectionSuspended) {
      this._projectionDeferredWrite = true;
      this._notify();
      return;
    }
    // Schedule draft autosave (debounced). The slot we write to depends on
    // whether the workspace is anchored to a saved scene:
    //   • _saved != null → per-saved-scene slot (rv-scenes/scene-draft/<id>)
    //                       so reload via openScene resumes correctly.
    //   • _saved == null → per-base slot (rv-scenes/draft/<baseKey>) so
    //                       reload via openBuiltin resumes correctly.
    if (this._draftAutosaveTimer !== null) clearTimeout(this._draftAutosaveTimer);
    this._draftAutosaveTimer = window.setTimeout(() => {
      this._draftAutosaveTimer = null;
      if (!this._workspace) return;
      const saved = this._saved;
      if (this.canUndo() || this.canRedo() || !saved || isVariantsDirty()) {
        // There's edit content beyond baseline OR we're a fresh draft —
        // persist for tab-close survival. Since phase 6 this is a GLB body in
        // OPFS / the project folder, not an op log in localStorage: the write
        // is fire-and-forget on the timer, and its failures are reported by
        // `_autosaveBody` rather than thrown into a timeout callback.
        void this._autosaveBody();
      } else {
        // Workspace is in pristine saved state — drop the draft body. (No
        // matching clear for the base slot here: a saved workspace's base slot
        // belongs to fresh built-in drafts of that base, not to us.)
        void sceneGlbIo().then(io => io.dropSceneGlbBody(`draft/${saved.id}`));
        this._noteSlotRevision(`draft/${saved.id}`, null);
      }
    }, DRAFT_AUTOSAVE_DEBOUNCE_MS);
    this._notify();
  }

  private _cancelAutosave(): void {
    if (this._draftAutosaveTimer !== null) {
      clearTimeout(this._draftAutosaveTimer);
      this._draftAutosaveTimer = null;
    }
  }

  /**
   * Stop this store touching anything, and release what it holds.
   *
   * A discarded store used to be harmless — its pending autosave wrote an op
   * log to a key nobody read again. Since phase 6 that timer writes a GLB body
   * to a shared slot, so a store that outlives its usefulness by two seconds
   * can overwrite the body of whatever replaced it. It also holds the base
   * bytes and an object URL, neither of which the garbage collector can take
   * back on its own.
   */
  dispose(): void {
    if (viewerSceneStores.get(this._viewer) === this) viewerSceneStores.delete(this._viewer);
    this._releaseSessionProbe?.();
    this._releaseSessionProbe = null;
    experimentSyncStores.delete(this);
    this._cancelAutosave();
    if (this._bodyObjectUrl) {
      URL.revokeObjectURL(this._bodyObjectUrl);
      this._bodyObjectUrl = null;
    }
    // The other unowned-URL slot (plan-709 §2.5): a project asset that needed a
    // real URL because it names sibling files. Released exactly once, here.
    this._installAssetSourceRelease(null);
    this._baseBytes = null;
    this._baseComponentKeys = null;
    this._listeners.clear();
  }

  // ─── The GLB write (plan-397 phase 6) ───────────────────────────────

  /**
   * Bake the workspace's edits into its base bytes and store the result.
   *
   * THE production caller of `bakeIntoGlb()` — the one phase 4 built and
   * deliberately left unwired until there was somewhere to put the result.
   *
   * The log only describes edits since the effective base. An untouched
   * camera preset stays in those bytes, just as on explicit save.
   */
  private async _writeBody(slot: string, expectedRevision?: string | null): Promise<string | null> {
    if (!this._workspace) return null;
    // TEMP open-perf instrumentation — an in-flight body write (bake + CAS +
    // IndexedDB) is invisible work that can race a scene open on the main thread.
    const perfT0 = performance.now();
    try { return await this._writeBodyInner(slot, expectedRevision); } finally {
      debug('perf', `[open-perf] _writeBody "${slot}"`, {
        totalMs: Math.round(performance.now() - perfT0),
      });
    }
  }

  private async _writeBodyInner(slot: string, expectedRevision?: string | null): Promise<string | null> {
    if (needsTermsForAction()) return null;
    if (!this._workspace) return null;
    // plan-711 §2.4 — the floor is read BEFORE the bake, for the same reason
    // `_save` reads its own before `_commitBody`: an op that arrives while the
    // bytes are being produced is NOT in them, and a stamp claiming otherwise
    // would tell a later recovery to skip an op nobody ever wrote.
    const floorAtBakeStart = this._doc.opCount;
    // Safety net, not the mechanism. The mechanism is `_afterOpsChanged`, which
    // never schedules a write for a transient workspace; this refuses one that
    // reaches here by another route. `save()`/`saveAs()` clear the flag *before*
    // committing, because converting to persistent is exactly what they mean.
    if (this._workspace.transient || isSessionOnly()) return null;
    // plan-546 AC 1 — read with the floor, before the bake: the file revision
    // these bytes are based on is the one known when the bake starts.
    let baseSha = this._draftBaseShaFor(slot);
    const source = await this._ensureBaseBytes();
    if (!source) return null;
    if (baseSha === undefined && slot.startsWith('draft/builtin:')) {
      baseSha = await (await import('./rv-url-draft-freshness')).urlDraftBaseSha(this._workspace, this._workspace.base, slot);
    }

    const registry = this._viewer.registry;
    if (!registry) return null;

    const { bakeIntoGlb, makeRegistryBakeResolver } = await import('./rv-scene-glb-bake');
    const edits = materialise(opsAfterBaseSwitch(this._ops));
    const frames = this._viewer.lastLoadResult?.composition?.frames ?? [];
    const result = await bakeIntoGlb(
      source,
      edits,
      makeRegistryBakeResolver(registry, frames),
      {
        expectedNames: registry.getGltfNodeNames(),
        settings: { ...this._settings },
        rootComponentBase: this._rootComponentBase,
        // plan-780 R4: references are written by id in the document's own project.
        documentScope: this._viewer.currentModelScope ?? null,
        // plan-641 M5: the document's macros (undefined = keep what the bytes hold).
        macros: macrosForEmbed(this._doc),
      },
    );
    for (const warning of result.warnings) console.warn('[scene-store]', warning);

    const written = await (await sceneGlbIo()).writeSceneGlbBody({
      sceneId: slot,
      name: this._workspace.name,
      glb: result.glb,
      expectedRevision,
      createdAt: this._workspace.createdAt,
      ...(baseSha ? { baseSha } : {}),
    });

    // plan-703 §2.5 — the imprint hangs HERE, on the persistence step, and not
    // on the op that created the placement. A transient placement (the
    // `rv-share-escalate` path) never reaches this line, so it stays unnamed
    // without that module needing to know the rule exists. Awaited but never
    // fatal: the bytes are already on disk, and the store swallows its own
    // failures.
    await getProjectStore().mintReferencedAssetIdentities(result.writtenReferences);

    // What these bytes are a projection OF (plan-711 §2.4). Written last, so a
    // failed write never leaves a stamp describing bytes that are not there.
    this._bytesCache = { slot, revision: written.revision, floor: floorAtBakeStart };

    return written.revision;
  }

  /**
   * Drop the op-log draft this workspace's GLB body has just replaced.
   *
   * Not phase 7, and not housekeeping — a correctness fix for the one window
   * where both can exist. A draft written by a PREVIOUS release still sits in
   * `rv-scenes/draft/…`; the moment this session bakes those same ops into a
   * GLB draft body, the two describe the same edits twice. The next load would
   * read the op log into `_ops` AND load the body that already contains them,
   * and the following save would apply them a second time.
   *
   * Removing the superseded copy is safe precisely because the GLB body is
   * written first: there is no instant at which neither exists.
   */
  private _retireSupersededOpLogDraft(): void {
    if (!this._workspace) return;
    const saved = this._saved;
    if (saved) clearSceneDraft(saved.id);
    else clearDraft(this._workspace.base);
  }

  /**
   * The debounced autosave body, replacing the op-log draft write (§2.10).
   *
   * A failed compare-and-swap is a **conflict**, not a retry: another tab
   * wrote the same slot, and overwriting it is the data loss §2.8 exists to
   * prevent. It is surfaced and the autosave stands down until the user acts.
   *
   * Any OTHER failure is surfaced too (plan-422 F2). It used to end in a
   * `console.error` and nowhere else, which made the worst case of all the
   * quietest one: a bake that refuses the file writes no draft body, so the
   * whole session's unsaved work is gone at the next reload while the interface
   * shows nothing at all. A run that succeeds withdraws the notice again, so
   * the banner tracks the current state rather than the worst one ever seen.
   */
  private _autosaveBody(): Promise<void> {
    const run = this._autosaveBodyInner();
    this._autosaveInFlight = run;
    void run.finally(() => {
      if (this._autosaveInFlight === run) this._autosaveInFlight = null;
    });
    return run;
  }

  private async _autosaveBodyInner(): Promise<void> {
    if (needsTermsForAction()) return;
    await whenDocumentSettled(this);
    const slot = this._bodySlots().draft, scope = currentDraftScope(), documentId = this._workspace?.documentId;
    const seq = this._doc.changeSeq; // read BEFORE the write: a change during it is not in these bytes
    try {
      // `?? null` — for the DRAFT slot "I have never seen one" and "there is
      // none" are the same statement, and `null` is the precondition that says
      // so. (The committed slot is the opposite case; see `_commitBody`.)
      const expected = this._expectedRevisionOf(slot) ?? null;
      const delta = await this._writeDraftDelta(slot, expected);
      const revision = delta !== undefined ? delta : await this._writeBody(slot, expected);
      // Also a write that did not happen: an earlier success proves nothing about this state.
      this._draftWritten = revision ? { slot, revision, seq } : null;
      if (revision) {
        this._noteSlotRevision(slot, revision);
        const { announceSceneWrite, clearAutosaveError } = await import('./rv-scene-live-sync');
        announceSceneWrite(slot, revision);
        clearAutosaveError(slot);
        this._retireSupersededOpLogDraft();
      }
    } catch (e) {
      this._draftWritten = null; // a refused write (another tab holds the slot) withdraws the proof
      const { reportAutosaveFailure } = await import('./rv-scene-autosave-failure');
      await reportAutosaveFailure(e, slot, this._workspace?.name ?? 'This scene', this._saved?.id, () => getProjectStore().getBackend(), scope, documentId);
    }
  }

  private async _writeDraftDelta(slot: string, expectedRevision: string | null): Promise<string | null | undefined> {
    const ws = this._workspace;
    if (!ws || ws.transient || (opsAfterBaseSwitch(this._ops) === this._ops && !this._deltaRoot)) return undefined;
    const sw = this._baseSwitch;
    const { writeSceneStoreDraftDelta } = await import('./scene-store-base-lifecycle');
    return writeSceneStoreDraftDelta(this, ws, sw, slot, expectedRevision);
  }

  /** plan-2492: after a load — prune the marker cache, remove stored bases nothing names any more. */
  private async _settleBases(openContext?: DocumentOpenContext): Promise<void> {
    this._baseSwitch?.reconcile();
    const ws = this._workspace, slot = this._bodySlots().draft, io = await sceneGlbIo();
    if (openContext && !owns(openContext)) return;
    if (!ws || ws.transient || !io.listBaseSlots || io.listBaseSlots(slot).length === 0) return;
    const { sweepOrphanBases } = await import('./scene-base-store');
    if (openContext && !owns(openContext)) return;
    await sweepOrphanBases(io, slot, this._deltaRoot?.slot ?? null).catch(() => {});
  }

  // ─── Async queue ────────────────────────────────────────────────────

  /**
   * Run long store work (fetch, patch, write) with no op interleaving.
   *
   * This used to be a queue OF ITS OWN, shared with `applyOp`/`undo`/`redo`.
   * Those now live on the document's queue, so the serialisation would have been
   * lost silently had this stayed local: `_saveSettingsIntoModel` materialises
   * the op log, and an op landing mid-write would be written or dropped
   * depending on timing. `runExclusive` puts this work back on the same queue
   * the ops use, which is exactly the guarantee that existed before.
   */
  private _enqueueResult<T>(work: () => Promise<T>): Promise<T> {
    return this._doc.runExclusive(work);
  }

  // ─── Internals ──────────────────────────────────────────────────────

  private _refreshBuiltins(): void {
    this._builtins = (this._viewer.availableModels ?? []).map(m => ({ url: m.url, label: m.label }));
  }

  private _buildDraft(): RvScene | null {
    if (!this._workspace) return null;
    return {
      id: this._workspace.id,
      name: this._workspace.name,
      base: this._workspace.base,
      createdAt: this._workspace.createdAt,
      modifiedAt: new Date().toISOString(),
      schemaVersion: RV_SCENE_SCHEMA_VERSION,
      parentId: this._workspace.parentId,
      description: this._workspace.description,
      edits: { ops: [...this._ops], settings: this._settings },
    };
  }

  private _buildSnapshot(): SceneSnapshot {
    const draft = this._buildDraft();
    // A workspace BOUND TO A DOCUMENT ROW is not a draft, whatever `_saved`
    // says: it was opened from a file the manifest lists, and `save()` writes
    // that file in place (`_resolveSaveTarget` case 1). Classifying it as a
    // draft made the save card ask for a name and run `saveAs` — a new file
    // (`empty 2.glb`, `empty 2 2.glb`, …) on EVERY save of a document opened
    // through `openDocument` (field finding 2026-08-14).
    const isDraft = this._saved == null && this._workspace != null
      && !this._workspace.documentId;
    return {
      // dirty / canUndo / canRedo, derived once in the document layer.
      ...this._doc.core,
      // A resumed document draft is unsaved work even with an empty log.
      dirty: this._doc.core.dirty || this._draftBacked || isVariantsDirty(),
      draftBacked: this._draftBacked,
      saved: this._saved,
      draft,
      isDraft,
      builtins: this._builtins,
      transient: this._workspace?.transient === true,
      // The ONE deliberate override of the core. `busy` means something WIDER
      // here than the op queue: "the store is loading or saving", which is what
      // greys out the catalogue rows and what every consumer of this snapshot
      // has always read it as. It is also the only honest value: this store
      // notifies from `onChanged` (committed changes) and does not subscribe to
      // the document's per-op busy transitions, so a queue-derived flag would
      // simply be stale here.
      busy: this._busy,
      undoLabel: this.describeUndo(),
      redoLabel: this.describeRedo(),
    };
  }

  private _notify(): void {
    this._syncModeRestriction();
    this._snapshot = this._buildSnapshot();
    for (const l of this._listeners) l();
  }

}

// ─── Helpers ────────────────────────────────────────────────────────────

/** Normalise a possibly-view-backed buffer to a standalone ArrayBuffer. */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Sync `?scene=<value>` in the address bar. Pass null to drop the param.
 * Always called via history.replaceState — no navigation, just URL refresh
 * so a browser reload picks up exactly where the user left off.
 *
 * `?option=` (the deep-link model variant, plan-373 F6) is deliberately NOT
 * touched for the base it belongs to — that is what makes the deep link survive
 * a reload. It IS removed when switching to a base that does not declare the
 * option, because `ModelOptionPlugin` falls back to `window.location.search` and
 * a leftover `option=bosch` would otherwise keep applying to every later model.
 *
 * @param baseLabel Base model label (GLB filename without .glb) the new scene
 *                  sits on, or null when there is none (empty / saved scenes).
 *                  Pass `undefined` to leave `option` untouched.
 */
function updateUrlSceneParam(value: string | null, baseLabel?: string | null): void {
  if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') return;
  try {
    const url = new URL(window.location.href);
    if (value === null) url.searchParams.delete('scene');
    else {
      url.searchParams.set('scene', value);
      // LOP #626 — the mirror of `updateUrlDocumentParam` dropping `?scene=`: the
      // workspace is no longer the document a previous `?doc=` named, and the boot
      // routes `?scene=` first, so a leftover `doc=` was silently outranked on every
      // reload (an empty scene although the URL names a document).
      url.searchParams.delete('doc');
    }
    url.searchParams.delete('model');
    if (baseLabel !== undefined) {
      const option = url.searchParams.get('option');
      if (option && !nextOptionParam(baseLabel, option)) url.searchParams.delete('option');
    }
    window.history.replaceState(window.history.state, '', url.toString());
  } catch { /* ignore */ }
}

/**
 * Sync `?doc=<documentId>` in the address bar (plan-716 §2.4, F5).
 *
 * The counterpart of {@link updateUrlSceneParam} for the one identity that
 * survives Phase 6. `?scene=` is REMOVED at the same time and not merely left
 * standing: main.ts routes `?scene=` before `?doc=` (the alias redirect has to
 * win for an old bookmark), so a URL carrying both would keep resolving through
 * the old parameter forever and the normalisation would never stick.
 *
 * `?option=` is left exactly where it is. A document has no base-model label to
 * validate it against, and dropping a deep-link parameter this function cannot
 * judge would be worse than carrying one it does not use.
 *
 * `?project=` follows the open project (plan-2589, LOP #663): a document id is unique only per
 * project, so the address a reload or a copied link carries names both. After a project switch
 * (`doc` cleared) it names the new project, so a reload stays there. It is never removed, and
 * never written for a hosted project or the public demo (`documentLinkProjectId()` is null).
 */
function updateUrlDocumentParam(documentId: string | null): void {
  if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') return;
  try {
    const url = new URL(window.location.href);
    let linkProject: string | null = null;
    try {
      if (!url.searchParams.has('projectUrl')) linkProject = documentLinkProjectId();
    } catch { linkProject = null; }
    window.history.replaceState(window.history.state, '', documentLink(url.href, documentId, linkProject));
  } catch { /* ignore */ }
}

/**
 * The base model label a `?option=` deep link would apply to — the GLB filename
 * without extension, matching `model-options.ts` `baseModel`. Null for any base
 * that is not a built-in GLB, which drops the parameter.
 */
function baseLabelForOption(base: SceneBase): string | null {
  if (base.kind !== 'builtin' || isBytesSourceUrl(base.url)) return null;
  const filename = base.url.split('?')[0].split('/').pop() ?? '';
  return filename.replace(/\.glb$/i, '') || null;
}

// Keep imports from being marked unused by linters.
void scenesEqual;
void baseLabelOf;
void COALESCE_WINDOW_MS;
