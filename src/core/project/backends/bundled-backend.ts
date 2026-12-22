// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * bundled-backend — the read-only project that is always there.
 *
 * Its bytes come from the deploy root (`import.meta.env.BASE_URL`): the
 * models the build ships (`public/models/`, or the runtime `models.json`
 * manifest of a private deploy), the example scenes of the DemoRealvirtual project,
 * and — when the deploy has one — a `project.json` at the root.
 *
 * This is what makes "every scene lives in a project" true without a
 * filesystem API. A Safari user, an iPad, a Bunny/Firebase/CONNECT-embedded
 * customer build: all of them have this backend, so all of them have a
 * project. It carries no user data at all — the writable half is the browser
 * backend layered over it (§2.3, Phase 2).
 *
 * ## Sources are injected, discovery is not repeated
 *
 * `main.ts` already resolves the model list during boot, through several
 * deploy-specific paths (build-time glob, dev-only private-model endpoint,
 * runtime `models.json`). Re-deriving any of that here would mean two discovery
 * implementations that can disagree about what the build contains. So it is
 * passed in — which also makes this class testable without a bundler.
 *
 * ## It never invents a project (plan-735)
 *
 * A deploy root without a readable `project.json` used to be answered with a
 * synthetic demo project assembled from a build-time glob. Every channel
 * publishes a real manifest now — the public demo, the CONNECT bundle, the
 * customer workspace, and the projectless standard delivery, which generates
 * one — so a missing manifest is a broken deploy. `readManifest()` returns
 * `null` and says why, and the `scenes/index.json` catalogue that only the
 * synthetic manifest ever read is gone with it.
 */

import { migrateManifest } from '../rv-project-storage';
import { assertReadableScenePath } from '../rv-legacy-format';
import { decryptServedBytes, isEncryptedDeploy } from '../../persistence/rv-served-bytes';
import {
  bindCodeOpening, byteOriginOf, checkCodeBytes, createDocumentUrl, readTrackedBody,
  UNKNOWN_BYTE_ORIGIN, type CodeOpening,
} from '../../engine/rv-script-trust';
import {
  isValidProjectV2,
  type RvProject,
} from '../rv-project-types';
import {
  documentOfEntry,
  documentsOf,
  readDocuments,
  withDerivedDocuments,
  type DocumentStat,
} from '../rv-project-documents';
import type { RvDocumentEntry } from '../rv-project-types';
import type { SceneRevision } from '../rv-scene-record';
import {
  BackendNotWritableError,
  docPathOf,
  documentRecord,
  type DocRef,
  type DocumentRecord,
  type WriteDocumentOptions,
  type ProjectBackend,
  type ResolvedBackendBlob,
} from './project-backend';

/**
 * Stable id of the demo project every build has.
 *
 * The literal stays `prj_sample`: it is written into `localStorage`
 * (last project) and into cache ownership markers by every build shipped so
 * far. Renaming the *display* name is free, renaming the id would orphan all
 * of that.
 */
export const DEMO_PROJECT_ID = 'prj_sample';
/** Display name of that project — the home of the realvirtual demos. */
export const DEMO_PROJECT_NAME = 'DemoRealvirtual';
/** Canonical (slug) name, used by `?project=` deep links. */
export const DEMO_PROJECT_SLUG = 'demorealvirtual';
/**
 * Folder name of the demo project — on every carrier there is (plan-737).
 *
 * It used to mean one thing only: the folder `ProjectStore` looks for in a
 * user's local File System Access workspace. Since plan-737 it means the same
 * thing everywhere, which is the whole point of that plan — the demo is ONE
 * folder artefact, delivered byte-identically to five places:
 *
 *  - `public/demo-realvirtual/` in this checkout (the source of truth)
 *  - `demo-realvirtual/` on a deploy root, read over HTTP through
 *    {@link DEMO_BASE_PATH} below
 *  - the same folder in the community Git mirror
 *  - `projects/demo-realvirtual/` in a customer workspace (writable)
 *  - a user's own workspace folder of that name
 *
 * Because the name is the same in all five, none of them needs a rename step,
 * and `_workspaceDemoFolderExists()` keeps working unchanged.
 */
export const DEMO_PROJECT_FOLDER = 'demo-realvirtual';

/**
 * Base path of the demo instance's HTTP reads — the deploy-root half of
 * {@link DEMO_PROJECT_FOLDER}.
 *
 * Prefixed onto every relative fetch of the DEMO backend in {@link
 * BundledBackend._url}, so `project.json` resolves to
 * `<BASE_URL>demo-realvirtual/project.json` and each document path to a file
 * beside it. It is NOT applied to a remote/root backend — those address a
 * deploy root as a whole (see {@link BundledBackendOptions.basePath}).
 */
export const DEMO_BASE_PATH = `${DEMO_PROJECT_FOLDER}/`;
/**
 * The realvirtual component library AS A PROJECT, relative to the deploy root
 * (plan-778 Phase 3): id `prj_realvirtual_library`, its document ids the former
 * bundled catalog ids (that catalog file is gone since plan-778 Phase 4). This is the built-in location of that project — the library
 * project loader (`library-project-backends.ts`) reads `<BASE_URL>library/`
 * with a `BundledBackend`, so this file is what answers its `readManifest()`.
 * App-level like the catalog: never read through the demo backend's base path
 * and never trimmed from a delivery.
 */
export const REALVIRTUAL_LIBRARY_PROJECT_PATH = 'library/project.json';

/**
 * The asset endings a manifest row must carry to BE a document — the same list
 * `FolderBackend.ASSET_EXTENSIONS` walks for. Everything else a manifest
 * declares (`*.knowledge.md`, `*.connect.json`) is a file classified by its
 * ending, not a document card.
 */
const ASSET_EXTENSIONS = ['.glb', '.gltf', '.splat', '.ksplat', '.ply'];

function isBundledAssetPath(path: string): boolean {
  const lower = path.toLowerCase();
  return ASSET_EXTENSIONS.some(ext => lower.endsWith(ext));
}
/**
 * A document that lives under `models/` — the place, read off the path.
 *
 * One caller left: `_withDiscoveredModels` asks "does this host already declare
 * models of its own?" before folding a foreign deploy's `models.json` in.
 */
const MODELS_PREFIX = /^models\//i;

/** @deprecated Use {@link DEMO_PROJECT_ID}. */
export const SAMPLE_PROJECT_ID = DEMO_PROJECT_ID;
/** @deprecated Use {@link DEMO_PROJECT_NAME}. */
export const SAMPLE_PROJECT_NAME = DEMO_PROJECT_NAME;

export interface BundledModel {
  /** Absolute or base-relative URL of the GLB. */
  url: string;
  /** Display label — what the model selector shows today. */
  label: string;
}

export interface BundledBackendOptions {
  /** Deploy root. Defaults to `import.meta.env.BASE_URL`, or `/` outside a bundler. */
  baseUrl?: string;
  /**
   * Folder INSIDE the deploy root this backend reads from (plan-737).
   *
   * Empty by default, which is the deploy root itself — what a root instance
   * and every `getRemoteBackend()` instance want. The DEMO instance passes
   * {@link DEMO_BASE_PATH}, so a demo that ships as a folder is addressed as a
   * folder without every caller having to prefix its own paths.
   *
   * It is applied in {@link BundledBackend._url}, which is the single funnel
   * for `readManifest`, `readDocument`, `readDocumentUrl`, `readSettings` and
   * the `models.json` discovery — so there is no read path that can miss it.
   * Absolute URLs (`https://…`, `blob:`, `data:`) bypass it, as they always
   * bypassed the base URL.
   *
   * NOT applied to `library/project.json`: the library is app-level and lives
   * beside the demo folder, not inside it. Nothing here fetches it — the
   * subscription in the demo manifest's `libraries[]` is resolved by
   * the library project loader against the page base — and {@link REALVIRTUAL_LIBRARY_PROJECT_PATH}
   * stays a deploy-root-relative constant for that reason.
   */
  basePath?: string;
  /** Models the build ships, as `main.ts` resolved them. */
  models?: BundledModel[];
  /** Injectable for tests; defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
  /** Backend id. Defaults to `bundled:<baseUrl>`. */
  id?: string;
  /**
   * Discover models from the base URL itself, rather than having them injected
   * (plan-700 Phase 7, F12).
   *
   * Opt-in and off by default, so the deploy-root instance behaves exactly as
   * it always has: `main.ts` resolves that list through several deploy-specific
   * paths and a second discovery here would eventually disagree with it. A
   * *foreign* base URL has no such resolver — nobody ran a build against it —
   * so for that case a `models.json`, if the host publishes one, is read
   * directly (realvirtual's own deploys stopped publishing it with plan-759 —
   * a hosted deploy's manifest lists every document itself; a foreign host
   * from an older build may still carry one). (`scenes/index.json` was read here too until plan-735; a foreign
   * deploy's scenes are `documents[]` rows of its manifest now.)
   *
   * Discovery only ever FILLS IN: a `project.json` that lists its own models
   * keeps them. It never substitutes for a manifest — a host without a
   * `project.json` has no project, `models.json` or not (plan-735 R1).
   */
  discover?: boolean;
  /**
   * This instance reads the deploy ROOT beside a demo folder (`ProjectStore.getRootBackend()`).
   * Since plan-737 the hosted demo publishes no `project.json` at its root; its project lives in
   * `demo-realvirtual/`. A missing root manifest is then the normal shape and is logged as info.
   * A broken demo folder is still reported, by the demo backend itself (its own `readManifest()`).
   */
  missingRootManifestIsExpected?: boolean;
}

/**
 * Options of the deploy-root backend (`ProjectStore.getRootBackend`): base path '' and id
 * `bundled:root`. Only the public demo build publishes its project in demo-realvirtual/ and none at
 * the root (plan-737). On a customer delivery a missing root project.json is a broken deploy and
 * stays a warning (plan-735), even though the demo folder ships there too and would open instead.
 */
export function rootBackendOptions(opts?: BundledBackendOptions): BundledBackendOptions {
  return {
    ...opts, basePath: '', id: opts?.id ?? 'bundled:root',
    missingRootManifestIsExpected: __RV_TERMS_GATE__ === 'demo',
  };
}

export class BundledBackend implements ProjectBackend {
  readonly kind = 'bundled' as const;
  readonly id: string;
  /** Never. A deploy root is HTTP; there is nothing to write to. */
  readonly writable = false;

  private readonly _baseUrl: string;
  private readonly _basePath: string;
  private _models: BundledModel[];
  private readonly _fetch: typeof fetch | null;
  private readonly _discover: boolean;
  /** One discovery for every caller: concurrent readers await the same fetch. */
  private _discovery: Promise<void> | null = null;
  private _active = false;
  private _opening: CodeOpening = { manifest: UNKNOWN_BYTE_ORIGIN, closed: false, releases: new Set() };
  get codeOpening(): CodeOpening { return this._opening; }
  private _manifest: RvProject | null = null;
  /**
   * The one manifest read, shared by every caller. A boolean flag set before the fetch let a
   * concurrent second caller return `null` while the first fetch was still open: the boot reads
   * the demo manifest from the bundled registry (plan-2331 B12, not awaited) and from
   * `resolveActiveProject()` at nearly the same moment, and the resolve then fell through to the
   * empty workspace ("Browser project") instead of the demo (05.12.2026).
   */
  private _manifestRead: Promise<RvProject | null> | null = null;
  private readonly _missingRootManifestIsExpected: boolean;
  private _hasDeployedManifest = false;

  constructor(opts: BundledBackendOptions = {}) {
    this._baseUrl = normaliseBase(opts.baseUrl ?? defaultBaseUrl());
    this._basePath = normalisePath(opts.basePath ?? '');
    this._models = opts.models ?? [];
    this._fetch = opts.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this._discover = opts.discover === true;
    this._missingRootManifestIsExpected = opts.missingRootManifestIsExpected === true;
    // The base PATH belongs in the id, or the demo instance and the root
    // instance of the same deploy would be indistinguishable — they share a base
    // URL and differ only by folder, and backend ids are how the store, the
    // dashboard and every diagnostic tell two backends apart.
    this.id = opts.id ?? `bundled:${this._baseUrl}${this._basePath}`;
  }

  /** The deploy root this backend reads from. Always ends in `/`. */
  get baseUrl(): string { return this._baseUrl; }

  /**
   * The folder inside that root, `''` for the root itself. Ends in `/` when set.
   *
   * Exposed so a caller can tell a ROOT instance from the DEMO instance without
   * comparing ids — which is what `resolveActiveProject()` needs after plan-737
   * split the two apart.
   */
  get basePath(): string { return this._basePath; }

  get isActive(): boolean { return this._active; }

  // ─── Read ─────────────────────────────────────────────────────────────

  /**
   * The deploy's own `project.json` — or `null`, audibly (plan-735 F6/F7).
   *
   * A customer deploy already carries `project.json` at the root — the same
   * file `scripts/_bunny-lib.mjs` reads. It is a *deploy* manifest with a
   * different schema, so it goes through `migrateManifest()` exactly like a
   * folder manifest does.
   *
   * ## There is no invented project behind this any more
   *
   * Until plan-735 a deploy root without a readable manifest was answered with
   * a SYNTHETIC one, assembled from the build-time glob over
   * `/public/models/*.glb`. That made "every deploy has a project" true by
   * making the viewer imagine one, and it hid every real failure behind it: a
   * 404, a CORS rejection, a CDN error page and a corrupt manifest all produced
   * the same cheerful demo project. Since plan-735 every channel publishes a
   * real `project.json` — including the projectless standard-customer delivery,
   * which now generates one — so a missing manifest is a broken deploy and is
   * reported as one. One shape is the exception since plan-737: the hosted demo
   * publishes its project in `demo-realvirtual/`, not at the root, so the ROOT
   * backend of such a deploy (`missingRootManifestIsExpected`) reports the
   * missing root file as info; the demo folder's own backend still warns.
   *
   * The three causes below are deliberately reported TOGETHER: `_fetchJson()`
   * cannot tell them apart. A 404, a CORS-blocked cross-origin read and a
   * `file://` reject all surface as `deployed === null`, because the first is a
   * `!resp.ok` and the other two are a thrown `fetch`. Naming all three in one
   * sentence is honest; pretending to have diagnosed one of them would not be.
   */
  readManifest(): Promise<RvProject | null> {
    this._manifestRead ??= this._readManifestOnce();
    return this._manifestRead;
  }

  private async _readManifestOnce(): Promise<RvProject | null> {
    await this._discoverSources();
    const deployed = await this._fetchJson('project.json');
    const parsed = deployed ? migrateManifest(deployed) : null;
    // A deploy manifest is FOREIGN: nobody ran the folder conversion over it,
    // so it may still carry only the legacy arrays. Derive its documents on the
    // way in, or a customer deploy built before phase 6 would show nothing.
    const migrated = parsed ? withDerivedDocuments(parsed) : null;
    // ── The V2 gate (plan-726 F11b) ────────────────────────────────────
    //
    // It used to be missing entirely, and that was not a small gap: the only
    // validation on this path is `migrateManifest()`'s, which calls
    // `isValidProjectV1()` — and V1 does not look at `documents[]` at all. A
    // deploy whose manifest declared a document with no `id`, or `documents`
    // as an object, was adopted without a word and then showed an empty
    // project. Since plan-726 the root `project.json` is the boot SSOT of the
    // public demo, so "adopted silently and wrong" is the worst of the three
    // possible answers.
    //
    // Checked AFTER `withDerivedDocuments()` on purpose: a legitimate
    // pre-phase-6 customer manifest carries `models[]`/`scenes[]` and no
    // `documents[]`, and it is that derivation — not the file on disk — that
    // this build actually consumes. Validating the raw bytes would reject
    // every unmigrated deploy that works perfectly well.
    //
    // The warning is the other half. This file carried ZERO `console.*` calls,
    // which is why every failure here (404, HTML error page, corrupt JSON,
    // invalid schema) looked identical from the outside: the synthetic demo
    // project, quietly. The fallback is still the right behaviour — a broken
    // manifest must not be a white page — but it has to be audible.
    // One shape has to be judged on the RAW bytes, before derivation:
    // `documents` present but not an array. `withDerivedDocuments()` treats
    // that as "no document list" and derives an EMPTY one from the (absent)
    // legacy arrays, so the manifest would pass the V2 gate below as a valid
    // project with zero documents — adopted in silence, showing nothing. That
    // is the exact failure F11b exists to end, and it is distinguishable only
    // here, while the original field is still visible.
    const rawDocuments = (deployed as { documents?: unknown } | null)?.documents;
    const shapeOk = rawDocuments === undefined || Array.isArray(rawDocuments);
    const valid = migrated !== null && shapeOk && isValidProjectV2(migrated);
    // Two different failures, two different sentences — and NEITHER is silent
    // any more (plan-735 4c). `deployed !== null` means the file was there and
    // parsed as JSON, so the manifest is wrong rather than absent.
    if (deployed !== null && !valid) {
      console.warn(
        `[bundled] ${this._url('project.json')} is not a valid v2 project manifest `
        + '(schemaVersion/id/name, or a documents[] entry without id or path). '
        + 'This deploy root has no project — the viewer will not invent one.',
      );
    } else if (deployed === null && this._missingRootManifestIsExpected) {
      // The hosted demo since plan-737: its root publishes no project.json, the demo project sits
      // in `demo-realvirtual/` and is read by its own backend, which warns if THAT folder is
      // broken. A warning here fired on every visit to a healthy demo and pointed at the wrong file.
      console.info(
        `[bundled] ${this._url('project.json')} is not published — expected for the hosted demo, whose `
        + `project lives in ${DEMO_BASE_PATH} (plan-737).`,
      );
    } else if (deployed === null) {
      // The line plan-735 exists to add: outside the hosted-demo root (a customer deploy, a
      // served `?projectUrl=` deploy, the demo folder itself) a missing manifest is a broken
      // deploy, so the silence goes.
      console.warn(
        `[bundled] ${this._url('project.json')} could not be read — it is missing (404), `
        + 'blocked by CORS, or unreachable from this origin (a file:// page cannot fetch it). '
        + 'This deploy root has no project; nothing will be shown until it publishes one.',
      );
    }
    this._hasDeployedManifest = valid;
    if (!valid) this._opening.manifest = UNKNOWN_BYTE_ORIGIN;
    this._manifest = valid ? this._withDiscoveredModels(migrated) : null;
    return this._manifest;
  }

  /**
   * True when the base URL actually served a readable, valid `project.json`.
   *
   * Since plan-735 this is exactly `readManifest() !== null` — the synthetic
   * fallback that used to make the two differ is gone. It stays as a named
   * predicate because that is what its callers read it as: `project-store.ts`
   * uses it to decide whether a deploy has SAID what its project is, and
   * `diagnoseKioskBoot()` (plan-721 F8) uses it as the appliance's boot verdict,
   * where "no project served" and "project served but empty" must remain two
   * different answers. Meaningful after `readManifest()` has been awaited.
   */
  hasDeployedManifest(): boolean { return this._hasDeployedManifest; }

  /**
   * Read a shipped scene. GLB bytes, and nothing else (plan-413 phase 6).
   *
   * A deploy is read-only, so there is no precondition to honour here — but it
   * still has to be able to *serve* a GLB scene, or a project published after
   * the plan-397 migration would not open from its own deploy root.
   *
   * A foreign deploy built before phase 3 still publishes `.scene.json`
   * examples. Those now get the F10 refusal instead of a JSON branch: the
   * remedy is to rebuild that deploy, and saying so is more use than silently
   * serving a format nothing downstream understands.
   */
  async readDocument(ref: DocRef): Promise<DocumentRecord | null> {
    const relPath = docPathOf(ref);
    assertReadableScenePath(relPath);
    const opening = this._opening;
    const bytes = await this._fetchBytes(relPath);
    if (!bytes) return null;
    // By PATH over the ONE list (plan-744 F3). It used to ask
    // `sceneDocumentsOf()` first, which filtered the same list down to the
    // rows whose path happened to start with `scenes/` — so a deploy's
    // root-level document was read back without the `id`/`name` its own
    // manifest row carries.
    const meta = documentsOf(await this.readManifest()).find(e => e.path === relPath);
    if (opening.closed) throw new Error('Project closed during read');
    bindCodeOpening(bytes.buffer as ArrayBuffer, opening, meta?.id, relPath);
    return documentRecord(bytes, { ...meta, path: relPath });
  }

  async readSettings(relPath?: string): Promise<unknown | null> {
    return this._fetchJson(relPath ?? 'settings/project-settings.json');
  }

  // ─── Listing ──────────────────────────────────────────────────────────

  /**
   * Every file the manifest declares — the manifest IS the walk here.
   *
   * An HTTP deploy cannot enumerate its directory, so this is the only honest
   * answer it can give, and it is enough for what reads it:
   * {@link listProjectFiles} classifies the paths by ending, which is how a
   * `*.knowledge.md` gets its own icon and detail pane instead of rendering as
   * a model card. Declared asset files are documents and are filtered out here,
   * exactly as the folder backend's own listing separates the two.
   */
  async listAllFiles(): Promise<string[]> {
    return (readDocuments(await this.readManifest()) ?? [])
      .map(d => (typeof d.path === 'string' ? d.path : ''))
      .filter(path => path !== '' && !isBundledAssetPath(path));
  }

  /**
   * The one list (plan-413 §2.4) — documents-first since plan-736.
   *
   * The manifest IS this backend's file scan: an HTTP deploy cannot walk its
   * directory, so the declared `documents[]` rows ARE the list, filtered to
   * asset files exactly as the folder backend's walk filters the files it
   * finds. A `*.knowledge.md` or `*.connect.json` is not a document — it is a
   * file classified by its ending, published via {@link listAllFiles}, which
   * gives it its own icon and pane. No section machinery: the pre-736 assembly
   * from the three prefix-filtered listings dropped every ROOT-LEVEL document
   * (the folder is a place, not a type — plan-716), and the demo manifest
   * declares nothing but root-level documents.
   */
  async listDocuments(): Promise<RvDocumentEntry[]> {
    const declared = readDocuments(await this.readManifest()) ?? [];
    const out: RvDocumentEntry[] = [];
    for (const row of declared) {
      if (!row || typeof row.path !== 'string' || !isBundledAssetPath(row.path)) continue;
      // A hand-edited manifest may omit id or name; the ONE lift mints them
      // (plan-744 F2) — id from the path, name from label-then-stem. It used
      // to be spelled out again here, and the local copy stripped only the
      // last extension, so `Line.scene.glb` listed as "Line.scene".
      out.push(documentOfEntry(row));
    }
    return out;
  }

  /**
   * Never scanned — and that is a decision, not a gap (§2.5, SOL R1-7).
   *
   * Two reasons, either sufficient. `fetch` gives no `mtime` worth trusting
   * (a CDN's `Last-Modified` describes the cache entry, not the artefact), so
   * the pre-filter would never clear and every open would re-download every
   * GLB. And there is nothing to reconcile: a bundled deploy is read-only, so
   * its manifest cannot fall behind bytes that nobody can change. An empty
   * stat list is how a backend says "my manifest is authoritative".
   */
  async statDocuments(): Promise<DocumentStat[]> { return []; }

  // ─── Lifecycle ────────────────────────────────────────────────────────

  /** Activation is bookkeeping only — there is no writer to bring up. */
  async activate(): Promise<void> {
    if (this._opening.closed) this._opening = { manifest: this._opening.manifest, closed: false, releases: new Set() };
    this._active = true;
  }
  async deactivate(): Promise<void> {
    this._active = false;
    this._opening.closed = true;
    for (const release of this._opening.releases) release();
  }

  // ─── Write — all of it refused ────────────────────────────────────────

  /**
   * Refused before the precondition is even looked at (plan-709 §2.3).
   *
   * The parameters are accepted and ignored: "read-only" outranks every
   * `expectedRevision`, so nothing here reads one — not even `'create'`, which
   * is the mode a reader might otherwise expect to slip through. It does not.
   */
  async writeDocument(
    _ref: DocRef,
    _bytes: Uint8Array,
    _opts: WriteDocumentOptions,
  ): Promise<{ revision: SceneRevision }> {
    throw new BackendNotWritableError(this.id, 'read-only');
  }
  async deleteDocument(_ref: DocRef): Promise<void> {
    throw new BackendNotWritableError(this.id, 'read-only');
  }

  async readDocumentUrl(ref: DocRef): Promise<ResolvedBackendBlob | null> {
    // plan-759 F6: on an encrypted deploy the CDN URL would hand the caller an
    // RVE1 envelope, and every caller of this method fetches the URL itself
    // (thumbnails, the library provider, document transfer). So the bytes are
    // fetched and decrypted HERE and handed out as a blob URL that `release()`
    // revokes — the callers stay untouched, and none of them can see ciphertext.
    const opening = this._opening;
    const path = docPathOf(ref);
    // Ordinary links need only URL resolution. Keep manifest evidence for models and decrypted blobs.
    if (isEncryptedDeploy() || isBundledAssetPath(path.split(/[?#]/, 1)[0])) await this.readManifest();
    if (opening.closed) throw new Error('Project closed during read');
    if (isEncryptedDeploy()) {
      const bytes = await this._fetchBytes(path);
      if (!bytes) return null;
      return createDocumentUrl(bytes, opening);
    }
    return { url: this._url(path), release: () => {} };
  }

  /** No queue, nothing to await. Present so callers need no `kind` check. */
  async flush(): Promise<void> {}

  // ─── Internals ────────────────────────────────────────────────────────

  /**
   * Fill a FOREIGN host's `models` section from its own `models.json`.
   *
   * ## What this used to be, and why the rest of it is gone (plan-735)
   *
   * `_withBundledSections()` folded the build's discovered models AND the
   * `scenes/index.json` catalogue into any manifest that declared neither. The
   * scenes half went with plan-731; the models half went here, and it was the
   * more dangerous of the two — it ran on EVERY valid manifest, so a customer
   * project that simply did not list its models was silently completed from
   * whatever the build-time glob had found. That is Vektor B of plan-735 §2.2:
   * remove the glob and those projects boot to an empty viewport. Every private
   * manifest declares its own models since plan-735 Phase 2, so the fill is not
   * needed for OUR manifests and is not offered to them.
   *
   * What survives is the half that is not a fill at all but a READ at a system
   * boundary: a foreign deploy root reached through `discover` publishes
   * `models.json`, that file is the host's own statement about its models, and
   * folding it in is how `plan-700 F12` reads someone else's deploy. It runs
   * ONLY with `discover: true`, and only when the manifest declares no models
   * of its own — a host that lists them keeps its own order and labels.
   */
  private _withDiscoveredModels(project: RvProject): RvProject {
    if (!this._discover || this._models.length === 0) return project;
    const declared = readDocuments(project) ?? [];
    // "Does this host already declare its models?" — asked of the PATHS, not of
    // a stored section (plan-736 §2.3 #4). A bundled manifest is a deploy
    // manifest: every row in it carries a real project-relative path, because a
    // deploy has real files. So the `models/` prefix is not a heuristic here, it
    // is the same fact the section field was recording, read from where it
    // actually lives.
    if (declared.some(d => MODELS_PREFIX.test(typeof d.path === 'string' ? d.path : ''))) {
      return project;
    }
    const added = this._models.map(m => documentOfEntry({ path: m.url, label: m.label }));
    if (added.length === 0) return project;
    return { ...project, documents: [...declared, ...added] };
  }

  /**
   * Fill `models` from the base URL when nothing was injected.
   *
   * Only runs with `discover: true`, and only when the caller left the list
   * empty — a caller that passed one is the authority on it. `models.json` is a
   * `string[]` of GLB filenames (the format every deploy has published since
   * `stagePrivateProject` first wrote it). It not being there is the normal case
   * for a bare deploy, and it is not an error.
   *
   * The `scenes/index.json` read is GONE (plan-735 3b). It fed
   * `_publishedEntries()`, which fed the synthetic manifest, which no longer
   * exists — so the whole foreign-example-catalogue chain, moved into this file
   * by plan-731, had no consumer left. A foreign deploy's example scenes are
   * `documents[]` rows of its `project.json`, exactly like ours.
   */
  private _discoverSources(): Promise<void> {
    if (!this._discover) return Promise.resolve();
    this._discovery ??= this._discoverSourcesOnce();
    return this._discovery;
  }

  private async _discoverSourcesOnce(): Promise<void> {
    if (this._models.length === 0) {
      const listed = await this._fetchJson('models.json');
      if (Array.isArray(listed)) {
        this._models = listed
          .filter((f): f is string => typeof f === 'string' && f.length > 0)
          .map(filename => ({
            url: this._url(`models/${filename}`),
            label: filename.replace(/\.glb$/i, ''),
          }));
      }
    }
  }

  /**
   * The one place a relative path becomes a URL — base URL, then base path.
   *
   * Every read this class performs funnels through here (`_fetchJson`,
   * `_fetchBytes`, `readDocumentUrl`, the `models.json` discovery), which is
   * what makes {@link BundledBackendOptions.basePath} a complete statement
   * rather than something each call site has to remember.
   *
   * An ABSOLUTE path or URL is returned untouched, and that is load-bearing for
   * more than the obvious `https://` case: `_withDiscoveredModels()` folds a
   * foreign host's `models.json` in as absolute URLs, and those must not be
   * re-based against anything.
   */
  private _url(relPath: string): string {
    if (/^(https?:)?\/\//i.test(relPath) || relPath.startsWith('blob:') || relPath.startsWith('data:')) {
      return relPath;
    }
    return `${this._baseUrl}${this._basePath}${relPath.replace(/^\/+/, '')}`;
  }

  /** Same posture as {@link _fetchJson}, for a binary body. */
  private async _fetchBytes(relPath: string): Promise<Uint8Array | null> {
    if (!this._fetch) return null;
    let resp: Response;
    try {
      // `no-cache`, not `no-store` — same reasoning as _fetchJson (plan-726 §8): an
      // unchanged document costs a conditional request, not a full re-download.
      resp = await this._fetch(this._url(relPath), { cache: 'no-cache' });
    } catch {
      return null;
    }
    if (!resp.ok) return null;
    // plan-759 F6: THE decrypt seam. An envelope without a session key is an
    // error the caller must see, never a null that reads like "no such file".
    // `readTrackedBody` tokens exactly this body buffer with the final,
    // non-redirected response URL (script trust, rv-script-trust.ts). The
    // decrypt seam carries that origin onto authenticated plaintext, and
    // `arrayBufferOf` hands this same buffer to the loader.
    const plain = await decryptServedBytes(await readTrackedBody(resp, { stream: false }), this._url(relPath));
    return new Uint8Array(plain);
  }

  private async _fetchJson(relPath: string): Promise<unknown | null> {
    if (!this._fetch) return null;
    let resp: Response;
    try {
      // `no-cache`, not `no-store` (plan-726 §8). Both guarantee freshness;
      // only one of them lets the CDN answer `304 Not Modified` against the
      // ETag, and this file is on the critical path of every single boot —
      // `readManifest()` is awaited before the SceneStore even exists. Under
      // `no-store` the whole manifest came down again on every reload; under
      // `no-cache` an unchanged one costs a conditional request. What must NOT
      // happen is the third option — caching it like a hashed build asset — so
      // this stays an explicit revalidation and never `immutable`.
      resp = await this._fetch(this._url(relPath), { cache: 'no-cache' });
    } catch {
      // Offline, CORS-blocked, or a host that is not there. A missing optional
      // file is the normal case here, not an error.
      return null;
    }
    if (!resp.ok) return null;
    try {
      if (relPath !== 'project.json' || typeof resp.arrayBuffer !== 'function') return await resp.json();
      const bytes = await readTrackedBody(resp, { stream: false });
      await checkCodeBytes(byteOriginOf(bytes), bytes, this._url(relPath));
      const manifest: unknown = JSON.parse(new TextDecoder().decode(bytes));
      this._opening.manifest = byteOriginOf(bytes);
      return manifest;
    } catch (e) {
      // The server ANSWERED and the body is not JSON — a truncated upload, an
      // HTML error page served with 200, a hand-edit that lost a brace. That is
      // a broken deploy artefact, not an absent optional file, and staying
      // silent about it is what made a corrupt `project.json` indistinguishable
      // from having none (plan-726 F11b).
      console.warn(`[bundled] ${this._url(relPath)} is not valid JSON:`, e);
      return null;
    }
  }
}

// ─── The foreign example catalogue is GONE (plan-735 3b) ─────────────────
//
// `PublishedSceneEntry`, `parsePublishedIndex()`, `publishedScenePath()` and
// `publishedSceneId()` lived here since plan-731 moved them out of
// `rv-published-scenes` (which became the `published:` ALIAS and stopped being
// a catalogue). Their only consumer was `_publishedEntries()`, and its only
// consumer was the synthetic manifest — so removing that removed the last
// reader of the `scenes/index.json` format anywhere in the app.
//
// A deploy's example scenes are `documents[]` rows of its `project.json`, ours
// and a foreign one alike. `src/core/hmi/scene/rv-published-scenes.ts` still
// owns the `published:` id alias, which is a different thing: an ADDRESS for a
// document, not a second catalogue of what exists.

// ─── The built-in demo catalog is GONE (plan-737 Phase 3) ──────────────
//
// BUILTIN_CATALOG_PROVIDER_ID/_SOURCE_ID/_LABEL, bundledCatalogEntries(),
// dedupeBundledEntries() and bundledFileNameOf() lived here since plan-445 F6.
// They turned listModels() into a read-only "Built-in demos" root in the
// project explorer.
//
// The adapter was sound; the thing it adapted stopped existing. It rested on
// "the demos are a deploy artefact, not a project", and it showed:
//
//  - in a CUSTOMER delivery the bundled backend lists the CUSTOMER's models,
//    so their own machines appeared under a heading reading "Built-in demos";
//  - on the demo deploy the rows WERE the open project's rows, which is why it
//    needed a skip for backendKind === 'bundled' AND a name-based dedupe
//    against the project's own paths just to stay merely redundant.
//
// Since plan-737 the demo is an ordinary project on every channel, so the
// project list itself answers both. Deleted outright, with no transition
// period (user decision, Grill Q6).

function defaultBaseUrl(): string {
  try {
    return (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';
  } catch {
    return '/';
  }
}

function normaliseBase(base: string): string {
  const b = base || '/';
  return b.endsWith('/') ? b : `${b}/`;
}

/**
 * A folder segment as `_url()` wants it: no leading slash, one trailing slash,
 * and `''` for "no folder at all".
 *
 * Accepting the sloppy spellings (`/demo-realvirtual`, `demo-realvirtual`) is
 * cheap here and removes a whole class of double-slash URL that a static host
 * answers with a 404 while looking perfectly correct in a log line.
 */
function normalisePath(path: string): string {
  const p = path.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return p === '' ? '' : `${p}/`;
}

