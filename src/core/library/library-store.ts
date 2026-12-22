// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { whenUsageGranted, whenInteractionReleased, needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from '../hmi/usage-gate';
import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';

/**
 * library-store — catalog state, lifted out of the Layout Planner (plan-372 §2.6.1).
 *
 * Everything about *which libraries exist and what is in them* used to be
 * private state of `LayoutStore`. The Projects dashboard needs the same state,
 * and it must be the SAME state — two copies would disagree the moment a user
 * added a library in one of the two windows.
 *
 * So the fields, the mutators and the free helper functions moved here verbatim.
 * `LayoutStore` keeps its whole public surface and delegates (§2.6.2): it
 * subscribes to this store in its constructor and rebuilds a *combined*
 * snapshot on every library mutation, so no existing React consumer notices the
 * split.
 *
 * ## The one behaviour that is genuinely new: the origin policy (§2.6.3)
 *
 * `addCatalog` now takes a {@link LibraryOrigin}. Only `'user'` is persisted
 * into the global list, and promotion is monotone. The subtle part is the
 * pre-existing early return for an already-registered URL: the promotion has to
 * happen **before** it, otherwise a library that arrived first from a config
 * default and was *then* explicitly added by the user would never be marked
 * `'user'` — and would vanish on the next restart.
 */

import {
  LS_KEY_ACTIVE_TAB,
  LS_KEY_ORIGINS,
  LS_KEY_URLS,
  isPersistedOrigin,
  promoteOrigin,
  type LibraryCatalog,
  type LibraryCatalogEntry,
  type LibraryOrigin,
  type LibrarySnapshot,
} from './library-types';
import { isSha256, setAssetHash } from './rv-asset-hash-registry';

// ─── Catalog response parsing ────────────────────────────────────────────

/**
 * Turn the body of a successful catalog fetch into a catalog or a message a
 * user can act on. A missing catalog on a dev server or an SPA host does not
 * answer 404 but the app's `index.html` with status 200; parsing that as JSON
 * surfaced "Unexpected token '<', "<!DOCTYPE"… is not valid JSON" in the
 * library panel (nighttest 2026-11-08). An HTML answer therefore means "not
 * found", a non-JSON body names the url, and only a parsed object with an
 * `entries` array is a catalog.
 */
export function parseCatalogResponse(
  body: string,
  contentType: string | null,
  url: string,
): { ok: true; data: LibraryCatalog } | { ok: false; error: string } {
  const head = body.trimStart().slice(0, 64).toLowerCase();
  if ((contentType ?? '').toLowerCase().includes('text/html') || head.startsWith('<!doctype') || head.startsWith('<html')) {
    return { ok: false, error: `Library not found: ${url}` };
  }
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: false, error: `Library catalog is not valid JSON: ${url}` };
  }
  if (!data || typeof data !== 'object' || !Array.isArray((data as LibraryCatalog).entries)) {
    return { ok: false, error: 'Invalid catalog format' };
  }
  return { ok: true, data: data as LibraryCatalog };
}

// ─── URL / entry normalization (moved verbatim) ─────────────────────────

/** Resolve a potentially relative URL against a base URL. */
export function resolveUrl(base: string, relative: string): string {
  // Already absolute
  if (/^https?:\/\//i.test(relative) || relative.startsWith('blob:')) return relative;
  // Starts with ./ or ../ — resolve against base
  try {
    return new URL(relative, base).href;
  } catch {
    // Fallback: simple concatenation
    const b = base.endsWith('/') ? base : base + '/';
    return b + relative.replace(/^\.\//, '');
  }
}

/**
 * Carry a catalog entry's `sha256` / `sizeBytes` over to the normalized entry
 * and record them in the url → hash registry under the RESOLVED url (plan-508
 * F4) — the url every loader will ask with. A malformed or absent hash sets
 * nothing: the load then keeps the url-keyed, revalidating cache path.
 */
function withAssetHash(
  entry: LibraryCatalogEntry,
  raw: Partial<LibraryCatalogEntry>,
  url: string,
): LibraryCatalogEntry {
  if (!isSha256(raw.sha256)) return entry;
  entry.sha256 = raw.sha256;
  const size = typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : undefined;
  if (size !== undefined) entry.sizeBytes = size;
  if (url) setAssetHash(url, size !== undefined ? { sha256: raw.sha256, sizeBytes: size } : { sha256: raw.sha256 });
  return entry;
}

/**
 * The picture of a raw catalog entry (plan-776 F11): an explicit `thumbnailUrl`
 * (cloud, Asset Manager, SimReady — absolute, or relative to the catalog) wins;
 * otherwise the saved-thumbnail pointer `thumbnail`
 * (`<Category>/.thumbnails/<id>.<hash8>.webp`, written by the catalog builder),
 * resolved against the catalog base URL. A relative pointer with a `..` segment
 * is refused — a catalog names files inside itself. Catalog pointers are not
 * validated against an id: a hand-written `PalletHandling/x.png` is a valid
 * picture.
 */
function catalogThumbnailUrl(raw: { thumbnailUrl?: unknown; thumbnail?: unknown }, baseUrl: string): string {
  if (typeof raw.thumbnailUrl === 'string' && raw.thumbnailUrl !== '') return resolveUrl(baseUrl, raw.thumbnailUrl);
  const pointer = typeof raw.thumbnail === 'string' ? raw.thumbnail.trim() : '';
  if (pointer === '') return '';
  const relative = !/^[a-z][a-z0-9+.-]*:/i.test(pointer) && !pointer.startsWith('/');
  if (relative && pointer.split('/').some(seg => seg === '..')) return '';
  return resolveUrl(baseUrl, pointer);
}

/** Auto-fill missing fields on a catalog entry. */
export function normalizeCatalogEntry(
  raw: Partial<LibraryCatalogEntry> & { glbUrl?: string; splatUrl?: string; thumbnail?: string },
  baseUrl: string,
): LibraryCatalogEntry {
  // Virtual DES entries have no GLB — pass through with defaults
  if (raw.virtual) {
    return {
      id: raw.id ?? raw.desType?.toLowerCase() ?? 'virtual',
      name: raw.name ?? raw.desType ?? 'Virtual Component',
      category: raw.category ?? 'des',
      glbUrl: '',
      thumbnailUrl: '',
      footprintMm: raw.footprintMm,
      tags: raw.tags,
      pivotToFloor: raw.pivotToFloor,
      plugin: raw.plugin,
      virtual: true,
      desType: raw.desType,
      desConfig: raw.desConfig,
      gizmoSize: raw.gizmoSize,
      ...(raw.virtualPorts ? { virtualPorts: raw.virtualPorts } : {}),
      ...(raw.virtualChildren ? { virtualChildren: raw.virtualChildren } : {}),
    };
  }

  // Procedural path blocks (plan-628 8.1) — no GLB, placed through the path
  // network's commands; a missing kind/params never invents one.
  if (raw.pathBlock && typeof raw.pathBlock.kind === 'string') {
    return {
      id: raw.id ?? `path-block:${raw.pathBlock.kind}`,
      name: raw.name ?? raw.pathBlock.kind,
      category: raw.category ?? 'des',
      glbUrl: '',
      thumbnailUrl: catalogThumbnailUrl(raw, baseUrl),
      tags: raw.tags,
      collections: raw.collections,
      noPrefetch: true,
      pathBlock: {
        kind: raw.pathBlock.kind,
        params: raw.pathBlock.params ? JSON.parse(JSON.stringify(raw.pathBlock.params)) as Record<string, unknown> : {},
      },
    };
  }

  // Splat entries — splatUrl instead of glbUrl
  if (raw.splatUrl) {
    const splatUrlRaw = raw.splatUrl;
    const filename = splatUrlRaw.split('/').pop() ?? splatUrlRaw;
    const stem = filename.replace(/\.(splat|ksplat|ply)$/i, '');
    const id = raw.id ?? stem.toLowerCase().replace(/\s+/g, '-');
    const name = raw.name ?? stem.replace(/[_-]/g, ' ');
    const splatUrl = resolveUrl(baseUrl, splatUrlRaw);
    const thumbnailUrl = catalogThumbnailUrl(raw, baseUrl);
    return withAssetHash({
      id,
      name,
      category: raw.category ?? 'splat',
      splatUrl,
      thumbnailUrl,
      footprintMm: raw.footprintMm,
      tags: raw.tags,
      pivotToFloor: raw.pivotToFloor,
      plugin: raw.plugin,
      collections: raw.collections,
    }, raw, splatUrl);
  }

  const glbUrlRaw = raw.glbUrl ?? '';
  const filename = glbUrlRaw.split('/').pop() ?? glbUrlRaw;
  const stem = filename.replace(/\.glb$/i, '');
  const id = raw.id ?? stem.toLowerCase().replace(/\s+/g, '-');
  const name = raw.name ?? stem.replace(/[_-]/g, ' ');
  const category = raw.category ?? 'custom';
  const glbUrl = resolveUrl(baseUrl, glbUrlRaw);
  const thumbnailUrl = catalogThumbnailUrl(raw, baseUrl);
  return withAssetHash({
    id,
    name,
    category,
    glbUrl,
    ...(typeof raw.componentType === 'string' && raw.componentType.trim()
      ? { componentType: raw.componentType.trim() } : {}),
    thumbnailUrl,
    footprintMm: raw.footprintMm,
    tags: raw.tags,
    pivotToFloor: raw.pivotToFloor,
    plugin: raw.plugin,
    collections: raw.collections,
  }, raw, glbUrl);
}

// ─── GitHub repository scanning (moved verbatim) ────────────────────────

interface GitHubRepoRef {
  owner: string;
  repo: string;
  branch?: string;
  subpath: string;
}

/**
 * Parse a GitHub repo / folder URL into its parts. Returns null for anything
 * that is not a github.com repo URL. Handles:
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo/tree/branch
 *   https://github.com/owner/repo/tree/branch/sub/folder
 */
export function parseGitHubRepoUrl(url: string): GitHubRepoRef | null {
  const m = url.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?(?:\/tree\/([^/?#]+)(?:\/([^?#]*))?)?\/?(?:[?#].*)?$/i,
  );
  if (!m) return null;
  return {
    owner: m[1],
    repo: m[2],
    branch: m[3],
    subpath: (m[4] ?? '').replace(/\/+$/, ''),
  };
}

/**
 * True when `url` should be treated as a GitHub repository to SCAN for `.glb`
 * files (rather than a `catalog.json` to fetch). A github.com URL that does not
 * point at a `.json` file qualifies; a `.../blob/.../catalog.json` URL does not
 * (it is handled by the regular catalog-fetch path).
 */
export function isGitHubRepoScanUrl(url: string): boolean {
  if (/\.json(\?|#|$)/i.test(url)) return false;
  if (/\/blob\//i.test(url)) return false; // a blob points at a single file, not a folder
  return parseGitHubRepoUrl(url) !== null;
}

/**
 * True for any github.com / raw.githubusercontent.com catalog URL.
 *
 * GitHub libraries load from a deliberate act — the Add-Library dialog, a
 * constructor `catalogUrls` option, a `?library=<url>` parameter, or the
 * `libraries[]` of the project the user opened. The one path that still does
 * NOT pull one in is a restored legacy scene's `catalogUrls`, which is
 * read-compat for a list the user never curated.
 *
 * The rule used to be absolute: no GitHub URL was ever persisted or restored,
 * so a repo the user typed into the dialog appeared once and was gone after the
 * next reload. The case it was actually guarding against is narrower — a
 * former-default GitHub library that leaked into a user's storage and would
 * then re-scan GitHub (and 404) on every boot without the user ever adding it.
 * A leaked URL like that carries NO recorded origin, so `_persistUrls` and
 * `restoreFromStorage` now key on an explicit `user` origin instead: the leak
 * still self-heals, and a deliberate add survives a restart.
 */
export function isGitHubCatalogUrl(url: string): boolean {
  return /^https?:\/\/(raw\.githubusercontent\.com|github\.com)\//i.test(url.trim());
}

/**
 * Scan a GitHub repository (optionally a subfolder) for `.glb` files via the
 * public GitHub API and build a `LibraryCatalog` from them — no `catalog.json`
 * required. Each `.glb` becomes an entry whose `glbUrl` is its raw URL; the
 * immediate parent folder becomes a collection chip. Throws on failure so the
 * caller can record a catalog error.
 */
export async function buildCatalogFromGitHub(url: string): Promise<LibraryCatalog> {
  const ref = parseGitHubRepoUrl(url);
  if (!ref) throw new Error('Not a GitHub repository URL');
  const { owner, repo } = ref;

  // Resolve the default branch when the URL did not specify one.
  let branch = ref.branch;
  if (!branch) {
    const repoResp = await fetch(`https://api.github.com/repos/${owner}/${repo}`);
    if (!repoResp.ok) {
      throw new Error(repoResp.status === 403
        ? 'GitHub API rate limit reached — try again later'
        : `GitHub repo lookup failed: HTTP ${repoResp.status}`);
    }
    branch = ((await repoResp.json()) as { default_branch?: string }).default_branch ?? 'main';
  }

  // One recursive tree listing returns every path in the repo.
  const treeResp = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
  );
  if (!treeResp.ok) {
    throw new Error(treeResp.status === 403
      ? 'GitHub API rate limit reached — try again later'
      : `GitHub tree fetch failed: HTTP ${treeResp.status}`);
  }
  const treeData = (await treeResp.json()) as {
    tree?: Array<{ path: string; type: string }>;
    truncated?: boolean;
  };

  const prefix = ref.subpath ? ref.subpath.toLowerCase() + '/' : '';
  const glbNodes = (treeData.tree ?? []).filter(
    n => n.type === 'blob'
      && /\.glb$/i.test(n.path)
      && n.path.toLowerCase().startsWith(prefix),
  );
  if (glbNodes.length === 0) {
    throw new Error(treeData.truncated
      ? 'No .glb files found (repository tree was truncated — narrow the folder)'
      : 'No .glb files found in this repository / folder');
  }

  const entries: LibraryCatalogEntry[] = glbNodes.map((n) => {
    const rel = n.path.slice(prefix.length);
    const filename = n.path.split('/').pop() ?? n.path;
    const stem = filename.replace(/\.glb$/i, '');
    const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')).split('/').pop() ?? '' : '';
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/`
      + n.path.split('/').map(encodeURIComponent).join('/');
    return {
      id: `${repo}/${n.path}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      name: stem.replace(/[_-]+/g, ' ').trim(),
      category: 'custom' as LibraryCatalogEntry['category'],
      glbUrl: rawUrl,
      thumbnailUrl: '',
      collections: parent ? [parent] : undefined,
    };
  });

  return {
    version: '1.0',
    name: `${repo}${ref.subpath ? '/' + ref.subpath : ''}`,
    entries,
  };
}

// ─── Store ──────────────────────────────────────────────────────────────

/**
 * Catalog state for the whole application.
 *
 * Deliberately NOT a `useSyncExternalStore` consumer's only entry point: the
 * planner still reads its combined `LayoutSnapshot` through `LayoutStore`. This
 * store's own `subscribe`/`getSnapshot` pair exists for the Projects dashboard
 * and for the adapter bridge.
 */
export class LibraryStore {
  private _catalogs = new Map<string, LibraryCatalog>();
  private _catalogUrls: string[] = [];
  private _catalogErrors = new Map<string, string>();
  private _activeTabUrl: string | null = null;
  /** Map of URL -> pending Promise to serialize concurrent fetches. */
  private _pendingFetches = new Map<string, Promise<void>>();
  /** URLs added via addCatalogDirect (bundled) — excluded from localStorage. */
  private _bundledUrls = new Set<string>();
  /** Per-URL origin (§2.6.3). Persisted so promotion survives a restart. */
  private _origins = new Map<string, LibraryOrigin>();
  /** URLs contributed by the active `project.json.libraries[]`. */
  private _projectUrls: string[] = [];

  private _listeners = new Set<() => void>();
  private _snapshot: LibrarySnapshot;

  constructor() {
    try {
      const at = readLocalStorage(LS_KEY_ACTIVE_TAB);
      if (at) this._activeTabUrl = at;
      this._restoreOrigins();
    } catch { /* ignore */ }
    this._snapshot = this._createSnapshot();
    // Plan-921 added a prompt-free boot re-arm of the local working-folder
    // catalog here so reloaded scenes could resolve placements by assetId.
    // Plan-709 retired the local working folder entirely: placements resolve
    // through the open project (manifest documents[] / project catalog), and
    // legacy work-folder assets reach it via the one-time migration in
    // Settings — so there is no local catalog left to re-arm.
  }

  // ─── useSyncExternalStore API ─────────────────────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  };

  getSnapshot = (): LibrarySnapshot => this._snapshot;

  // ─── Getters (non-React) ──────────────────────────────────────────

  get catalogs(): Map<string, LibraryCatalog> { return this._catalogs; }
  get catalogUrls(): string[] { return this._catalogUrls; }
  get catalogErrors(): Map<string, string> { return this._catalogErrors; }
  get activeTabUrl(): string | null { return this._activeTabUrl; }

  /** Origin of a registered URL, or `null` when the URL is unknown. */
  getOrigin(url: string): LibraryOrigin | null { return this._origins.get(url) ?? null; }

  /** URLs currently contributed by the active project manifest. */
  getProjectLibraryUrls(): string[] { return [...this._projectUrls]; }

  // ─── Catalog management (multi-tab) ───────────────────────────────

  /**
   * Add (or re-declare) a library subscription.
   *
   * `origin` defaults to `'user'` because every UI call site is a human action;
   * boot-time and manifest-driven call sites pass their own origin explicitly.
   */
  async addCatalog(url: string, origin: LibraryOrigin = 'user', opts?: { background?: boolean }): Promise<void> {
    if (origin === 'user' && !opts?.background && needsTermsForAction() && !await requireTermsForAction('Add library')) throw new Error(TERMS_REFUSAL);
    // Promotion FIRST — before every early return below (§2.6.3). Skipping this
    // is what would drop an explicitly user-added library on the next restart.
    const promoted = this._noteOrigin(url, origin);

    // If already loading this URL, wait for the existing fetch
    const existing = this._pendingFetches.get(url);
    if (existing) {
      if (promoted) this._persistUrls();
      await existing;
      return;
    }

    // Avoid duplicate tabs
    if (this._catalogUrls.includes(url)) {
      if (promoted) this._persistUrls();
      this._activeTabUrl = url;
      this._notify();
      return;
    }

    // Add URL to tab list immediately (shows loading state)
    this._catalogUrls.push(url);
    if (!this._activeTabUrl) this._activeTabUrl = url;
    this._notify();

    await this._fetchCatalog(url);

    this._persistUrls();
  }

  /**
   * Re-fetch a subscribed catalog's manifest in place.
   *
   * `addCatalog` deliberately early-returns for a URL that is already in the
   * tab list, so before this method a remote catalog could only be refreshed
   * by removing and re-adding it. The stale entries stay visible while the
   * fetch runs — a refresh that blanks the grid reads as data loss.
   */
  async refreshCatalog(url: string): Promise<void> {
    if (needsTermsForAction() && !await requireTermsForAction('Refresh library')) throw new Error(TERMS_REFUSAL);
    if (!this._catalogUrls.includes(url)) return;
    const existing = this._pendingFetches.get(url);
    if (existing) { await existing; return; }
    await this._fetchCatalog(url);
  }

  /** The one fetch path for a catalog URL. Registers itself as pending. */
  private _fetchCatalog(url: string): Promise<void> {
    const fetchPromise = (async () => {
      try {
        // plan-2299: remote library discovery is not part of the scene download.
        if (typeof location !== 'undefined') {
          const target = new URL(url, location.href);
          if (target.origin !== location.origin) {
            if (target.protocol === 'https:' && (target.hostname === 'realvirtual.io' || target.hostname.endsWith('.realvirtual.io'))) await whenInteractionReleased();
            else await whenUsageGranted();
          }
        }
        // A GitHub repo / folder URL is scanned for .glb files (no catalog.json
        // needed); any other URL is fetched as a catalog.json manifest.
        if (isGitHubRepoScanUrl(url)) {
          const data = await buildCatalogFromGitHub(url);
          this._catalogs.set(url, data);
          this._catalogErrors.delete(url);
          this._notify();
          return;
        }

        // Auto-convert GitHub blob URLs to raw URLs
        // https://github.com/user/repo/blob/main/path → https://raw.githubusercontent.com/user/repo/main/path
        let fetchUrl = url;
        const ghMatch = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
        if (ghMatch) {
          fetchUrl = `https://raw.githubusercontent.com/${ghMatch[1]}/${ghMatch[2]}/${ghMatch[3]}`;
        }
        const resp = await fetch(fetchUrl);
        if (!resp.ok) {
          this._catalogErrors.set(url, resp.status === 404
            ? `Library not found: ${url} (HTTP 404)`
            : `HTTP ${resp.status}`);
          this._notify();
          return;
        }
        const parsed = parseCatalogResponse(await resp.text(), resp.headers?.get?.('content-type') ?? null, url);
        if (!parsed.ok) {
          this._catalogErrors.set(url, parsed.error);
          this._notify();
          return;
        }
        const data = parsed.data;
        // Derive baseUrl from catalog URL directory. A RELATIVE catalog URL (a
        // deployed manifest's `libraries[]` may say `catalogs/partner/catalog.json`) is
        // resolved against the page base first: a relative base would leak into
        // every entry's glbUrl, and `catalogEntryPath` only strips the
        // `…library/` prefix from absolute URLs — the dashboard tree then grew
        // a phantom `library/` folder level around every entry.
        const absUrl = /^[a-z][a-z0-9+.-]*:/i.test(fetchUrl) || typeof document === 'undefined'
          ? fetchUrl
          : new URL(fetchUrl, document.baseURI).href;
        const baseUrl = data.baseUrl ?? absUrl.substring(0, absUrl.lastIndexOf('/') + 1);
        // Normalize entries: auto-fill missing fields, resolve relative URLs
        data.entries = data.entries.map(e => normalizeCatalogEntry(e, baseUrl));
        this._catalogs.set(url, data);
        this._catalogErrors.delete(url);
        this._notify();
      } catch (e) {
        this._catalogErrors.set(url, e instanceof Error ? e.message : String(e));
        this._notify();
      } finally {
        this._pendingFetches.delete(url);
      }
    })();

    this._pendingFetches.set(url, fetchPromise);
    return fetchPromise;
  }

  /** Inject a pre-built catalog without fetching (e.g. bundled library). */
  addCatalogDirect(key: string, catalog: LibraryCatalog): void {
    this._bundledUrls.add(key);
    if (this._catalogUrls.includes(key)) {
      // Update existing
      this._catalogs.set(key, catalog);
      this._catalogErrors.delete(key);
      this._notify();
      return;
    }
    this._catalogUrls.push(key);
    this._catalogs.set(key, catalog);
    this._catalogErrors.delete(key);
    if (!this._activeTabUrl) this._activeTabUrl = key;
    this._notify();
  }

  removeCatalog(url: string): void {
    const idx = this._catalogUrls.indexOf(url);
    if (idx === -1) return;
    this._catalogUrls.splice(idx, 1);
    this._catalogs.delete(url);
    this._catalogErrors.delete(url);
    this._origins.delete(url);

    // Switch active tab
    if (this._activeTabUrl === url) {
      this._activeTabUrl = this._catalogUrls[0] ?? null;
    }
    this._persistUrls();
    this._notify();
  }

  setActiveTab(url: string): void {
    if (!this._catalogUrls.includes(url)) return;
    this._activeTabUrl = url;
    writeLocalStorage(LS_KEY_ACTIVE_TAB, url);
    this._notify();
  }

  // ─── Project libraries (§2.6.3, project level) ────────────────────

  /**
   * Apply the `project.json.libraries[]` of the newly active project.
   *
   * Project-level subscriptions are swapped wholesale on a project switch: URLs
   * of the previous project that no other origin claims are removed, the new
   * ones are added with origin `'projectManifest'`. A URL the user ALSO added
   * themselves keeps its promoted `'user'` origin and therefore survives the
   * swap — which is exactly the two-level SSOT §2.6.3 asks for.
   *
   * A GitHub library listed here IS loaded. It used to be skipped, on the
   * reasoning that GitHub must stay opt-in: but a manifest is not something
   * that happens TO a user, it is the project they deliberately opened, and a
   * library it names is part of that project. The reference travels with the
   * project (git / zip / deploy) and needing the network to resolve it is
   * expected, not a surprise. What the manifest still cannot do is leak into
   * the user's GLOBAL list: `_persistUrls` persists a GitHub URL only on an
   * explicit `user` origin, so opening a project never leaves its libraries
   * behind in the next one.
   */
  async applyProjectLibraries(urls: readonly string[]): Promise<void> {
    const next = [...new Set(urls.filter(u => typeof u === 'string' && u.trim() !== ''))];
    const previous = this._projectUrls;
    this._projectUrls = next;

    for (const url of previous) {
      if (next.includes(url)) continue;
      // Keep anything the user promoted — only drop pure manifest entries.
      if (this._origins.get(url) === 'projectManifest') this.removeCatalog(url);
    }
    // Started together rather than one after the other: a manifest listing
    // several catalogs would otherwise pay the sum of their fetches before the
    // last root appears, and none of them depends on another.
    await Promise.all(next.map(url => this.addCatalog(url, 'projectManifest')));
  }

  // ─── Persistence ──────────────────────────────────────────────────

  async restoreFromStorage(): Promise<void> {
    try {
      const urlsJson = readLocalStorage(LS_KEY_URLS);
      if (!urlsJson) return;
      const urls = (JSON.parse(urlsJson) as string[]).filter(u => u.trim() !== '');
      // Started TOGETHER, not one after the other. `addCatalog` registers its
      // URL in `_catalogUrls` synchronously and only then awaits the fetch, so
      // a sequential loop left every not-yet-reached URL absent from the list
      // for as long as the earlier fetches took — and `_persistUrls` rewrites
      // the stored list from exactly that live list. One `removeCatalog` (or
      // any other add) landing in that window therefore wiped every library
      // that had not been restored yet. Kicking them all off in one pass makes
      // the list whole before the first `await`, and restores in parallel.
      await Promise.all(urls.map(async (url) => {
        // A GitHub catalog is restored ONLY on an EXPLICITLY stored `user`
        // origin. The `?? 'user'` fallback below does not count: a former
        // build-default GitHub URL that leaked into a pre-plan-372 storage
        // list carries no origin at all, and restoring it would re-scan (and
        // 404 on) GitHub on every boot without the user ever asking — the
        // failure this rule was written for. A library the user typed into
        // the Add-Library dialog DOES carry that origin, and it used to be
        // dropped along with the leaked ones: added, visible, and then gone
        // on the next reload with nothing said.
        const storedOrigin = this._origins.get(url);
        if (isGitHubCatalogUrl(url) && storedOrigin !== 'user') return;
        // Anything that reached the persisted list was a user subscription;
        // a stored origin (written since plan-372) wins over that default.
        await this.addCatalog(url, storedOrigin ?? 'user', { background: true });
      }));
    } catch { /* ignore */ }
  }

  // ─── Internal ─────────────────────────────────────────────────────

  /** Record/promote the origin of a URL. Returns true when it changed. */
  private _noteOrigin(url: string, origin: LibraryOrigin): boolean {
    const current = this._origins.get(url);
    const next = current ? promoteOrigin(current, origin) : origin;
    if (current === next) return false;
    this._origins.set(url, next);
    return true;
  }

  private _restoreOrigins(): void {
    const raw = readLocalStorage(LS_KEY_ORIGINS);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, string> | null;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [url, origin] of Object.entries(parsed)) {
        if (origin === 'user' || origin === 'config'
          || origin === 'urlParam' || origin === 'projectManifest') {
          this._origins.set(url, origin);
        }
      }
    } catch { /* corrupt map — fall back to the 'user' default */ }
  }

  private _persistUrls(): void {
    try {
      // Only persist USER-origin URLs (§2.6.3). Bundled/local keys are
      // excluded outright.
      //
      // A GitHub catalog is persisted too — but only on an EXPLICIT `user`
      // origin, never on the `?? 'user'` fallback the other kinds lean on.
      // That preserves the self-heal this filter was written for: a
      // former-default GitHub URL that leaked into storage has no recorded
      // origin, so the next persist still rewrites the list without it. What
      // it no longer throws away is the case the rule never meant to catch —
      // a repo the user deliberately typed into the Add-Library dialog.
      const userUrls = this._catalogUrls.filter((u) => {
        if (u.trim() === '' || this._bundledUrls.has(u)) return false;
        const origin = this._origins.get(u);
        if (isGitHubCatalogUrl(u)) return origin === 'user';
        return isPersistedOrigin(origin ?? 'user');
      });
      writeLocalStorage(LS_KEY_URLS, JSON.stringify(userUrls));

      // The origin map is persisted for every non-bundled URL, not just the
      // persisted ones: that is what makes promotion monotone ACROSS restarts.
      const origins: Record<string, LibraryOrigin> = {};
      for (const [url, origin] of this._origins) {
        if (this._bundledUrls.has(url)) continue;
        origins[url] = origin;
      }
      writeLocalStorage(LS_KEY_ORIGINS, JSON.stringify(origins));
    } catch { /* ignore */ }
  }

  private _createSnapshot(): LibrarySnapshot {
    return {
      catalogs: new Map(this._catalogs),
      catalogUrls: [...this._catalogUrls],
      catalogErrors: new Map(this._catalogErrors),
      activeTabUrl: this._activeTabUrl,
    };
  }

  private _notify(): void {
    this._snapshot = this._createSnapshot();
    for (const l of this._listeners) l();
  }
}
