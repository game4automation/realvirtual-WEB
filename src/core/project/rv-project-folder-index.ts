// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-project-folder-index — the main-thread side of the folder project index
 * (plan-786).
 *
 * Opening a large folder project used to walk the folder three times and hash
 * every new or changed GLB by reading it whole on the main thread. The index
 * moves that into ONE Web Worker: one walk + stat, header reads only for
 * stale rows, and a streaming SHA-256 for the files the adopt verb needs.
 *
 * This module only starts the worker and relays what it finds. Which rows are
 * written stays with the project store's adopt verb on the main thread
 * (documents-projects rule 2). It also holds the two pure selections the store
 * needs — what to hash BEFORE registration and what afterwards.
 *
 * Failure policy (deliberately simple):
 *  - the worker cannot start (no `Worker`, not a real folder handle, clone
 *    error, walk error) → `openFolderIndex` returns null and the caller takes
 *    today's path unchanged;
 *  - the worker goes silent for {@link INDEX_STALL_MS} → it is terminated and
 *    the run is "incomplete": the project opens with what is committed.
 */

import { readLocalStorage } from '../rv-safe-storage';
import { isAdoptablePath } from './rv-asset-identity';
import type { DocumentStat, SceneExtrasOfFile } from './rv-project-documents';
import type { RvDocumentEntry } from './rv-project-types';
import type { IndexedFile, IndexKnownRow } from './rv-project-folder-index-walk';
import { updateProjectIndexStatus } from './rv-project-index-status';
import { effectiveDocumentRow, rememberHash } from './rv-project-hash-memo';

/** A worker that sends nothing for this long is treated as stuck. */
export const INDEX_STALL_MS = 60_000;

export type HashOutcome = 'done' | 'stalled' | 'aborted';

export interface HashedFile {
  path: string;
  size: number;
  mtime: number;
  sha256: string;
}

/** One index run over one project folder. */
export interface FolderIndexSession {
  /** True when the walk stalled: no file list, the project opens on its rows. */
  readonly incomplete: boolean;
  /** Every asset file found (walk order), with size and mtime. */
  readonly stats: DocumentStat[];
  /** Header results the walk read, by path (only stale rows were read). */
  readonly extras: ReadonlyMap<string, SceneExtrasOfFile | null>;
  /** Hash the given paths in the worker; `onHashed` fires per finished file. */
  hash(paths: readonly string[], onHashed: (file: HashedFile) => void): Promise<HashOutcome>;
  /** Terminate the worker. Safe to call twice. */
  dispose(): void;
}

/** Test seam: what `openFolderIndex` uses to create its worker. */
export interface FolderIndexWorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
}

function defaultCreateWorker(): FolderIndexWorkerLike | null {
  if (typeof Worker === 'undefined') return null;
  // Literal form on purpose: Vite only bundles a worker it can see here.
  const worker = new Worker(new URL('./rv-project-folder-index-worker.ts', import.meta.url), { type: 'module' });
  return worker as unknown as FolderIndexWorkerLike;
}

/** True for a handle the browser can pass to a worker (not a test double). */
function isRealDirectoryHandle(dir: unknown): dir is FileSystemDirectoryHandle {
  return typeof FileSystemDirectoryHandle !== 'undefined' && dir instanceof FileSystemDirectoryHandle;
}

/**
 * Start an index run: create the worker, walk the folder, return the session —
 * or null when the run cannot start, in which case the caller keeps today's
 * path (dev flag `rv-webviewer-fast-index=0` gives the same null).
 */
export async function openFolderIndex(
  dir: FileSystemDirectoryHandle,
  rows: readonly RvDocumentEntry[],
  opts: { createWorker?: () => FolderIndexWorkerLike | null; stallMs?: number;
    signal?: AbortSignal; isCurrent?: () => boolean } = {},
): Promise<FolderIndexSession | null> {
  const isCurrent = () => !opts.signal?.aborted && (opts.isCurrent?.() ?? true);
  const updateStatus: typeof updateProjectIndexStatus = patch => {
    if (isCurrent()) updateProjectIndexStatus(patch);
  };
  if (!isCurrent()) return null;
  if (!isFastIndexEnabled()) return null;
  if (!opts.createWorker && !isRealDirectoryHandle(dir)) return null;
  const stallMs = opts.stallMs ?? INDEX_STALL_MS;

  let worker: FolderIndexWorkerLike | null;
  try {
    worker = (opts.createWorker ?? defaultCreateWorker)();
  } catch {
    worker = null;
  }
  if (!worker) {
    updateStatus({ state: 'fallback', note: 'no worker' });
    return null;
  }
  const w = worker;

  // One listener at a time: the current phase (walk or one hash pass).
  let onMessage: ((data: Record<string, unknown>) => void) | null = null;
  let onSilence: (() => void) | null = null;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const arm = () => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => onSilence?.(), stallMs);
  };
  const disarm = () => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = null;
  };
  w.onmessage = (event) => {
    if (disposed || !isCurrent()) return;
    arm();
    onMessage?.((event.data ?? {}) as Record<string, unknown>);
  };
  w.onerror = () => onSilence?.();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    opts.signal?.removeEventListener('abort', dispose);
    disarm();
    onSilence?.();
    try { w.terminate(); } catch { /* already gone */ }
  };
  opts.signal?.addEventListener('abort', dispose, { once: true });

  // ── Walk ──
  const known: IndexKnownRow[] = rows.map(row => ({
    path: row.path,
    ...(typeof row.sizeBytes === 'number' ? { sizeBytes: row.sizeBytes } : {}),
    ...(typeof row.mtimeMs === 'number' ? { mtimeMs: row.mtimeMs } : {}),
    ...(typeof row.extrasScan === 'number' ? { extrasScan: row.extrasScan } : {}),
  }));
  const started = Date.now();
  updateStatus({ state: 'walking', dirs: 0, files: 0 });

  type WalkOutcome =
    | { kind: 'walked'; files: IndexedFile[]; skipped: string[] }
    | { kind: 'failed' }
    | { kind: 'stalled' };
  let gotFirstMessage = false;
  const walk = await new Promise<WalkOutcome>((resolve) => {
    onMessage = (data) => {
      gotFirstMessage = true;
      if (data.type === 'walk-progress') {
        updateStatus({ dirs: Number(data.dirs) || 0, files: Number(data.files) || 0 });
      } else if (data.type === 'walked') {
        resolve({ kind: 'walked', files: data.files as IndexedFile[], skipped: data.skipped as string[] });
      } else if (data.type === 'walk-failed') {
        resolve({ kind: 'failed' });
      }
    };
    // Silence or a worker error BEFORE anything arrived is a start failure
    // (the old path takes over); after that it is a stall.
    onSilence = () => resolve(gotFirstMessage ? { kind: 'stalled' } : { kind: 'failed' });
    arm();
    try {
      w.postMessage({ type: 'walk', root: dir, known });
    } catch {
      resolve({ kind: 'failed' });       // DataCloneError: not cloneable here
    }
  });
  onMessage = null;
  onSilence = null;
  disarm();

  if (!isCurrent()) { dispose(); return null; }
  if (walk.kind === 'failed') {
    dispose();
    updateStatus({ state: 'fallback', note: 'the index worker could not start' });
    return null;
  }
  if (walk.kind === 'stalled') {
    dispose();
    updateStatus({ state: 'incomplete', walkMs: Date.now() - started, note: 'the folder walk stalled' });
    return {
      incomplete: true, stats: [], extras: new Map(),
      hash: async () => 'aborted', dispose: () => {},
    };
  }

  const stats: DocumentStat[] = [];
  const extras = new Map<string, SceneExtrasOfFile | null>();
  for (const f of walk.files) {
    stats.push(f.mtime !== undefined ? { path: f.path, size: f.size, mtime: f.mtime } : { path: f.path, size: f.size });
    if (f.extras !== undefined) extras.set(f.path, f.extras);
  }
  updateStatus({
    files: stats.length, skipped: walk.skipped.length, walkMs: Date.now() - started,
  });

  // ── Hash passes ──
  const sizeOf = new Map(stats.map(s => [s.path, s.size] as const));
  const hash = (paths: readonly string[], onHashed: (file: HashedFile) => void): Promise<HashOutcome> => {
    if (disposed) return Promise.resolve('aborted');
    if (paths.length === 0) return Promise.resolve('done');
    const hashStarted = Date.now();
    let hashed = 0;
    let bytes = 0;
    let skipped = 0;
    updateStatus({
      state: 'hashing', hashed: 0, toHash: paths.length, bytes: 0,
      bytesTotal: paths.reduce((sum, p) => sum + (sizeOf.get(p) ?? 0), 0),
    });
    return new Promise<HashOutcome>((resolve) => {
      const finish = (outcome: HashOutcome) => {
        onMessage = null;
        onSilence = null;
        disarm();
        updateStatus({ hashMs: Date.now() - hashStarted });
        resolve(outcome);
      };
      onMessage = (data) => {
        if (data.type === 'hash-progress') {
          bytes += Number(data.bytes) || 0;
          updateStatus({ bytes });
        } else if (data.type === 'hashed') {
          hashed += 1;
          updateStatus({ hashed });
          onHashed({
            path: String(data.path), size: Number(data.size),
            mtime: Number(data.mtime), sha256: String(data.sha256),
          });
        } else if (data.type === 'hash-skipped') {
          hashed += 1;
          skipped += 1;
          updateStatus({ hashed, skipped: walk.skipped.length + skipped });
        } else if (data.type === 'hash-done') {
          finish('done');
        }
      };
      onSilence = () => {
        const outcome: HashOutcome = disposed ? 'aborted' : 'stalled';
        finish(outcome);
        if (outcome === 'stalled') dispose();
      };
      arm();
      try {
        w.postMessage({ type: 'hash', paths: [...paths] });
      } catch {
        finish('aborted');
      }
    });
  };

  return { incomplete: false, stats, extras, hash, dispose };
}

// ─── What to hash ───────────────────────────────────────────────────────

function samePath(a: string, b: string): boolean {
  return a.replace(/\\/g, '/') === b.replace(/\\/g, '/');
}

function mtimeMatches(rowMtime: number | undefined, statMtime: number | undefined): boolean {
  if (statMtime === undefined) return true;
  return typeof rowMtime === 'number' && Math.abs(rowMtime - statMtime) <= 1;
}

/**
 * The files to hash BEFORE the adopt verb registers anything:
 *
 *  - **move candidates** — unregistered files whose size equals that of a row
 *    whose file is gone (or any unregistered file when such a row has no size).
 *    Only with their digest can the adopt verb keep a moved file's id
 *    (documents-projects rule 4).
 *  - **changed rows that carry a hash** — otherwise the adopt verb would write
 *    the new size and mtime next to the OLD hash, and the next walk would
 *    incorrectly treat that row as unchanged.
 *
 * Mirrors `adoptDiscoveredDocuments` (rv-asset-identity.ts) steps 2 and 3b.
 */
export function pathsToHashBeforeAdopt(
  rows: readonly RvDocumentEntry[],
  stats: readonly DocumentStat[],
  digests: ReadonlyMap<string, string> = new Map(),
  memo?: { source: string; projectId: string },
): string[] {
  if (memo) rows = rows.map(row => effectiveDocumentRow(memo.source, memo.projectId, row));
  const statByPath = new Map(stats.map(s => [s.path, s] as const));
  const rowPaths = new Set(rows.map(r => r.path));
  const missing = rows.filter(r => !statByPath.has(r.path) && typeof r.sha256 === 'string' && r.sha256 !== '');
  const out = new Set<string>();

  if (missing.length > 0) {
    const anySize = missing.some(r => typeof r.sizeBytes !== 'number');
    const sizes = new Set(missing.filter(r => typeof r.sizeBytes === 'number').map(r => r.sizeBytes));
    for (const s of stats) {
      if (rowPaths.has(s.path) || !isAdoptablePath(s.path)) continue;
      if (anySize || sizes.has(s.size)) out.add(s.path);
    }
  }

  for (const row of rows) {
    const stat = statByPath.get(row.path);
    if (!stat || typeof row.sha256 !== 'string' || row.sha256 === '') continue;
    const sizeKnown = typeof row.sizeBytes === 'number' && row.sizeBytes === stat.size;
    if (!(sizeKnown && mtimeMatches(row.mtimeMs, stat.mtime))) out.add(row.path);
  }
  return [...out].filter(path => !digests.has(path));
}

/**
 * The files to hash AFTER registration: every row whose file is there but whose
 * row has no hash yet — the newly adopted ones and those an interrupted run
 * left without one. Largest first, so the progress bar is honest early.
 */
export function pathsToHashAfterAdopt(
  rows: readonly RvDocumentEntry[],
  stats: readonly DocumentStat[],
): string[] {
  const statByPath = new Map(stats.map(s => [s.path, s] as const));
  return rows
    .filter(r => (typeof r.sha256 !== 'string' || r.sha256 === '')
      && statByPath.has(r.path) && isAdoptablePath(r.path))
    .sort((a, b) => (statByPath.get(b.path)!.size - statByPath.get(a.path)!.size))
    .map(r => r.path);
}

/** True when a hashed file still matches the walk's stat of it. */
export function hashMatchesStat(file: HashedFile, stat: DocumentStat | undefined, source?: string): boolean {
  const matches = /^[0-9a-f]{64}$/.test(file.sha256)
    && !!stat && samePath(file.path, stat.path) && file.size === stat.size
    && (stat.mtime === undefined || file.mtime === stat.mtime);
  if (matches && stat && source) rememberHash(source, stat, file.sha256);
  return matches;
}

/**
 * localStorage key: '0' opens folder projects the old way — walk, header scan
 * and adopt hashing on the main thread — instead of the plan-786 index worker.
 * A rollback and A/B switch; read when a project opens (reload to change).
 */
export const FAST_INDEX_LS_KEY = 'rv-webviewer-fast-index';

/** True unless the user switched the folder index worker off (default true). */
export function isFastIndexEnabled(): boolean {
  try {
    return readLocalStorage(FAST_INDEX_LS_KEY) !== '0';
  } catch {
    return true;
  }
}
