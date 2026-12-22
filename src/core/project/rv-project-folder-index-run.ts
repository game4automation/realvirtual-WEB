// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Folder-only index orchestration, loaded after synchronous run registration. */
import { defaultAdoptLog, type AdoptRunSummary, type AdoptStoreOptions, type ProjectStore } from './project-store';
import { readSidecarForIngestion, removeIngestedSidecar } from './rv-project-adopt-run';
import { subscribeProjectIndexSplash } from './rv-project-index-splash';
import { readSceneExtras } from './rv-project-scene-extras-scan';
import type { FolderBackend } from './backends/folder-backend';
import type { ProjectBackend, ProjectReadProvider } from './backends/project-backend';
import type { RvDocumentEntry, RvProject } from './rv-project-types';
import { documentOfEntry, readDocuments, type DocumentStat, type SceneExtrasOfFile } from './rv-project-documents';
import {
  adoptDiscoveredDocuments as adoptScan, applyAdoptDelta, isAdoptablePath, isStagingPath,
  type AdoptLogEntry,
} from './rv-asset-identity';
import {
  hashMatchesStat, openFolderIndex, pathsToHashAfterAdopt, pathsToHashBeforeAdopt,
  type FolderIndexSession,
} from './rv-project-folder-index';
import { projectIndexStatus, resetProjectIndexStatus, updateProjectIndexStatus } from './rv-project-index-status';
import { hashMemoSource, memoizedHash, rememberDocumentObservation } from './rv-project-hash-memo';

export interface FolderIndexRun {
  backend: FolderBackend;
  projectId: string;
  project: RvProject;
  adopted: boolean;
  abort: AbortController;
  session: FolderIndexSession | null;
  isOwner?: () => boolean;
}

export interface SceneExtrasScanSource {
  stats: DocumentStat[];
  readExtras(path: string): Promise<SceneExtrasOfFile | null>;
}

export type FolderIndexTask = <T>(
  backend: FolderBackend,
  project: RvProject | null,
  work: (context: FolderIndexOpen) => Promise<T>,
  isOwner?: () => boolean,
) => Promise<T | false>;

export type ProjectOpenStep = <T>(work: Promise<T>) => Promise<T>;
export interface FolderIndexOpen {
  adopt?: () => Promise<AdoptRunSummary>;
  source?: SceneExtrasScanSource;
  step: ProjectOpenStep;
  adopted(): void;
  documents?(): Promise<RvDocumentEntry[]>;
}

type StorePort = Pick<ProjectStore, 'getBackend' | 'getProject' | 'applyManifestDelta'>;
type ReadState = () => readonly [ProjectReadProvider | null, AdoptStoreOptions, string[]];

export class FolderIndexRunner {
  /** plan-786: folder index runs in flight (open or rescan); stopped on close. */
  private run: FolderIndexRun | null = null;
  private readonly host;

  constructor(
    private readonly store: StorePort,
    private readonly read: ReadState,
  ) {
    this.host = {
      getBackend: () => store.getBackend(),
      getProject: () => store.getProject(),
      getAdoptOptions: () => read()[1],
      applyManifestDelta: (apply: (current: RvProject) => RvProject, opts: { publish?: boolean } = {}) => {
        const run = this.run;
        return store.applyManifestDelta(apply, { ...opts, isOwner: () => !!run && this.isCurrent(run) });
      },
      isCurrentIndex: (index: FolderIndexSession) => {
        const run = this.run;
        return !!run && this.isCurrent(run) && run.session === index
          && this.read()[0] === run.backend && this.store.getProject()?.id === run.projectId;
      },
      addWarning: (notice: string) => {
        if (!this.run || !this.isCurrent(this.run)) return;
        const warnings = read()[2];
        if (!warnings.includes(notice)) warnings.push(notice);
      },
    };
  }

  isCurrent(run: FolderIndexRun): boolean {
    return this.run === run && !run.abort.signal.aborted && (run.isOwner?.() ?? true)
      && (!run.adopted || (this.read()[0] === run.backend && this.store.getProject()?.id === run.projectId));
  }

  async open(backend: FolderBackend, project: RvProject, abort: AbortController, isOwner?: () => boolean): Promise<FolderIndexRun> {
    if (abort.signal.aborted) throw abort;
    const run: FolderIndexRun = {
      backend, project, projectId: project.id, abort, session: null, isOwner,
      adopted: this.read()[0] === backend && this.store.getProject()?.id === project.id,
    };
    this.run = run;
    resetProjectIndexStatus();
    // Cancel even while the walk is pending and no backend is adopted yet.
    abort.signal.addEventListener('abort', () => {
      run.session?.dispose();
      if (this.run === run) { this.run = null; resetProjectIndexStatus(); }
    }, { once: true });
    const session = await openFolderIndex(backend.directory, readDocuments(project) ?? [], {
      signal: abort.signal, isCurrent: () => this.isCurrent(run),
    }).catch(() => null);
    if (!this.isCurrent(run)) { session?.dispose(); throw abort; }
    run.session = session;
    if (session?.incomplete) this._noteIndexIncomplete();
    return run;
  }

  context(run: FolderIndexRun): FolderIndexOpen {
    const index = run.session;
    return {
      adopt: index ? () => this.adopt(index, { publish: false }) : undefined,
      source: index ? {
        stats: index.stats,
        readExtras: async path => index.extras.has(path)
          ? index.extras.get(path) ?? null : readSceneExtras(run.backend, path),
      } : undefined,
      step: work => work.then(value => {
        if (!this.isCurrent(run)) throw run.abort;
        return value;
      }),
      adopted: () => { run.adopted = true; },
      documents: index ? () => this.documents(run.backend, run.project, index) : undefined,
    };
  }

  async execute<T>(
    backend: FolderBackend,
    project: RvProject,
    abort: AbortController,
    work: (context: FolderIndexOpen) => Promise<T>,
    isOwner?: () => boolean,
  ): Promise<T | false> {
    let run: FolderIndexRun | undefined;
    const off = subscribeProjectIndexSplash();
    try {
      run = await this.open(backend, project, abort, isOwner);
      if (!this.isCurrent(run)) return false;
      const result = await work(this.context(run));
      return this.isCurrent(run) ? result : false;
    } catch (e) {
      if (e !== abort) throw e;
      return false;
    } finally {
      try { this.dispose(run?.session ?? null); } finally { off(); }
    }
  }

  dispose(session: FolderIndexSession | null): void {
    if (!session) return;
    session.dispose();
    if (!this.host.isCurrentIndex(session)) return;
    const state = projectIndexStatus().state;
    if (state === 'walking' || state === 'hashing') updateProjectIndexStatus({ state: 'done' });
  }

  /** A run that could not finish: the project opens on what is committed. */
  private _noteIndexIncomplete(): void {
    updateProjectIndexStatus({ state: 'incomplete' });
    const notice = 'Project index incomplete — reload to continue.';
    this.host.addWarning(notice);
    console.warn(`[project-store] ${notice}`);
  }

  /**
   * The document list from the index walk — what `FolderBackend.listDocuments`
   * returns, without a second walk: the manifest row wins on everything it
   * carries, the lift supplies id and name, staging files are not documents.
   * A stalled walk lists the manifest rows as they are.
   */
  async documents(
    backend: ProjectBackend,
    project: RvProject,
    index: FolderIndexSession,
  ): Promise<RvDocumentEntry[]> {
    const lift = (row: RvDocumentEntry) => ({ ...row, ...documentOfEntry(row), classification: row.classification });
    if (index.incomplete) return (readDocuments(project) ?? []).map(lift);
    const manifest = await backend.readManifest().catch(() => null);
    const declared = readDocuments(manifest ?? project) ?? [];
    const declaredByPath = new Map(declared.map(d => [d.path, d] as const));
    const out: RvDocumentEntry[] = [];
    for (const stat of index.stats) {
      if (isStagingPath(stat.path)) continue;
      const row = declaredByPath.get(stat.path);
      out.push(row ? lift(row) : documentOfEntry({ path: stat.path }));
    }
    return out;
  }

  /**
   * The adopt verb over a folder index (plan-786). Same decisions as
   * `ProjectStore._runAdopt` — `adoptScan` is unchanged — but the hashing is split:
   *
   *  1. hash what registration needs (move candidates, changed rows that carry
   *     a hash — see `pathsToHashBeforeAdopt`), then register everything in ONE
   *     write; files without a digest yet are registered without one;
   *  2. hash the rest and write their digests as `stat` ops in batches (every
   *     50 hashes or 2 s), so an interrupted open keeps what it finished.
   *
   * A failed batch write is dropped; a retry can reuse confirmed session hashes.
   * A stalled worker ends the run; the project opens on what is committed.
   * plan-2551 supersedes step 2's persistence: batches now retain only session
   * observations; the 50-file/2-second boundary never writes a manifest.
   */
  async adopt(
    index: FolderIndexSession,
    opts: { publish?: boolean },
  ): Promise<AdoptRunSummary> {
    const started = Date.now();
    const nothing = (): AdoptRunSummary => ({
      adopted: 0, moved: 0, quarantined: 0, restored: 0, removed: 0, hashed: 0,
      ingested: 0, sidecarRemoved: false, sidecarUnreadable: false,
      durationMs: Date.now() - started,
    });
    const backend = this.host.getBackend();
    const project = this.host.getProject();
    if (!backend?.writable || !project || index.incomplete || !this.host.isCurrentIndex(index)) return nothing();

    const stats = index.stats;
    const statByPath = new Map(stats.map(s => [s.path, s] as const));
    const sidecar = await readSidecarForIngestion(() => this.host.isCurrentIndex(index) ? this.read()[2] : [], backend, project);

    // ── 1. Hash what registration needs, then register in one write ──
    const digests = new Map<string, string>();
    const source = await hashMemoSource((backend as FolderBackend).directory);
    // Seed ALL hits before path selection: adopt and move-match need these too.
    for (const stat of stats) {
      const sha = memoizedHash(source, stat);
      if (sha) digests.set(stat.path, sha);
    }
    const declaredPaths = new Set((readDocuments(project) ?? []).map(row => row.path.replace(/\\/g, '/')));
    const declaredByPath = new Map((readDocuments(project) ?? []).map(row => [row.path.replace(/\\/g, '/'), row]));
    // New adoptions are real mutations. Complete their digests before the one
    // registration write instead of relying on a later cache-only batch.
    const before = [...new Set([
      ...pathsToHashBeforeAdopt(readDocuments(project) ?? [], stats, digests, { source, projectId: project.id }),
      ...stats.filter(stat => !declaredPaths.has(stat.path) && isAdoptablePath(stat.path)).map(stat => stat.path),
      ...stats.filter(stat => {
        const row = declaredByPath.get(stat.path);
        return row && typeof row.sizeBytes === 'number' && row.sizeBytes !== stat.size;
      }).map(stat => stat.path),
    ])].filter(path => !digests.has(path));
    let hashedBefore = 0;
    const outcome = await index.hash(before, file => {
      if (hashMatchesStat(file, statByPath.get(file.path), source)) {
        digests.set(file.path, file.sha256);
        hashedBefore += 1;
      }
    });
    if (!this.host.isCurrentIndex(index)) return nothing();
    if (outcome !== 'done') {
      if (outcome === 'stalled') this._noteIndexIncomplete();
      return { ...nothing(), sidecarUnreadable: sidecar.unreadable };
    }
    // Retain all old stats and hashes if a required hash failed. A move
    // candidate must not be registered under a fresh id without verification.
    if (before.some(path => !digests.has(path))) {
      this._noteIndexIncomplete();
      return { ...nothing(), sidecarUnreadable: sidecar.unreadable };
    }
    const scan = await adoptScan(project, {
      stats: stats.map(s => (digests.has(s.path) ? { ...s, sha256: digests.get(s.path)! } : s)),
      now: this.host.getAdoptOptions().now,
      quarantineMs: this.host.getAdoptOptions().quarantineMs,
      sidecar: sidecar.ingestion ?? undefined,
      // Everything registration needs was hashed above; the rest follows below.
      hashOf: async () => null,
      hashMemoSource: source,
    });

    if (!this.host.isCurrentIndex(index)) return nothing();
    let log: AdoptLogEntry[] = [];
    if (scan.delta.length > 0 && backend.writable) {
      await this.host.applyManifestDelta(current => {
        if (!this.host.isCurrentIndex(index)) return current;
        const applied = applyAdoptDelta(current, scan.delta);
        log = applied.log;
        return applied.project;
      }, { publish: opts.publish });
      if (!this.host.isCurrentIndex(index)) return nothing();
      updateProjectIndexStatus({ writes: projectIndexStatus().writes + 1 });
      const sink = this.host.getAdoptOptions().log ?? defaultAdoptLog;
      for (const line of log) sink(line);
    }
    if (!this.host.isCurrentIndex(index)) return nothing();
    const sidecarRemoved = await removeIngestedSidecar(this.store.getProject(), backend, sidecar);
    if (!this.host.isCurrentIndex(index)) return nothing();

    // ── 2. Hash the rest, writing digests in batches ──
    const hashedLater = await this._hashRemainingIndexed(index, statByPath, source);

    const count = (kind: AdoptLogEntry['kind']) => log.filter(l => l.kind === kind).length;
    return {
      ...nothing(),
      adopted: count('adopt'),
      moved: count('move'),
      quarantined: count('quarantine'),
      restored: count('restore'),
      removed: count('remove'),
      ingested: count('ingest'),
      hashed: scan.hashed.length + hashedBefore + hashedLater,
      sidecarRemoved,
      sidecarUnreadable: sidecar.unreadable,
      durationMs: Date.now() - started,
    };
  }

  /** Step 2 of {@link adopt}; returns how many digests were written. */
  private async _hashRemainingIndexed(
    index: FolderIndexSession,
    statByPath: ReadonlyMap<string, DocumentStat>,
    source: string,
  ): Promise<number> {
    const project = this.host.getProject();
    if (!project || !this.host.getBackend()?.writable || !this.host.isCurrentIndex(index)) return 0;
    const rows = readDocuments(project) ?? [];
    const rest = pathsToHashAfterAdopt(rows, [...statByPath.values()]);
    if (rest.length === 0) return 0;
    const rowByPath = new Map(rows.map(r => [r.path, r] as const));

    let written = 0;
    let hashed = 0;
    let pending: DocumentStat[] = [];
    let lastFlush = Date.now();
    let chain: Promise<void> = Promise.resolve();
    const flush = (): Promise<void> => {
      const ops = pending;
      pending = [];
      lastFlush = Date.now();
      if (ops.length === 0) return chain;
      chain = chain
        .then(() => {
          if (!this.host.isCurrentIndex(index)) return null;
          return ops;
        })
        .then(result => {
          if (!result || !this.host.isCurrentIndex(index)) return;
          written += ops.length;
        }, (e) => {
          // Dropped on purpose: the next open retries the delta, reusing session hashes.
          // With plan-2551 this is an in-memory checkpoint, never a disk batch.
          console.warn('[project-store] index batch not written — it is retried on the next open:', e);
        });
      return chain;
    };

    const onHashed: Parameters<FolderIndexSession['hash']>[1] = file => {
      const row = rowByPath.get(file.path);
      if (!this.host.isCurrentIndex(index) || !row || !hashMatchesStat(file, statByPath.get(file.path), source)) return;
      rememberDocumentObservation(source, project.id, row, statByPath.get(file.path)!);
      pending.push({
        path: file.path, size: file.size, mtime: file.mtime, sha256: file.sha256,
      });
      if (pending.length >= 50 || Date.now() - lastFlush >= 2000) void flush();
    };
    const uncached: string[] = [];
    for (const path of rest) {
      const stat = statByPath.get(path)!;
      const sha256 = memoizedHash(source, stat);
      if (sha256) onHashed({ path, size: stat.size, mtime: stat.mtime!, sha256 });
      else uncached.push(path);
    }
    const outcome = await index.hash(uncached, file => { hashed++; onHashed(file); });
    await flush();
    if (this.host.isCurrentIndex(index) && outcome === 'stalled') this._noteIndexIncomplete();
    // `written` counts checkpointed observations, including reused memo hits;
    // only actual worker digests belong in the run's hashing measurement.
    return Math.min(written, hashed);
  }

}

const runners = new WeakMap<StorePort, FolderIndexRunner>();

export function runFolderIndex<T>(
  store: StorePort,
  read: ReadState,
  backend: FolderBackend,
  project: RvProject | null,
  abort: AbortController,
  work: (context: FolderIndexOpen) => Promise<T>,
  isOwner?: () => boolean,
): Promise<T | false> {
  if (!project) return Promise.resolve(false);
  let runner = runners.get(store);
  if (!runner) { runner = new FolderIndexRunner(store, read); runners.set(store, runner); }
  return runner.execute(backend, project, abort, work, isOwner);
}
