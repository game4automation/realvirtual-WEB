// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { connectFolderOf } from '../engine/rv-local-filesystem';
import type { DocumentStat } from './rv-project-documents';
import type { RvDocumentEntry } from './rv-project-types';

const LIMIT = 5000;
interface Observation {
  projectId: string;
  basis: string;
  row: RvDocumentEntry;
  stat: DocumentStat;
  scanned?: RvDocumentEntry;
}
const hashes = new Map<string, { source: string; path: string; sha256?: string; observation?: Observation }>();
// References into the SAME LRU, with no independently retained observations.
const observationKeys = new Map<string, string>();
const observationId = (source: string, projectId: string, id: string) => JSON.stringify([source, projectId, id]);
function forget(key: string): void {
  const entry = hashes.get(key);
  const observation = entry?.observation;
  if (entry && observation) {
    const id = observationId(entry.source, observation.projectId, observation.row.id);
    if (observationKeys.get(id) === key) observationKeys.delete(id);
  }
  hashes.delete(key);
}
function bound(): void {
  if (hashes.size > LIMIT) forget(hashes.keys().next().value!);
}
const handles = new Map<string, FileSystemDirectoryHandle>();
const sources = new WeakMap<FileSystemDirectoryHandle, Promise<string>>();
let nextSource = 0;
let sourceQueue: Promise<unknown> = Promise.resolve();

/** CONNECT identity is its canonical path, never the project's id. */
function connectPrefix(canonicalPathKey: string, folderId: string): string {
  return `connect:${JSON.stringify(canonicalPathKey || `link:${folderId}`)}:`;
}

export function connectHashMemoSource(canonicalPathKey: string, folderId: string, path = ''): string {
  return connectPrefix(canonicalPathKey, folderId) + path;
}

/** Reopened browser handles are compared by platform identity, including cloned handles. */
export function hashMemoSource(dir: FileSystemDirectoryHandle): Promise<string> {
  const connect = connectFolderOf(dir);
  if (connect) return Promise.resolve(connectPrefix(connect.canonicalPathKey, connect.folderId) + connect.path);
  const known = sources.get(dir);
  if (known) return known;
  const pending = sourceQueue.then(async () => {
    for (const [source, handle] of handles) {
      if (typeof handle.isSameEntry === 'function' && await handle.isSameEntry(dir).catch(() => false)) return source;
    }
    const source = `handle:${++nextSource}`;
    handles.set(source, dir);
    if (handles.size > LIMIT) handles.delete(handles.keys().next().value!);
    return source;
  });
  sources.set(dir, pending);
  sourceQueue = pending.catch(() => undefined);
  return pending;
}

function keyOf(source: string, stat: DocumentStat): string | null {
  if (!Number.isFinite(stat.size) || stat.size < 0 || !Number.isFinite(stat.mtime)) return null;
  return JSON.stringify([source, stat.path.replace(/\\/g, '/'), stat.size, stat.mtime]);
}

/** Session-only LRU; no entry can reach project.json or another persistent store.
 * A guarded manifest mutation may explicitly attach a matching observation (plan-2551).
 */
export function memoizedHash(source: string, stat: DocumentStat): string | undefined {
  const key = keyOf(source, stat);
  const hit = key === null ? undefined : hashes.get(key);
  if (!hit || key === null) return undefined;
  hashes.delete(key);
  hashes.set(key, hit);
  return hit.sha256;
}

export function rememberHash(source: string, stat: DocumentStat, sha256: string): void {
  const key = keyOf(source, stat);
  if (key === null || !/^[0-9a-f]{64}$/.test(sha256)) return;
  const prior = hashes.get(key);
  hashes.delete(key);
  hashes.set(key, { ...prior, source, path: stat.path.replace(/\\/g, '/'), sha256 });
  // A pre-adopt hash must not replace the previous identity observation until
  // adopt has compared those bytes. rememberDocumentObservation advances it.
  bound();
}

/** Observations share the hash LRU and its finite-stat requirement, never a second index. */
export function rememberDocumentObservation(
  source: string, projectId: string, row: RvDocumentEntry, stat: DocumentStat, scanned?: RvDocumentEntry,
): void {
  const key = keyOf(source, stat);
  if (key === null || row.path.replace(/\\/g, '/') !== stat.path.replace(/\\/g, '/')) return;
  const hit = hashes.get(key);
  const basis = JSON.stringify(row);
  const prior = hit?.observation;
  const observation: Observation = {
    projectId, basis, row: structuredClone(row), stat: { ...stat },
    scanned: scanned ? structuredClone(scanned)
      : prior?.basis === basis && prior.projectId === projectId ? prior.scanned : undefined,
  };
  hashes.delete(key);
  hashes.set(key, { ...hit, source, path: stat.path.replace(/\\/g, '/'), observation });
  const id = observationId(source, projectId, row.id);
  const priorKey = observationKeys.get(id);
  if (hit?.sha256 || !priorKey || !hashes.get(priorKey)?.sha256) observationKeys.set(id, key);
  bound();
}

/** A missing old path may still identify a move; callers verify the candidate's current bytes. */
export function documentObservation(source: string, projectId: string, row: RvDocumentEntry, requireHash = false) {
  const basis = JSON.stringify(row);
  const key = observationKeys.get(observationId(source, projectId, row.id));
  if (!key) return undefined;
  const hit = hashes.get(key);
  const observation = hit?.observation;
  if (!hit || !observation) return undefined;
  if (observation.basis !== basis) { forget(key); return undefined; }
  if (requireHash && !hit.sha256) return undefined;
  hashes.delete(key);
  hashes.set(key, hit);
  return { ...observation, sha256: hit.sha256 };
}

/** Authored row fields win; only gaps get the source- and row-bound session evidence. */
export function effectiveDocumentRow(source: string | undefined, projectId: string, row: RvDocumentEntry): RvDocumentEntry {
  const known = source ? documentObservation(source, projectId, row, true) : undefined;
  if (!known) return row;
  return {
    ...row, sizeBytes: row.sizeBytes ?? known.stat.size, mtimeMs: row.mtimeMs ?? known.stat.mtime,
    sha256: row.sha256 || known.sha256,
  };
}

/** Retire every stat of a path before our own write/delete (moves use both operations). */
export async function invalidateHashMemo(dir: FileSystemDirectoryHandle, path: string): Promise<void> {
  const source = await hashMemoSource(dir);
  const normalized = path.replace(/\\/g, '/');
  for (const [key, entry] of hashes) {
    if (entry.source === source && entry.path === normalized) forget(key);
  }
}

/** Raw CONNECT writers share the same memo, including handles below the project root. */
export function invalidateConnectHashMemo(canonicalPathKey: string, folderId: string, path: string): void {
  const prefix = connectPrefix(canonicalPathKey, folderId);
  for (const [key, entry] of hashes) {
    if (!entry.source.startsWith(prefix)) continue;
    const dir = entry.source.slice(prefix.length);
    if ((dir ? `${dir}/${entry.path}` : entry.path) === path) forget(key);
  }
}
