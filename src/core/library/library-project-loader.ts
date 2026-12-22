// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * library-project-loader — finds, opens (read-only) and lists the library
 * PROJECTS the open project names (plan-778 Phase 1, §2.1, F3/F6/F7/F8).
 *
 * A project A names a library project B by B's project id in
 * `project.json.libraries[]` (`{projectId, label?, hint?}`). This module turns
 * that list into one {@link LibraryProjectNode} per library — B, and
 * transitively whatever B names — each with a state the library-projects
 * provider maps 1:1 onto a `LibrarySource`.
 *
 * ## Never blocking (F7)
 *
 * {@link LibraryProjectLoader.setProject} creates every DIRECT node as
 * `pending` SYNCHRONOUSLY, before the first `await`, so a resolver that asks
 * the registry right after a project switch already sees the source and waits
 * for that one source only. Locked / unknown / error are published the moment
 * they are known; a hint fetch times out after 3 s. Nothing here ever prompts:
 * a folder handle without a read grant is `locked` (the Grant click is Phase 2).
 *
 * ## Where a library is looked for, in order
 *
 *  0. **built-in** — `prj_realvirtual_library` → app-level `/library/project.json`
 *     first (every build ships it; it is public and never trimmed). Until that
 *     file exists (plan-778 Phase 3) the built-in library is simply not ready and
 *     today's bundled catalog keeps serving legacy references through the global
 *     provider — nothing regresses.
 *  1. **linked folder** — the stored handle `projectfolder:<id>` with a READ
 *     grant → `FolderBackend(handle, {writable:false, id:'folder:<id>'})`;
 *     a handle without a grant → `locked` (final: the user's local copy is the
 *     intended location, Grant fixes it — a hosted copy might be another version).
 *  2. **browser project** — a stored browser project of that id.
 *  3. **hint URL** (3 s) — a hosted project; a GitHub URL without a
 *     `project.json` falls back to today's repo scan (F13), whose ids resolve
 *     through aliases. A RELATIVE hint (`libraries/<id>/project.json`, what a
 *     delivery or "Pack with libraries" writes, plan-778 Phase 4) is resolved
 *     against the OPEN project's own location — its folder, or its hosted base
 *     URL — through the injected {@link LibraryProjectLoaderDeps.openRelative}.
 *  else **unknown**.
 *
 * ## The app-wide online library (plan-2535)
 *
 * When {@link LibraryProjectLoaderDeps.appWideMode} is not `off` (release gate
 * `library.online-app-wide` + the user setting, `library-online-app-wide.ts`),
 * every project carries ONE more implicit node: the realvirtual Online Library
 * `prj_realvirtual_hosted_library` at its canonical hint, `appWide: true`,
 * `direct: false`, placeable only in mode `offered`. Unlike every other node it
 * is LAZY: it starts `idle` (neither pending nor failed) and is located only on
 * demand — {@link LibraryProjectLoader.ensureLocated} (a qualified reference,
 * the library panel, a listing) or a library that names it — and only after
 * the usage gate (`whenUsageGranted`). It is never located by `setProject`.
 * A project that lists the online library itself keeps today's direct node
 * (located at once), marked `appWide`; there is never a second node.
 *
 * Its ready state survives a project switch (F10) when it was found at the
 * canonical location; a demand or fetch in flight belongs to the project (and
 * mode) it was made in and is dropped on a switch (run counter, never a stale
 * publish). Mode `off` = no implicit node and exactly the pre-2535 behaviour.
 *
 * Every manifest read goes through the backend's own `readManifest()` — the
 * migration ladder the store itself uses (spike result, plan §Spike-Ergebnis).
 * The manifest's id must equal the requested id, else `error` naming both.
 *
 * ## Coupling
 *
 * The backends come from an INJECTED {@link LibraryBackendFactory}: this module
 * imports no project store (the store imports the library layer, and a cycle
 * there is the §5.4 risk). `main.ts` wires the real factory.
 */

import { MAX_REFERENCE_DEPTH } from '../engine/rv-asset-reference';
import type { ProjectBackend } from '../project/backends/project-backend';
import type { RvDocumentEntry, RvProject } from '../project/rv-project-types';
import type { LibraryCatalog } from './library-types';
import {
  REALVIRTUAL_HOSTED_LIBRARY_HINT,
  REALVIRTUAL_HOSTED_LIBRARY_LABEL,
  REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF,
} from '../project/rv-project-types';
import { REALVIRTUAL_LIBRARY_PROJECT_ID } from './library-origin';
import type { OnlineLibraryAppWideMode } from './library-online-app-wide';
import { readLibraryProjectRefs } from './project-libraries';

// ─── Types ──────────────────────────────────────────────────────────────

/** How a ready library was reached. */
export type LibraryProjectVia = 'folder' | 'browser' | 'hosted' | 'builtin' | 'scan';

export type LibraryProjectState =
  /** Not requested yet — only the implicit app-wide node (plan-2535 F2). Neither pending nor failed. */
  | { kind: 'idle' }
  | { kind: 'pending' }
  | {
      kind: 'ready';
      via: LibraryProjectVia;
      /** The read-only backend — null only for a repo scan (`via: 'scan'`). */
      backend: ProjectBackend | null;
      /** The library's manifest — null only for a repo scan. */
      project: RvProject | null;
      /** Every document of the library (empty for a scan). */
      documents: RvDocumentEntry[];
      /** Found through a relative hint: a delivered/packed copy, never edited in place. */
      delivered?: true;
      /** The scanned catalog of a GitHub repo without `project.json` (F13). */
      scan?: LibraryCatalog;
    }
  | { kind: 'locked'; handle: FileSystemDirectoryHandle }
  | { kind: 'unknown' }
  | { kind: 'error'; reason: string };

export interface LibraryProjectNode {
  projectId: string;
  /** The library's name once known, else the ref's label, else the id. */
  label: string;
  /** The location hint the naming ref carried (a URL, a folder name, …). */
  hint?: string;
  /** Listed in the OPEN project's `libraries[]`. */
  direct: boolean;
  /** Direct AND listed — the built-in realvirtual library is resolvable but placeable only when listed (Decision C). */
  placeable: boolean;
  /** Project ids of the libraries that need this one (transitive only; empty for a direct node). */
  neededBy: string[];
  /** 1 for a direct library, +1 per level. */
  depth: number;
  state: LibraryProjectState;
  /**
   * Offered app-wide (plan-2535): the implicit online library node, or the
   * direct node of a project that lists it while the app-wide offer is on.
   */
  appWide?: true;
  /**
   * A stored reference of the open model needs this implicit app-wide node
   * (plan-2535 F4) — set by a qualified lookup, cleared on a model or project
   * change. Separate from `neededBy` (manifest dependencies).
   */
  modelDemand?: true;
}

/** The implicit app-wide node: offered everywhere, NOT listed by the open project. */
export function isImplicitAppWideNode(node: Pick<LibraryProjectNode, 'appWide' | 'direct'>): boolean {
  return node.appWide === true && !node.direct;
}

/** Injected: how a library project's read-only backend is built (keeps this module free of project-store). */
export interface LibraryBackendFactory {
  folder(handle: FileSystemDirectoryHandle, projectId: string): ProjectBackend;
  /** The browser project of that id, or null when this browser stores none. */
  browser(projectId: string): ProjectBackend | null;
  /** A hosted project at `baseUrl` (a folder URL ending in `/`). */
  remote(baseUrl: string): ProjectBackend;
}

export interface LibraryProjectLoaderDeps {
  factory: LibraryBackendFactory;
  /** The stored folder handle of a linked project (`projectfolder:<id>`), or null. */
  getLinkedHandle?(projectId: string): Promise<FileSystemDirectoryHandle | null>;
  /** True when `handle` already has a READ grant — never prompts. */
  hasReadPermission?(handle: FileSystemDirectoryHandle): Promise<boolean>;
  /** Base URL of the app-level realvirtual library (`<BASE_URL>library/`); null = no built-in location. */
  builtinBaseUrl?(): string | null;
  /** Today's GitHub repo scan (F13 fallback). */
  scanGitHub?(url: string): Promise<LibraryCatalog>;
  /**
   * A read-only backend for the folder `relDir` INSIDE the open project (a
   * delivered project carries its libraries under `libraries/<id>/`), or null
   * when the open project has no such folder / no location to resolve against.
   */
  openRelative?(relDir: string, projectId: string): Promise<{ backend: ProjectBackend; via: 'folder' | 'hosted' } | null>;
  /**
   * The app-wide online library mode (plan-2535, `library-online-app-wide.ts`);
   * absent = `off` (no implicit node). Read on every rebuild; call
   * {@link LibraryProjectLoader.refreshAppWide} when it changes.
   */
  appWideMode?(): OnlineLibraryAppWideMode;
  /** Resolves once usage is granted (plan-2299) — the implicit online fetch waits for it. */
  whenUsageGranted?(): Promise<void>;
  /** Hint fetch timeout, ms (default 3000). */
  hintTimeoutMs?: number;
  /** Nesting limit (default `MAX_REFERENCE_DEPTH` = 16). */
  maxDepth?: number;
}

/** The state of the open project the loader follows. */
interface ActiveProject {
  id: string | null;
  refs: Array<{ projectId: string; label?: string; hint?: string }>;
}

export const LIBRARY_HINT_TIMEOUT_MS = 3000;

/** Built-in label until the manifest says otherwise. */
const BUILTIN_LABEL = 'realvirtual Library';

// ─── Loader ─────────────────────────────────────────────────────────────

export class LibraryProjectLoader {
  private readonly _deps: LibraryProjectLoaderDeps;
  private readonly _listeners = new Set<() => void>();
  /** Insertion order = registry order: direct in `libraries[]` order, transitive, built-in last. */
  private _nodes = new Map<string, LibraryProjectNode>();
  /** Stable snapshot of `_nodes` — rebuilt on change only. */
  private _list: LibraryProjectNode[] = [];
  private _generation = 0;
  private _active: ActiveProject = { id: null, refs: [] };
  /**
   * Last READY state per library id, kept across rebuilds (a project switch
   * that keeps a library must not flicker it back to pending). Dropped by
   * {@link invalidate} and {@link markError}.
   */
  private readonly _readyCache = new Map<string, Extract<LibraryProjectState, { kind: 'ready' }>>();
  /** The hint a cached ready state was located with (plan-2535 F10 — a location change invalidates). */
  private readonly _readyLocation = new Map<string, string>();
  /** The app-wide mode the current node set was built with. */
  private _appWideMode: OnlineLibraryAppWideMode = 'off';
  /** Project id + mode the implicit node's demand belongs to; a change drops demand and fetch. */
  private _appWideKey: string | null = null;
  /** Run counter of the implicit online fetch — a bump makes the running one stale. */
  private _appWideRun = 0;
  private _appWideInFlight = false;
  /** Last failed outcome of the implicit fetch (unknown / error), kept across same-key rebuilds. */
  private _appWideSettled: LibraryProjectState | null = null;
  /**
   * Demand epoch of the implicit node (post-impl review #1): bumped on every
   * project / mode switch, retry and new model. A wait for the implicit source
   * that started in an older epoch is superseded and never asks again.
   */
  private _appWideEpoch = 0;

  constructor(deps: LibraryProjectLoaderDeps) {
    this._deps = deps;
  }

  // ── Read side ───────────────────────────────────────────────────────

  /** Every node, in registry order. Stable array between changes. */
  getNodes(): readonly LibraryProjectNode[] { return this._list; }

  /** The project the loader follows. */
  get activeProjectId(): string | null { return this._active.id; }

  getNode(projectId: string): LibraryProjectNode | null { return this._nodes.get(projectId) ?? null; }

  subscribe(listener: () => void): () => void {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }

  /** Resolves when no node is pending (or immediately). Test / tool seam; never rejects. */
  whenSettled(): Promise<void> {
    if (!this._list.some((n) => n.state.kind === 'pending')) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const off = this.subscribe(() => {
        if (!this._list.some((n) => n.state.kind === 'pending')) { off(); resolve(); }
      });
    });
  }

  // ── Write side ──────────────────────────────────────────────────────

  /**
   * Follow the OPEN project (or none). Synchronous up to the pending nodes
   * (F7): every direct library and the built-in realvirtual library exist as
   * `pending` (or keep a still-valid ready state) before this returns.
   */
  setProject(project: RvProject | null | undefined): void {
    const id = project && typeof project.id === 'string' ? project.id : null;
    const refs: ActiveProject['refs'] = [];
    for (const ref of readLibraryProjectRefs(project)) {
      const projectId = ref.projectId as string;
      if (projectId === id) continue;   // self-reference: harmless, ignored
      if (refs.some((r) => r.projectId === projectId)) continue;
      refs.push({
        projectId,
        ...(typeof ref.label === 'string' && ref.label ? { label: ref.label } : {}),
        ...(typeof ref.hint === 'string' && ref.hint ? { hint: ref.hint } : {}),
      });
    }
    // Hint-found states belong to the old project (review C3) — except the
    // online library found at its canonical location while it is offered
    // app-wide: that state is project-independent (plan-2535 F10).
    if (id !== this._active.id) {
      for (const [k, s] of [...this._readyCache]) {
        if (!(s.delivered || s.via === 'hosted' || s.via === 'scan')) continue;
        if (this._keepsAcrossProjects(k, s)) continue;
        this._readyCache.delete(k);
        this._readyLocation.delete(k);
      }
    }
    this._active = { id, refs };
    this._rebuild();
  }

  /**
   * Forget what is known about `projectId` and locate it again — after Locate
   * replaced its folder handle, after a Grant, or to retry an error. Nodes that
   * need it are re-expanded when it settles.
   */
  invalidate(projectId: string): void {
    this._readyCache.delete(projectId);
    this._readyLocation.delete(projectId);
    const node = this._nodes.get(projectId);
    if (!node) return;
    if (isImplicitAppWideNode(node)) {
      // A retry of the implicit online library: forget its outcome and fetch
      // again — it was asked for, so it is located again like any other node.
      this._cancelAppWide();
      this._rebuild();
      this.ensureLocated(projectId);
      return;
    }
    this._rebuild();
  }

  /**
   * Ask for the implicit app-wide node `projectId` (plan-2535 F2/F3): an `idle`
   * node turns `pending` SYNCHRONOUSLY (published before this returns) and is
   * located after the usage gate. `modelDemand` marks that a stored reference
   * of the open model needs it (F4). A no-op for every other node and state.
   */
  ensureLocated(projectId: string, opts: { modelDemand?: boolean } = {}): void {
    const node = this._nodes.get(projectId);
    if (!node || !isImplicitAppWideNode(node)) return;
    const demand = opts.modelDemand === true && node.modelDemand !== true;
    const start = node.state.kind === 'idle';
    if (!demand && !start) return;
    this._nodes.set(projectId, {
      ...node,
      ...(demand ? { modelDemand: true as const } : {}),
      ...(start ? { state: { kind: 'pending' as const } } : {}),
    });
    // The run flag first: a listener that rebuilds synchronously keeps it pending.
    if (start) this._startAppWide();
    this._emit();
  }

  /**
   * A new model is loading (plan-2535 F4): the implicit node's model demand
   * starts over, and every wait made for the old model is superseded (the
   * epoch bump; a pending node emits so such a wait ends now, not at its timeout).
   */
  resetModelDemand(): void {
    this._appWideEpoch++;
    const node = this._nodes.get(REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF);
    if (!node || !isImplicitAppWideNode(node)) return;
    if (node.modelDemand === true) {
      const rest: LibraryProjectNode = { ...node };
      delete rest.modelDemand;
      this._nodes.set(node.projectId, rest);
    } else if (node.state.kind !== 'pending') return;
    this._emit();
  }

  /** The implicit node's demand epoch (see `_appWideEpoch`) — exposed on its source as `demandEpoch()`. */
  get appWideEpoch(): number {
    return this._appWideEpoch;
  }

  /** The app-wide mode may have changed (setting toggled, F7): rebuild live when it did. */
  refreshAppWide(): void {
    if (this._mode() === this._appWideMode) return;
    this._rebuild();
  }

  /**
   * A READY library whose reads started failing at runtime (folder moved or
   * deleted, F8): `ready → error`. The source stops answering; placeholders
   * stay placeholders; an {@link invalidate} retries.
   */
  markError(projectId: string, reason: string): void {
    const node = this._nodes.get(projectId);
    if (!node || node.state.kind !== 'ready') return;
    this._readyCache.delete(projectId);
    this._readyLocation.delete(projectId);
    if (isImplicitAppWideNode(node)) this._appWideSettled = { kind: 'error', reason };
    this._setState(projectId, { kind: 'error', reason });
  }

  /** Drop every node and listener (teardown, tests). */
  dispose(): void {
    this._generation++;
    this._cancelAppWide();
    this._nodes.clear();
    this._readyCache.clear();
    this._readyLocation.clear();
    this._list = [];
    this._listeners.clear();
  }

  // ── Internals ───────────────────────────────────────────────────────

  private _emit(): void {
    this._list = [...this._nodes.values()];
    for (const l of this._listeners) {
      try { l(); } catch (e) { console.warn('[library-projects] listener failed:', e); }
    }
  }

  /**
   * Rebuild the node set for the active project — synchronously — and start
   * locating every node that is not carried over ready.
   */
  private _rebuild(): void {
    const generation = ++this._generation;
    const next = new Map<string, LibraryProjectNode>();
    const mode = this._mode();
    // Demand and fetch of the implicit node belong to one project + mode (F10, F7).
    const appWideKey = `${this._active.id ?? ''}|${mode}`;
    const sameAppWideKey = appWideKey === this._appWideKey;
    if (!sameAppWideKey) {
      this._cancelAppWide();
      this._appWideKey = appWideKey;
    }
    this._appWideMode = mode;
    const previousOnline = this._nodes.get(REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF);

    for (const ref of this._active.refs) {
      next.set(ref.projectId, {
        projectId: ref.projectId,
        label: ref.label ?? ref.projectId,
        ...(ref.hint ? { hint: ref.hint } : {}),
        direct: true,
        placeable: true,
        neededBy: [],
        depth: 1,
        state: this._carried(ref.projectId, ref.hint),
        ...(mode !== 'off' && ref.projectId === REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF ? { appWide: true as const } : {}),
      });
    }
    if (!next.has(REALVIRTUAL_LIBRARY_PROJECT_ID) && this._active.id !== REALVIRTUAL_LIBRARY_PROJECT_ID) {
      next.set(REALVIRTUAL_LIBRARY_PROJECT_ID, {
        projectId: REALVIRTUAL_LIBRARY_PROJECT_ID,
        label: BUILTIN_LABEL,
        direct: false,
        placeable: false,
        neededBy: [],
        depth: 1,
        state: this._carried(REALVIRTUAL_LIBRARY_PROJECT_ID),
      });
    }
    // plan-2535: the online library, offered app-wide — lazy (`idle`), one node per id.
    const online = REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF;
    if (mode !== 'off' && !next.has(online) && this._active.id !== online) {
      const keepDemand = sameAppWideKey && !!previousOnline && isImplicitAppWideNode(previousOnline) && previousOnline.modelDemand === true;
      next.set(online, {
        projectId: online,
        label: REALVIRTUAL_HOSTED_LIBRARY_LABEL,
        hint: REALVIRTUAL_HOSTED_LIBRARY_HINT,
        direct: false,
        placeable: mode === 'offered',
        neededBy: [],
        depth: 1,
        state: this._carriedAppWide(),
        appWide: true,
        ...(keepDemand ? { modelDemand: true as const } : {}),
      });
    } else if (this._appWideInFlight) {
      // Listed directly now (or gone): the direct node is located the usual way.
      this._cancelAppWide();
    }
    for (const node of next.values()) {
      if (node.state.kind === 'ready') node.label = labelOfReady(node.state, node.label);
    }
    this._nodes = next;

    // Full graph before the publish (review C2).
    const toLocate: LibraryProjectNode[] = [];
    for (const node of [...next.values()]) {
      if (node.state.kind === 'ready') this._expand(node, generation, false, toLocate);
      // The implicit node's fetch is its own run (`_startAppWide`), never a rebuild's.
      else if (node.state.kind === 'pending' && !isImplicitAppWideNode(node)) toLocate.push(node);
    }
    this._emit();

    for (const node of toLocate) void this._locateAndPublish(node.projectId, node.hint, generation);
  }

  /**
   * The cached ready state of a library, if any — else `pending`. While the
   * app-wide offer is on, a hint-found state answers only for the SAME hint
   * (plan-2535 F10: a location change invalidates).
   */
  private _carried(projectId: string, hint?: string): LibraryProjectState {
    const cached = this._readyCache.get(projectId);
    if (!cached) return { kind: 'pending' };
    if (this._appWideMode !== 'off' && (cached.delivered || cached.via === 'hosted' || cached.via === 'scan')
      && (this._readyLocation.get(projectId) ?? '') !== (hint ?? '')) {
      this._readyCache.delete(projectId);
      this._readyLocation.delete(projectId);
      return { kind: 'pending' };
    }
    return cached;
  }

  /** The implicit online node's state: ready (canonical location) → fetch in flight → last failure → idle. */
  private _carriedAppWide(): LibraryProjectState {
    const carried = this._carried(REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF, REALVIRTUAL_HOSTED_LIBRARY_HINT);
    if (carried.kind === 'ready') return carried;
    if (this._appWideInFlight) return { kind: 'pending' };
    return this._appWideSettled ?? { kind: 'idle' };
  }

  /** Does the cached hint-found state of `projectId` survive a project switch (plan-2535 F10)? */
  private _keepsAcrossProjects(projectId: string, state: Extract<LibraryProjectState, { kind: 'ready' }>): boolean {
    return this._mode() !== 'off'
      && projectId === REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF
      && !state.delivered
      && state.via === 'hosted'
      && this._readyLocation.get(projectId) === REALVIRTUAL_HOSTED_LIBRARY_HINT;
  }

  private _mode(): OnlineLibraryAppWideMode {
    try { return this._deps.appWideMode?.() ?? 'off'; } catch { return 'off'; }
  }

  /** Drop the implicit node's running fetch and its last outcome (project / mode switch, retry). */
  private _cancelAppWide(): void {
    this._appWideEpoch++;
    this._appWideRun++;
    this._appWideInFlight = false;
    this._appWideSettled = null;
  }

  /**
   * Locate the implicit online library: after the usage gate, at its canonical
   * hint. A run made stale by a project / mode switch never publishes.
   */
  private _startAppWide(): void {
    const run = ++this._appWideRun;
    this._appWideInFlight = true;
    this._appWideSettled = null;
    const online = REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF;
    const stale = (): boolean => run !== this._appWideRun;
    void (async () => {
      let state: LibraryProjectState;
      try {
        if (this._deps.whenUsageGranted) await this._deps.whenUsageGranted();
        if (stale()) return;
        state = await this._locate(online, REALVIRTUAL_HOSTED_LIBRARY_HINT, stale);
      } catch (e) {
        state = { kind: 'error', reason: e instanceof Error ? e.message : String(e) };
      }
      if (stale()) return;
      this._appWideInFlight = false;
      const node = this._nodes.get(online);
      if (!node || !isImplicitAppWideNode(node)) return;
      if (state.kind !== 'ready') this._appWideSettled = state;
      this._setState(online, state, false);
      const now = this._nodes.get(online);
      if (now && now.state.kind === 'ready') this._expand(now, this._generation, false);
      this._emit();
    })();
  }

  private _setState(projectId: string, state: LibraryProjectState, emit = true): void {
    const node = this._nodes.get(projectId);
    if (!node) return;
    const label = state.kind === 'ready' ? labelOfReady(state, node.label) : node.label;
    if (state.kind === 'ready') {
      this._readyCache.set(projectId, state);
      this._readyLocation.set(projectId, node.hint ?? '');
    }
    this._nodes.set(projectId, { ...node, label, state });
    if (emit) this._emit();
  }

  private async _locateAndPublish(projectId: string, hint: string | undefined, generation: number): Promise<void> {
    let state: LibraryProjectState;
    try {
      state = await this._locate(projectId, hint, () => generation !== this._generation);
    } catch (e) {
      state = { kind: 'error', reason: e instanceof Error ? e.message : String(e) };
    }
    if (generation !== this._generation) return;   // a newer project / invalidate won
    // ONE publish for the node AND the libraries it names: emitting the ready
    // node first would show a moment with nothing pending — exactly the window
    // in which a waiting resolver gives up on a transitive library.
    this._setState(projectId, state, false);
    const node = this._nodes.get(projectId);
    if (node && node.state.kind === 'ready') this._expand(node, generation, false);
    this._emit();
  }

  /** Add the libraries a ready node names (transitive, dedupe, depth limit, self-ref ignored). */
  private _expand(node: LibraryProjectNode, generation: number, emit = true, deferred?: LibraryProjectNode[]): void {
    if (node.state.kind !== 'ready' || !node.state.project) return;
    const maxDepth = this._deps.maxDepth ?? MAX_REFERENCE_DEPTH;
    let changed = false;
    let startAppWide = false;
    const toLocate: LibraryProjectNode[] = [];
    for (const ref of readLibraryProjectRefs(node.state.project)) {
      const childId = ref.projectId as string;
      if (childId === node.projectId || childId === this._active.id) continue;   // self / cycle back to A
      const existing = this._nodes.get(childId);
      const hint = typeof ref.hint === 'string' && ref.hint ? ref.hint : undefined;
      if (existing && isImplicitAppWideNode(existing)) {
        if (hint && hint !== REALVIRTUAL_HOSTED_LIBRARY_HINT) {
          // A library names the online library at ANOTHER location (a delivered
          // copy): that location is the one it means — today's transitive node
          // takes over (F10: no state shared across locations).
          this._cancelAppWide();
          const child: LibraryProjectNode = {
            projectId: childId,
            label: typeof ref.label === 'string' && ref.label ? ref.label : existing.label,
            hint,
            direct: false,
            placeable: false,
            neededBy: [node.projectId],
            depth: node.depth + 1,
            state: this._carried(childId, hint),
          };
          if (child.state.kind === 'ready') child.label = labelOfReady(child.state, child.label);
          this._nodes.set(childId, child);
          changed = true;
          toLocate.push(child);
        } else if (!existing.neededBy.includes(node.projectId)) {
          // A manifest dependency is a demand (F2): the idle node starts now.
          const start = existing.state.kind === 'idle';
          this._nodes.set(childId, {
            ...existing,
            neededBy: [...existing.neededBy, node.projectId],
            ...(start ? { state: { kind: 'pending' as const } } : {}),
          });
          if (start) startAppWide = true;
          changed = true;
        }
        continue;
      }
      if (existing) {
        if (!existing.direct && !existing.neededBy.includes(node.projectId)) {
          this._nodes.set(childId, { ...existing, neededBy: [...existing.neededBy, node.projectId] });
          changed = true;
        }
        continue;
      }
      const depth = node.depth + 1;
      const child: LibraryProjectNode = {
        projectId: childId,
        label: typeof ref.label === 'string' && ref.label ? ref.label : childId,
        ...(hint ? { hint } : {}),
        direct: false,
        placeable: false,
        neededBy: [node.projectId],
        depth,
        state: depth > maxDepth
          ? { kind: 'error', reason: `Library nesting deeper than ${maxDepth} levels — "${childId}" is not loaded.` }
          : this._carried(childId, hint),
      };
      if (child.state.kind === 'ready') child.label = labelOfReady(child.state, child.label);
      this._nodes.set(childId, child);
      changed = true;
      toLocate.push(child);
    }
    if (startAppWide) this._startAppWide();
    if (changed && emit) this._emit();
    for (const child of toLocate) {
      if (child.state.kind === 'ready') this._expand(child, generation, emit, deferred);
      else if (child.state.kind !== 'pending') continue;
      else if (deferred) deferred.push(child);
      else void this._locateAndPublish(child.projectId, child.hint, generation);
    }
  }

  /** Find + open one library project. Never prompts; throws only on a programming error. */
  private async _locate(projectId: string, hint: string | undefined, stale: () => boolean): Promise<LibraryProjectState> {
    const deps = this._deps;

    // 0. built-in
    if (projectId === REALVIRTUAL_LIBRARY_PROJECT_ID) {
      const base = deps.builtinBaseUrl?.() ?? null;
      if (base) {
        const ready = await this._openRemote(projectId, base, 'builtin');
        if (stale()) return { kind: 'pending' };
        if (ready && ready.kind === 'ready') return ready;
        if (ready && ready.kind === 'error') return ready;
      }
    }

    // 1. linked folder
    let handle: FileSystemDirectoryHandle | null = null;
    try { handle = (await deps.getLinkedHandle?.(projectId)) ?? null; } catch { handle = null; }
    if (stale()) return { kind: 'pending' };
    if (handle) {
      let granted = false;
      try { granted = (await deps.hasReadPermission?.(handle)) ?? false; } catch { granted = false; }
      if (stale()) return { kind: 'pending' };
      if (!granted) return { kind: 'locked', handle };
      return this._openBackend(projectId, deps.factory.folder(handle, projectId), 'folder', null);
    }

    // 2. browser project
    let browser: ProjectBackend | null = null;
    try { browser = deps.factory.browser(projectId); } catch { browser = null; }
    if (browser) return this._openBackend(projectId, browser, 'browser', null);

    // 3. hint URL
    if (hint && /^https?:\/\//i.test(hint)) {
      const github = githubRawBase(hint);
      const base = github?.rawBase ?? hostedBaseOf(hint);
      const hosted = await this._openRemote(projectId, base, 'hosted');
      if (stale()) return { kind: 'pending' };
      if (hosted) return hosted;
      if (github && deps.scanGitHub) {
        const scan = await withTimeout(deps.scanGitHub(hint), this._hintTimeout()).catch(() => null);
        if (stale()) return { kind: 'pending' };
        if (scan) return { kind: 'ready', via: 'scan', backend: null, project: null, documents: [], scan };
      }
    }
    // 3b. relative hint — the copy a delivery / pack ships beside the open project.
    const relDir = hint ? relativeHintDir(hint) : null;
    if (relDir && deps.openRelative) {
      const located = await withTimeout(deps.openRelative(relDir, projectId), this._hintTimeout()).catch(() => null);
      if (stale()) return { kind: 'pending' };
      if (located) {
        const opened = await this._openBackend(projectId, located.backend, located.via, null);
        if (stale()) return { kind: 'pending' };
        // A missing manifest at a relative hint is "not here", not a broken library.
        if (opened.kind === 'ready') return { ...opened, delivered: true };
        if (opened.kind === 'error' && !/no project\.json/.test(opened.reason)) return opened;
      }
    }
    return { kind: 'unknown' };
  }

  /** A hosted / built-in project at `base`; null when nothing is published there (or it timed out). */
  private async _openRemote(projectId: string, base: string, via: 'hosted' | 'builtin'): Promise<LibraryProjectState | null> {
    let backend: ProjectBackend;
    try { backend = this._deps.factory.remote(base); } catch { return null; }
    let manifest: RvProject | null;
    try {
      manifest = await withTimeout(backend.readManifest(), this._hintTimeout());
    } catch {
      return null;
    }
    if (!manifest) return null;
    return this._openBackend(projectId, backend, via, manifest);
  }

  private async _openBackend(
    projectId: string,
    backend: ProjectBackend,
    via: LibraryProjectVia,
    manifest: RvProject | null,
  ): Promise<LibraryProjectState> {
    let project = manifest;
    if (!project) {
      try { project = await backend.readManifest(); } catch (e) {
        return { kind: 'error', reason: `Library "${projectId}": project.json could not be read (${e instanceof Error ? e.message : String(e)}).` };
      }
    }
    if (!project) return { kind: 'error', reason: `Library "${projectId}": no project.json at its location.` };
    if (project.id !== projectId) {
      return {
        kind: 'error',
        reason: `This location holds project '${project.name}' (${project.id}), not '${projectId}'.`,
      };
    }
    let documents: RvDocumentEntry[];
    try {
      documents = typeof backend.listDocuments === 'function' ? await backend.listDocuments() : [];
    } catch (e) {
      return { kind: 'error', reason: `Library "${project.name}": documents could not be listed (${e instanceof Error ? e.message : String(e)}).` };
    }
    return { kind: 'ready', via, backend, project, documents };
  }

  private _hintTimeout(): number {
    return this._deps.hintTimeoutMs ?? LIBRARY_HINT_TIMEOUT_MS;
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────

function labelOfReady(state: Extract<LibraryProjectState, { kind: 'ready' }>, fallback: string): string {
  const name = state.project?.name ?? state.scan?.name;
  return typeof name === 'string' && name.trim() !== '' ? name : fallback;
}

/**
 * The project-relative FOLDER a relative hint names (`libraries/B/project.json`
 * → `libraries/B`), or null for a URL, an absolute path, an escape (`..`) or a
 * bare word (a folder name kept as a message, Decision 1).
 */
export function relativeHintDir(hint: string): string | null {
  const raw = hint.trim().replace(/\\/g, '/');
  if (raw === '' || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('/')) return null;
  const parts = raw.replace(/^(\.\/)+/, '').split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  if (/^project\.json$/i.test(parts[parts.length - 1])) parts.pop();
  // A single segment is a folder NAME (the Locate hint), not a location.
  return parts.length >= 2 ? parts.join('/') : null;
}

/** The folder URL of a hosted project hint (`…/project.json` → `…/`). */
export function hostedBaseOf(hint: string): string {
  const bare = hint.trim().split(/[?#]/)[0];
  const folder = /\/project\.json$/i.test(bare) ? bare.replace(/project\.json$/i, '') : bare;
  return folder.endsWith('/') ? folder : `${folder}/`;
}

/**
 * The raw-content base of a GitHub repository hint, or null for any other URL.
 * `HEAD` stands in for the default branch, so no API call is needed to read
 * `project.json`.
 */
export function githubRawBase(hint: string): { rawBase: string } | null {
  const m = hint.trim().match(
    /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?(?:\/tree\/([^/?#]+)(?:\/([^?#]*))?)?\/?(?:[?#].*)?$/i,
  );
  if (!m) return null;
  const sub = (m[4] ?? '').replace(/^\/+|\/+$/g, '');
  return { rawBase: `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3] ?? 'HEAD'}/${sub ? `${sub}/` : ''}` };
}

/** `promise`, or a rejection after `ms` (fake-timer friendly: plain `setTimeout`). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

// ─── Singleton ──────────────────────────────────────────────────────────

let current: LibraryProjectLoader | null = null;

/** The loader `main.ts` installed, or null (embed / tests without one). */
export function getLibraryProjectLoader(): LibraryProjectLoader | null { return current; }

/** Install the app's loader (replaces a previous one). */
export function setLibraryProjectLoader(loader: LibraryProjectLoader | null): void {
  if (current && current !== loader) current.dispose();
  current = loader;
}
