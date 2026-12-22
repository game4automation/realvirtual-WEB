// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-project-types — the `rv-project/1.0` manifest (`project.json`).
 *
 * ## The one rule that governs this file: additive, never replacing
 *
 * A `project.json` already exists at exactly this path with a different
 * schema and a different purpose — the deploy manifest read by
 * `scripts/_bunny-lib.mjs` (`loadProject()`, which requires `code` **and**
 * `name` to be non-empty strings and ignores everything else). Five
 * productive customer projects carry it.
 *
 * `rv-project/1.0` is therefore a **superset**: `code`, `name`, `created`,
 * `lastPublished` and `settings.defaultModel` keep their name, their place
 * and their meaning; the new fields sit beside them. Consequences:
 *
 *   - the deploy pipeline is not touched by this plan and keeps working,
 *   - a code rollback is harmless (only fields were added),
 *   - the settings-bundle reference is called `settingsRef`, NOT `settings`,
 *     because `settings` is taken by the deploy manifest.
 *
 * ## Forward compatibility is a hard requirement
 *
 * {@link isValidProjectV1} never rejects unknown fields, and the writer does
 * read-modify-write on the parsed original **at every level** — including
 * fields inside a single `scenes[]` entry. A client with an older build must
 * be able to open, edit and save a project written by a newer one without
 * silently dropping a section (which would show up in the git diff as a
 * deletion). See `rv-project-storage.mergeManifest`.
 */

import type { DocumentClassification } from './rv-document-classification';
import type { DocumentInfo } from './rv-document-info';

// ─── Constants ──────────────────────────────────────────────────────────

/**
 * Current manifest schema version.
 *
 * **2** since plan-413: the manifest carries one `documents[]` list. Phase 6
 * made that a requirement rather than an offer — {@link isValidProjectV2} now
 * insists on the list, and a stored manifest that only has the three legacy
 * arrays gets exactly one chance to become one, in `migrateProjectDocuments`
 * inside `readManifest()`.
 */
export const RV_PROJECT_SCHEMA_VERSION = 2;

/** The version before plan-413 — the one the delivery scripts still write. */
export const RV_PROJECT_SCHEMA_VERSION_V1 = 1;

/** Manifest filename at the project root. */
export const PROJECT_MANIFEST_FILE = 'project.json';

/** Backup written before every manifest overwrite (torn-write recovery). */
export const PROJECT_MANIFEST_BAK_FILE = 'project.json.bak';

/** Well-known subfolders. All optional — a missing one is an empty list, not an error. */
export const PROJECT_FOLDER = {
  models: 'models',
  library: 'library',
  scenes: 'scenes',
  docs: 'docs',
  aasx: 'aasx',
  connect: 'connect',
  settings: 'settings',
  rag: 'rag',
  /** Saved document previews (plan-776). A dot folder: hidden from every listing by the internals rule. */
  thumbnails: '.thumbnails',
  /**
   * Gaussian splat captures (plan-372 Phase 11).
   *
   * Their own folder rather than a corner of `models/`: splats are `.splat` /
   * `.ksplat` / `.ply`, not GLB, and the library scan filters by extension —
   * mixing them into `models/` would mean every scan had to learn about them.
   */
  splats: 'splats',
} as const;

/** Settings-bundle file inside `settings/`. */
export const PROJECT_SETTINGS_FILE = 'project-settings.json';

/** Default ref stored in `settingsRef.ref`. */
export const PROJECT_SETTINGS_REF = `${PROJECT_FOLDER.settings}/${PROJECT_SETTINGS_FILE}`;

// ─── Types ──────────────────────────────────────────────────────────────

/**
 * A member of a legacy `scenes[]` manifest array — **migration input only**
 * (plan-777 F1).
 *
 * Every live row is an {@link RvDocumentEntry}. This shape survives for the
 * code that reads a manifest written before plan-413 (the lift helpers in
 * `rv-project-documents.ts`, `rv-project-documents-migration.ts`,
 * `rv-workspace-migration.ts`); `tests/document-vocabulary-guard.node.test.ts`
 * pins that nothing else names it.
 *
 * The index signature is deliberate: it is what makes field-level
 * read-modify-write expressible. A future `tags` field on one entry must
 * survive a save by an older client. `baseKind`, `baseLabel` and `parentId`
 * are historically persisted fields no live code reads; the index signature
 * of {@link RvDocumentEntry} carries them through a save untouched.
 */
export interface LegacyProjectSceneEntry {
  id: string;
  name: string;
  path: string;
  createdAt?: string;
  modifiedAt?: string;
  baseKind?: string;
  baseLabel?: string;
  parentId?: string;
  thumbnail?: string;
  /**
   * Id of the bundled entry this one was forked from (§2.3).
   *
   * Only user-tier entries carry it. `tier` itself is **not** stored: it is
   * a property of where the entry was read from, and persisting it would let
   * a stale manifest claim a level it does not have. See `rv-project-tiers`.
   */
  forkedFrom?: string;
  /**
   * Content revision of the stored body — SHA-256 hex (plan-397 §2.8).
   *
   * The compare-and-swap token of {@link SceneWrite}. Optional because every
   * manifest written before plan-397 lacks it, and a missing revision means
   * "unknown", never "empty": a write that wants a precondition has to read
   * the body first, which is the honest cost of not having one recorded.
   */
  revision?: string;
  [key: string]: unknown;
}

/**
 * A member of a legacy `models[]` / `library[]` manifest array —
 * `{path, label, sha256, sizeBytes}`. **Migration input only** (plan-777 F1),
 * fenced exactly like {@link LegacyProjectSceneEntry}.
 */
export interface LegacyProjectAssetEntry {
  /**
   * Stable identity of the artefact, independent of where it currently sits
   * (plan-397 F2, §2.7). Optional, because a manifest written before plan-397
   * has none — the documents migration mints one for every entry without.
   */
  id?: string;
  path: string;
  label?: string;
  sha256?: string;
  sizeBytes?: number;
  thumbnail?: string;
  /** Path of the bundled entry this one was forked from (§2.3). */
  forkedFrom?: string;
  [key: string]: unknown;
}

/** Mint an artefact id. Same shape rationale as {@link newProjectId}. */
export function newAssetId(): string {
  return 'ast_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

/**
 * One document of the project — the entry type that replaces all three
 * (plan-413 §2.3).
 *
 * `LegacyProjectSceneEntry` and `LegacyProjectAssetEntry` described the same thing from
 * two directions: a GLB the project owns, plus whatever the section it happened
 * to sit in needed. Since plan-397 they are literally the same bytes; the
 * difference that survives is a **role** ("this one is opened", "this one is
 * referenced"), and a role is not a type.
 *
 * Two fields are worth reading twice:
 *
 *  - **`id` is mandatory** (F2). It is what a reference, a fork and a move all
 *    survive on. `LegacyProjectAssetEntry.id` was optional because the manifests
 *    that predate plan-397 have none — the documents migration mints one for
 *    every entry that arrives without, which is why this field can be required
 *    while the old one stays optional.
 *  - **`classification` is a CACHE.** The truth lives in the GLB's root extras
 *    (`rv-document-classification`). When the two disagree, the file wins and
 *    this field is replaced, never merged (§2.5).
 *
 * The index signature is the same forward-compatibility contract the other
 * entry types carry: a field written by a newer client survives a save by this
 * one.
 */
/** Provenance of an imported document — see {@link RvDocumentEntry.source}. */
export interface RvDocumentSource {
  /** The importer that wrote it, e.g. `simready`. */
  provider: string;
  [key: string]: unknown;
}

export interface KeptDocumentInfo {
  summary?: string;
  description?: string;
  keptAt: string;
  reason: 'missing-in-file' | 'different-in-file';
}

export interface RvDocumentEntry {
  /** Mandatory (F2). The migration mints one for every entry that lacks it. */
  id: string;
  /** Where the bytes are, relative to the project. A bare id for the browser backend. */
  path: string;
  name: string;
  /** Cache of the GLB's own classification. The file wins on conflict (§2.5). */
  classification?: DocumentClassification;
  /**
   * Cache of the GLB's own `DocumentInfo` block (plan-506 F3) — summary and
   * Markdown description. The truth lives in the file; when the two disagree
   * this field is REPLACED by what the file says, never merged, exactly like
   * {@link classification}. Absent means "no description".
   */
  showcase?: import('./rv-showcase').Showcase;
  documentInfo?: DocumentInfo;
  /**
   * Row-owned rescued text, NOT a cache of the bytes. Newest first, identical
   * texts are not duplicated, at most 5 entries (plan-2533, decision E1).
   */
  documentInfoKept?: KeptDocumentInfo[];
  /**
   * Which generation of the byte scan produced this row's cached extras
   * (plan-506 F13).
   *
   * The `(size, mtime, sha)` pre-filter skips a file whose stats still match —
   * but a row whose stats were recorded by the classification-only scan never
   * had its `DocumentInfo` read, and the pre-filter would hide it forever.
   * `2` says "the stats on this row were recorded by a scan that read
   * Classification AND DocumentInfo"; only then does the pre-filter skip the
   * read. A row without it is read (header only) on every open until the next
   * regular manifest write persists the marker — opening stays a read.
   */
  extrasScan?: 2 | 3;
  // `section?: 'scenes' | 'models' | 'library'` stood here until plan-736.
  //
  // It named which storage surface held the bytes, and that is what it was
  // for: a `scenes` row went through `writeScene` (compare-and-swap), anything
  // else through `writeBlob` (no precondition). One `writeDocument` with a
  // mandatory precondition later, there is no surface to name — and a field
  // that describes nothing becomes a field that grows a second meaning.
  //
  // It is NOT removed from stored manifests. Every delivered `project.json`
  // that carries one keeps it: the index signature below is exactly the
  // forward-compatibility contract that lets an unknown field survive a save
  // by this build, and `mergeManifest`'s read-modify-write carries it through
  // untouched. Reading one is the business of the legacy layer in
  // `rv-project-documents.ts` and of nothing else.
  /** SHA-256 of the body — the compare-and-swap token from plan-397. */
  revision?: string;
  createdAt?: string;
  modifiedAt?: string;
  /**
   * Relative path of the saved preview, e.g. `.thumbnails/doc_conveyor_1a2b.3fa9c2d1.webp`
   * (plan-776). Written ONLY by a save (`ProjectStore.setDocumentThumbnail`);
   * absent = the card shows its type placeholder. A URL or an absolute path a
   * delivered manifest states is passed through by the reader, never written.
   */
  thumbnail?: string;
  /** Id of the bundled entry this one was forked from (§2.3). */
  forkedFrom?: string;
  /** Source document id (plan-413); `{ projectId, documentId }` for a fork out of a library (plan-778). */
  copiedFrom?: string | { projectId: string; documentId: string };
  /**
   * Where an IMPORTED document came from (plan-660): the remote catalog and the
   * pinned asset it was converted from. This row is how an importer finds its
   * own earlier copy again — the GLB's top-level glTF extras do not survive an
   * editor save (GLTFExporter writes its own `asset`/`extras`), the manifest row
   * does. The importer writes it; nothing else interprets it.
   */
  source?: RvDocumentSource;
  sizeBytes?: number;
  sha256?: string;
  /**
   * The collections the user filed this document under (plan-717 §2.4).
   *
   * The row is the ONE home for it. Until plan-717 the same information lived
   * in `library/library.json`, a sidecar nothing in production read back — so
   * the field is not a duplicate of that file, it is its successor. Folder
   * chips derived from the path are a different thing (a *place*, not a
   * filing) and are computed by the catalog, never stored here.
   */
  collections?: string[];
  /**
   * Legacy ids this document answers to (plan-778 F5) — for UNQUALIFIED
   * references only, and only after every source's canonical ids were asked.
   * Written by the library builder; never consulted for a qualified reference.
   */
  aliases?: string[];
  /**
   * When the adopt verb first found this row's file missing, ISO-8601
   * (plan-717 §2.2 step 4).
   *
   * A quarantine mark, not a tombstone: the row is still fully live, and the
   * next run that finds the file again deletes the field. Removal needs a
   * LATER run *and* a mark older than the quarantine window, which is what
   * keeps a half-copied folder or a lagging cloud sync from costing a user
   * their collections. Absent on every healthy row — the normal state.
   */
  missingSince?: string;
  /**
   * Modification time recorded at the last classification scan, epoch ms.
   *
   * Half of the `(size, mtime)` pre-filter of §2.5 — the half that makes "a scan
   * over a hundred unchanged documents reads zero GLBs" true. Never a
   * correctness input: a wrong mtime costs one needless read, never a wrong
   * answer, because the GLB is what the read then believes.
   */
  mtimeMs?: number;
  /**
   * The CONNECT configuration file this document is bound to (plan-718 §2.3).
   *
   * A project-relative path — never a name, never a folder convention. Two rows
   * may carry the SAME value and that is the point (N:1): switching between two
   * documents bound to one config is not a config change, so the workers keep
   * running. Absent means "no binding", which is a valid state and not an error.
   */
  connectRef?: string;
  /**
   * The project's own code for this document (plan-718 §2.6).
   *
   * Project-relative path of the `.ts` source. Replaces the module's
   * self-declaration `models: string[]`, which bound code to a GLB FILE NAME and
   * therefore broke on every rename. This binding hangs on the row, whose id is
   * frozen at birth (plan-717), so renaming or moving the GLB cannot break it.
   */
  scriptRef?: string;
  /**
   * The knowledge file for this document (plan-718 §2.3, stage 3).
   *
   * Project-relative path. The file it points at is what references the PDFs and
   * the RAG index — this field never names them itself, so no `docs/` or `rag/`
   * folder convention is implied.
   */
  knowledgeRef?: string;
  /**
   * Preferred workspace mode to switch to when this document is opened
   * (e.g. `planner`, `des`). Optional — absent means "leave the mode alone".
   *
   * Carried by a manifest row since plan-731: it used to live in the curated
   * `scenes/index.json`, the second catalogue that plan abolished. A `?mode=`
   * in the URL still wins over it.
   *
   * With {@link modes} set it is also the DEFAULT of the restriction: the mode
   * the workspace moves to when the active one is not allowed.
   */
  mode?: string;
  /**
   * The workspace modes this document may be used in (e.g.
   * `["commissioning", "viewer"]`). Optional — absent means every mode.
   *
   * While the document is open the mode switcher offers only these, and a
   * switch to any other mode (UI, MCP, `?mode=`) is refused with
   * `mode-not-allowed:<mode> for <document id>`. Authoring modes (the asset
   * editor, `runtime: 'detached'`) are never restricted, so the document stays
   * editable. Opening another document lifts the restriction.
   */
  modes?: string[];
  /**
   * Repo fixture: visible in the dev checkout, removed by every staging path
   * (plan-731 §2.4).
   *
   * The successor of the `Test*` FILENAME convention `applyPublicScenePruning`
   * used to prune by. A convention cannot say "this one is a test" about a file
   * whose name does not start with `Test`, and it cannot be seen from the
   * manifest at all — this field can, which is what lets the release gate of
   * Phase 4 assert "no dev-only document reached the channel".
   */
  devOnly?: boolean;
  /**
   * The settings sidecar this document is bound to (plan-731 F5).
   *
   * A project-relative path, replacing the `<model>.settings.json` FILENAME
   * convention the staging scripts used to hard-code. The convention stays as a
   * fallback for a manifest that does not declare one — same shape as the
   * `models/` path fallback beside it.
   */
  settingsPath?: string;
  /**
   * The DES experiment archive this document ships, a project-relative path —
   * `experiments/<id>.rvexp.ndjson`.
   *
   * The declaration is what lets a READ-ONLY deploy load the archive without
   * probing: an HTTP deploy cannot list its folder, so a viewer that guessed the
   * filename for every document it opened met a 404 for every document without
   * experiments. A writable project still probes its own storage (no network),
   * and its save path writes this pointer once it has written the archive.
   */
  experiments?: string;
  [key: string]: unknown;
}

/**
 * The experiment archive a document row declares, or null.
 *
 * Only a contained relative path to an `.rvexp.ndjson` file counts: a URL, an
 * absolute path or a `.`/`..` segment is never fetched on the manifest's word.
 */
export function declaredExperimentsPath(row: { experiments?: unknown } | null | undefined): string | null {
  const raw = typeof row?.experiments === 'string' ? row.experiments.trim().replace(/\\/g, '/') : '';
  if (!raw || !/\.rvexp\.ndjson$/i.test(raw) || raw.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  if (raw.split('/').some(s => s === '' || s === '.' || s === '..')) return null;
  return raw;
}

/**
 * A library SUBSCRIPTION carried by the project (plan-372 §2.6.3).
 *
 * Not to be confused with {@link RvProject.library} — that one lists the
 * artefacts inside `<project>/library/`. This one lists *external* catalogs the
 * project depends on ("this project needs the conveyor catalog"), travels with
 * git / zip / deploy, and is deliberately the only project-level half of the
 * two-level library SSOT; the other half is the user's global localStorage list.
 */
export interface RvProjectLibraryRef {
  /**
   * Identity of a library PROJECT — its `project.json` id (plan-778). The key of
   * the entry since plan-778: a library leaves the project only by identity,
   * never by path. A writer produces either this or {@link url}; a reader accepts both.
   */
  projectId?: string;
  /** Catalog URL, GitHub repo/folder URL, or any other `addCatalog` key (legacy / external catalogs). */
  url?: string;
  label?: string;
  /**
   * Where the library project was last seen (plan-778): a URL for a hosted
   * project, a folder name for a local one (message only), a relative path only
   * when CONNECT writes it. A hint is tried as a location, never as identity.
   */
  hint?: string;
  [key: string]: unknown;
}

/**
 * What a project folder IS (plan-434 §2.6).
 *
 * Operator-facing metadata used by the Projects list and its kind filter.
 * Unknown values and manifest sections survive unrelated writes. The Node side is the
 * authority — `PROJECT_KINDS` in `scripts/_rv-guards.mjs`, kept in the same
 * five spellings.
 *
 *  - `library` — reusable documents; self-contained, never a delivered customer project.
 *  - `customer` — real customer material, delivered, under an NDA.
 *  - `demo` — something shown publicly.
 *  - `internal` — test fixtures, scratch, spikes.
 *  - `examples` — curated publication only, never staged or editable as a kind.
 */
export type RvProjectKind = 'library' | 'customer' | 'demo' | 'internal' | 'examples';

/** The `app` section of a manifest (plan-2852 P1b A). */
export interface RvProjectApp {
  /** Keep nothing in the browser while this project runs; only a literal `true` counts. */
  sessionOnly?: boolean;
  [key: string]: unknown;
}

/** Who wrote this manifest last, and with what. */
export interface RvProjectProvenance {
  createdBy?: string;
  generator?: string;
  generatorVersion?: string;
  lastWriter?: 'web' | 'connect' | 'cli' | string;
  gitRemote?: string;
  [key: string]: unknown;
}

/**
 * The `project.json` manifest.
 *
 * Every artefact section is optional; absence means "not present", never
 * "broken". The index signature carries unknown sections through untouched.
 */
export interface RvProject {
  // ── new core fields ──
  schemaVersion: number;
  id: string;
  name: string;
  canonicalName?: string;
  createdAt?: string;
  modifiedAt?: string;
  provenance?: RvProjectProvenance;
  /**
   * What this project is — a library, customer material, a demo, or internal (plan-2532).
   * Optional here on purpose: a manifest written before phase 2 has none, and
   * `isValidProjectV1` never rejects a manifest over a missing optional field.
   */
  kind?: RvProjectKind;
  /**
   * Application behaviour the project declares for the page it runs in (plan-2852 P1b A, D29).
   *
   * Generic and optional; absent means the standard product. `sessionOnly: true` makes the page keep
   * NOTHING in the browser (no draft, autosave, resume, recents, byte cache or browser project) and
   * leaves foreign stored data untouched and unoffered. It is read when the project is resolved, before
   * the first restore or draft decision, and mirrored by `AppProfile.sessionOnly` for the runtime.
   * Unknown members under `app` survive like every unknown manifest field (documents-projects 5).
   */
  app?: RvProjectApp;

  // ── pre-existing deploy-manifest fields — unchanged in name and place ──
  /** Deploy code. `loadProject()` in `_bunny-lib.mjs` requires this. */
  code?: string;
  created?: string;
  lastPublished?: string;
  /** Deploy settings (`{ defaultModel }`). NOT the settings bundle — see `settingsRef`. */
  settings?: Record<string, unknown>;

  // ── the one artefact list (plan-413 §2.4 step B) ──
  /**
   * Every document the project owns — the **only** artefact list.
   *
   * `scenes[]`, `models[]` and `library[]` are gone from this type as of phase
   * 6. They may still be present in a stored manifest nobody has opened since,
   * and the index signature carries them through the parse; what reads them is
   * `migrateProjectDocuments`, once, on the way in. Nothing writes them.
   *
   * Optional in the type and mandatory in practice: `readManifest()` migrates
   * or refuses (F10), so every project this build hands out has one. The `?`
   * exists for the moment before that, and for a hand-built fixture.
   */
  documents?: RvDocumentEntry[];

  /**
   * Folders that exist even though nothing is in them.
   *
   * Every other folder in the tree is DERIVED from the paths in `documents[]`,
   * which is why an empty one had no way to exist: delete the last file and the
   * folder went with it. A user who makes a folder before they have anything to
   * put in it is stating an intent, and this is where that intent is recorded.
   *
   * Paths are project-relative, `/`-separated, no leading or trailing slash —
   * the same spelling `documents[].path` uses. A folder that later holds a
   * document may stay listed here or not; the tree unions the two, so neither
   * answer changes what is on screen.
   */
  folders?: string[];

  /** External catalog subscriptions that travel with the project (§2.6.3). */
  libraries?: RvProjectLibraryRef[];

  /**
   * Which documents the welcome screen's demo links open (plan-744 F8).
   *
   * Values are document IDS. The WelcomeModal used to pick them by SECTION —
   * "the first document under `models/`" for the HMI demo, "the first under
   * `scenes/`" for the planner — which made a folder name part of the
   * product's behaviour and broke the moment the demo project stopped using
   * those folders. A project that wants to advertise particular documents
   * says so here, once, and nothing has to guess.
   *
   * Both halves are optional and so is the field: with nothing stated the
   * modal falls back to the project's start document and its first document
   * respectively, which is what an ordinary project wants.
   */
  demos?: {
    /** Opened by "3D HMI demo". Falls back to the project's start document. */
    hmi?: string;
    /** Opened by "Layout planner demo", in planner mode. */
    planner?: string;
  };

  /**
   * The document this project was last left on — **a live resume mechanism, not
   * scene-era residue.** Read this before deleting it.
   *
   * It is priority 4 of the open decision ("decision 24", `rv-project-open.ts`),
   * consumed by `project-store.ts` (`_seedSceneMetas`) and the dashboard host,
   * and written by `rv-project-folder-writer.ts`. It is the ONLY resume signal
   * that travels WITH the project rather than in the local remembered-pair, so
   * it is what makes opening a delivered project on a fresh machine land on its
   * real document instead of degrading to `settings.defaultModel`.
   *
   * The name is pre-plan-716 and the value is a document id. A plan-720 audit
   * classified the field as dead on the name alone; the review caught it. Rename
   * it if you like, but do not remove it (Z6). Persisted name — do not rename
   * (plan-777 P1): every delivered `project.json` carries it.
   */
  activeSceneId?: string | null;
  /**
   * Ids/paths the user has hidden (§2.3.2).
   *
   * A bundled entry cannot be deleted — the next load re-reads it from the
   * build — so hiding is the only way for a customer to get shipped demos out
   * of their view. It lives in the user tier and never touches the bundled one.
   */
  hidden?: string[];
  docs?: { indexRef?: string; basePath?: string; [key: string]: unknown };
  aasx?: { indexRef?: string; basePath?: string; [key: string]: unknown };
  /**
   * Project-wide CONNECT references (plan-718 §2.3).
   *
   * Narrowed from `Record<string, unknown>` (K10): the loose form was a
   * placeholder nothing ever read or wrote, and leaving it open would have let a
   * second, undeclared shape grow next to the two fields that are actually
   * resolved. Unknown keys still travel through — the index signature keeps
   * forward-compatibility without pretending the schema is unknown.
   */
  connect?: {
    /** Path of the agents/diagnosis section file CONNECT feeds its config pipeline from. */
    agentsRef?: string;
    /** Path of the gitignored secrets sidecar. Defaults to {@link DEFAULT_SECRETS_REF}. */
    secretsRef?: string;
    /**
     * Path of the RAG bundle CONNECT unpacks for the diagnosis feature
     * (plan-718 stage 3.3).
     *
     * Declared here because CONNECT already reads it (`ProjectManifest.RagRef`)
     * and an undeclared field that one side resolves is exactly the drift the
     * cross-language fixture exists to prevent. The bundle is the project's
     * artefact; the generations CONNECT extracts from it stay host-local under
     * the data root and are never referenced from a manifest.
     */
    ragRef?: string;
    [key: string]: unknown;
  };
  /** Reference to `settings/project-settings.json`. Named `settingsRef` on purpose. */
  settingsRef?: { ref: string; [key: string]: unknown };
  /** Reserved for the shared-roots follow-up plan. Accepted, never written here. */
  sharedRoots?: Array<{ name: string; purpose?: string; hint?: string; [key: string]: unknown }>;
  // `rag` and `plugins` used to sit here as typed placeholders. Neither was ever
  // read or written anywhere in `src/`, `scripts/` or `tests/`, and plan-718
  // gives both of them a real home on the document row instead
  // (`knowledgeRef`, `scriptRef`). They are removed rather than kept as a third
  // schema beside the two that resolve (K10). The manifest's index signature
  // still carries them through untouched on an old file — removing the type
  // removes the *invitation*, not the data.
  attachments?: Array<{ path: string; label?: string; kind?: string; [key: string]: unknown }>;

  /** Unknown/future sections travel through untouched. */
  [key: string]: unknown;
}

// ─── Hosted start document (plan-640) ───────────────────────────────────

/**
 * `project.json` → `settings.start` (plan-640): what the ROOT of a hosted
 * deploy opens instead of the dashboard. Opt-in; read only on a hosted boot
 * (`settings.json` → `hostedDeploy: true`, no `mode.lock`). Nothing is locked —
 * the dashboard and every mode stay reachable through the UI.
 */
export interface RvProjectStart {
  /** Document id or path from `documents[]`. */
  document: string;
  /** Registered workspace mode id, e.g. `'hmi'`. Optional. */
  mode?: string;
}

/**
 * Read `settings.start` defensively: only an object with a non-empty string
 * `document` counts, and `mode` only as a non-empty string. Anything else —
 * absent, malformed, an older runtime's guess — is `null`, i.e. "no start
 * document", and the hosted root stays the dashboard (D14).
 */
export function readProjectStart(project: RvProject | null | undefined): RvProjectStart | null {
  const settings = project?.settings;
  if (!isPlainObject(settings)) return null;
  const raw = (settings as Record<string, unknown>).start;
  if (!isPlainObject(raw)) return null;
  const record = raw as Record<string, unknown>;
  const document = typeof record.document === 'string' ? record.document.trim() : '';
  if (document === '') return null;
  const mode = typeof record.mode === 'string' ? record.mode.trim() : '';
  return mode === '' ? { document } : { document, mode };
}

// ─── Id + slug ──────────────────────────────────────────────────────────

/** Mint a project id: short, sortable, unique enough for a client-side id. */
export function newProjectId(): string {
  return 'prj_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

/**
 * Slugify a display name into a `canonicalName`, following the same
 * restrictions CONNECT's `ProjectPaths.ValidateProjectName` applies, so the
 * WEB slug and the CONNECT RAG bundle id agree.
 */
export function canonicalNameOf(name: string): string {
  const slug = (name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'project';
}

// ─── Declared folders ───────────────────────────────────────────────────

/**
 * Normalise a folder path to the one spelling the manifest stores.
 *
 * Empty string for anything that is not a usable path, so callers can reject
 * with a single falsy check instead of repeating the rules.
 */
export function normaliseFolderPath(raw: string | null | undefined): string {
  return (raw ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .map(s => s.trim())
    .filter(Boolean)
    .join('/');
}

/**
 * The folders a project declares, de-duplicated and in manifest order.
 *
 * Defensive like every reader in this layer: a malformed or future-shaped
 * `folders[]` yields an empty list rather than a throw.
 */
export function readProjectFolders(project: RvProject | null | undefined): string[] {
  const raw = project?.folders;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const path = normaliseFolderPath(item);
    if (!path || out.includes(path)) continue;
    out.push(path);
  }
  return out;
}

/**
 * Return a manifest whose `folders[]` is exactly `paths`.
 *
 * Passing an empty list removes the section rather than writing `[]`, so a
 * project that never declared a folder stays byte-identical — the same rule
 * {@link RvProject.libraries} follows.
 */
export function withProjectFolders(project: RvProject, paths: readonly string[]): RvProject {
  const wanted: string[] = [];
  for (const p of paths) {
    const path = normaliseFolderPath(p);
    if (path && !wanted.includes(path)) wanted.push(path);
  }
  if (wanted.length === 0) {
    if (project.folders === undefined) return project;
    const { folders: _dropped, ...rest } = project;
    return rest as RvProject;
  }
  return { ...project, folders: wanted };
}

// ─── Scene filenames (RR1) ──────────────────────────────────────────────

/** Filesystem-safe token derived from a scene id. Distinct ids yield distinct tokens. */
export function sceneIdToken(id: string): string {
  const stripped = (id ?? '').replace(/^scn_/, '');
  const safe = stripped.replace(/[^A-Za-z0-9_-]/g, '_');
  return safe || 'unknown';
}

/**
 * On-disk filename for a scene. **Never derived from the name alone** (RR1).
 *
 * Scene names are not unique: `_uniqueSceneName()` is used only by
 * `materializePublishedExample`, while `rename()` and `saveAs()` check nothing. Two
 * scenes called "Cell" would slug onto the same file, and with the delete
 * semantics of §4d one could remove the other's data.
 *
 * The id is therefore part of the filename and carries the uniqueness; the
 * slug is only there so a human (and a git diff) can read the folder.
 */
export function sceneGlbFileNameFor(scene: { id: string; name?: string }): string {
  const slug = canonicalNameOf(scene.name ?? '').slice(0, 40);
  return `${slug}-${sceneIdToken(scene.id)}.scene.glb`;
}

/** Full manifest path (`scenes/<file>.scene.glb`) for a GLB scene. */
export function sceneGlbRelPathFor(scene: { id: string; name?: string }): string {
  return `${PROJECT_FOLDER.scenes}/${sceneGlbFileNameFor(scene)}`;
}

/** Split a `scenes/<file>` ref into its filename. Tolerates a bare filename. */
export function sceneFileNameOfPath(path: string): string {
  const parts = (path ?? '').split('/');
  return parts[parts.length - 1] ?? '';
}

// ─── Validation ─────────────────────────────────────────────────────────

/**
 * Validate the *shape* of a manifest.
 *
 * Checks `schemaVersion`, `id`, `name` and the form of whichever optional
 * sections are present. **Unknown fields are never a reason to reject** —
 * that is the forward-compatibility contract, and rejecting them would turn
 * a newer project into an unopenable one.
 */
export function isValidProjectV1(value: unknown): value is RvProject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;

  if (typeof p.schemaVersion !== 'number' || p.schemaVersion < 1) return false;
  if (typeof p.id !== 'string' || p.id.trim() === '') return false;
  if (typeof p.name !== 'string' || p.name.trim() === '') return false;

  // The three legacy arrays are no longer part of the type, but a stored
  // manifest that has not been migrated yet still carries them, and their shape
  // is what `migrateProjectDocuments` is about to read. Checking it here is what
  // turns "malformed legacy array" into a refusal at the door rather than a
  // half-built `documents[]` further in.
  const legacyScenes = (p as { scenes?: unknown }).scenes;
  if (legacyScenes !== undefined) {
    if (!Array.isArray(legacyScenes)) return false;
    for (const raw of legacyScenes) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const e = raw as Record<string, unknown>;
      if (typeof e.id !== 'string' || e.id.trim() === '') return false;
      if (typeof e.path !== 'string' || e.path.trim() === '') return false;
    }
  }

  if (!isOptionalAssetList((p as { models?: unknown }).models)) return false;
  if (!isOptionalAssetList((p as { library?: unknown }).library)) return false;

  if (p.activeSceneId !== undefined && p.activeSceneId !== null && typeof p.activeSceneId !== 'string') {
    return false;
  }
  if (p.settingsRef !== undefined) {
    if (!isPlainObject(p.settingsRef)) return false;
    if (typeof (p.settingsRef as Record<string, unknown>).ref !== 'string') return false;
  }
  if (p.sharedRoots !== undefined) {
    if (!Array.isArray(p.sharedRoots)) return false;
    for (const raw of p.sharedRoots) {
      if (!isPlainObject(raw)) return false;
      if (typeof (raw as Record<string, unknown>).name !== 'string') return false;
    }
  }
  if (p.attachments !== undefined) {
    if (!Array.isArray(p.attachments)) return false;
    for (const raw of p.attachments) {
      if (!isPlainObject(raw)) return false;
      if (typeof (raw as Record<string, unknown>).path !== 'string') return false;
    }
  }
  // `vendor` was a three-zone glob block, checked for shape here and for sense in
  // scripts/validate-project.mjs. Plan-738 removed the zones; a manifest that still
  // carries the field is neither read nor rejected — an unknown key like any other,
  // which is what the index signature on RvProject has always allowed.
  for (const key of ['docs', 'aasx', 'connect', 'rag', 'plugins', 'provenance', 'settings'] as const) {
    if (p[key] !== undefined && !isPlainObject(p[key])) return false;
  }
  return true;
}

/**
 * Validate a manifest of schema 2 — a v1-shaped manifest that **has**
 * `documents[]`.
 *
 * Hard since phase 6, and that is the change: through the transition this
 * accepted a manifest with no `documents[]` at all, because a v1 manifest was
 * a v2 manifest that had not been migrated yet. There is no transition left to
 * be in. A manifest reaching this check without a document list has either been
 * through {@link migrateProjectDocuments} — which builds one from the legacy
 * arrays — or it is something this build cannot open, and saying so out loud
 * (F10) is the whole point of the gate.
 *
 * `documents[]` itself is checked on `id` and `path`, the two fields every
 * later step keys off. An entry without them is not forward compatibility; it
 * is a bug in whoever wrote it, and carrying it further would surface as a
 * document that cannot be selected, referenced or moved.
 */
export function isValidProjectV2(value: unknown): value is RvProject {
  if (!isValidProjectV1(value)) return false;
  const p = value as Record<string, unknown>;
  if (!Array.isArray(p.documents)) return false;
  for (const raw of p.documents) {
    if (!isPlainObject(raw)) return false;
    const e = raw as Record<string, unknown>;
    if (typeof e.id !== 'string' || e.id.trim() === '') return false;
    if (typeof e.path !== 'string' || e.path.trim() === '') return false;
  }
  return true;
}

function isOptionalAssetList(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every(e => isPlainObject(e) && typeof (e as Record<string, unknown>).path === 'string');
}

function isPlainObject(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// ─── Construction ───────────────────────────────────────────────────────

/** Manifest key recording that the realvirtual library reference was adopted (plan-778 F14). */
export const LIBRARY_PROJECT_MIGRATION_MARKER = 'rv-project/library-project-migration';
/** Identity of the realvirtual library project (twin of `REALVIRTUAL_LIBRARY_PROJECT_ID` in library-origin). */
export const REALVIRTUAL_LIBRARY_PROJECT_REF = 'prj_realvirtual_library';
/** Label of the `libraries[]` entry of the realvirtual library. */
export const REALVIRTUAL_LIBRARY_LABEL = 'realvirtual Library';
/** The official hosted library, additional to the bundled offline library. */
export const REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF = 'prj_realvirtual_hosted_library';
export const REALVIRTUAL_HOSTED_LIBRARY_LABEL = 'realvirtual Online Library';
export const REALVIRTUAL_HOSTED_LIBRARY_HINT = 'https://library.realvirtual.io/realvirtual/project.json';

/**
 * Build a fresh, minimal `rv-project/1.0` manifest.
 *
 * It lists the bundled and hosted realvirtual libraries (explicit but pre-filled)
 * and carries the library-migration marker from the start, so the migration
 * never runs on it and a later removal of the library is never undone.
 */
export function newProject(name: string): RvProject {
  const now = new Date().toISOString();
  return {
    schemaVersion: RV_PROJECT_SCHEMA_VERSION,
    id: newProjectId(),
    name,
    canonicalName: canonicalNameOf(name),
    createdAt: now,
    modifiedAt: now,
    provenance: { generator: 'realvirtual WEB', lastWriter: 'web' },
    documents: [],
    activeSceneId: null,
    settingsRef: { ref: PROJECT_SETTINGS_REF },
    libraries: [
      { projectId: REALVIRTUAL_LIBRARY_PROJECT_REF, label: REALVIRTUAL_LIBRARY_LABEL },
      {
        projectId: REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF,
        label: REALVIRTUAL_HOSTED_LIBRARY_LABEL,
        hint: REALVIRTUAL_HOSTED_LIBRARY_HINT,
      },
    ],
    [LIBRARY_PROJECT_MIGRATION_MARKER]: { at: now, added: false, hadLibraries: false, replaced: [], born: true },
  };
}
