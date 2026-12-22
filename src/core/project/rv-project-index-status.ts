// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-project-index-status — the one progress record of the folder project
 * index (plan-786). Written by the index client, read by the boot splash
 * (through {@link subscribeProjectIndexStatus}) and by `web_status.indexing`.
 * Pure module state, no DOM.
 */

export type ProjectIndexState = 'idle' | 'walking' | 'hashing' | 'done' | 'incomplete' | 'fallback';

export interface ProjectIndexStatus {
  state: ProjectIndexState;
  /** Folders read by the walk so far. */
  dirs: number;
  /** Asset files found by the walk. */
  files: number;
  /** Files hashed / files to hash in the current hashing pass. */
  hashed: number;
  toHash: number;
  /** Bytes hashed / bytes to hash in the current hashing pass. */
  bytes: number;
  bytesTotal: number;
  /** Files or folders that could not be read. */
  skipped: number;
  /** Manifest writes made by this run. */
  writes: number;
  walkMs: number;
  hashMs: number;
  /** Why the run fell back to the old path or ended incomplete. */
  note: string | null;
}

const IDLE: ProjectIndexStatus = {
  state: 'idle', dirs: 0, files: 0, hashed: 0, toHash: 0, bytes: 0, bytesTotal: 0,
  skipped: 0, writes: 0, walkMs: 0, hashMs: 0, note: null,
};

let status: ProjectIndexStatus = { ...IDLE };
const listeners = new Set<(s: ProjectIndexStatus) => void>();

/** The current status (a copy). */
export function projectIndexStatus(): ProjectIndexStatus {
  return { ...status };
}

/** Start a fresh record for a new index run. */
export function resetProjectIndexStatus(): void {
  status = { ...IDLE };
  emit();
}

/** Merge a change into the record and notify listeners. */
export function updateProjectIndexStatus(patch: Partial<ProjectIndexStatus>): void {
  status = { ...status, ...patch };
  emit();
}

/** Listen to every change; returns the unsubscribe function. */
export function subscribeProjectIndexStatus(listener: (s: ProjectIndexStatus) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The splash line for a status, or null while there is nothing to show. */
export function formatProjectIndexProgress(s: ProjectIndexStatus): string | null {
  if (s.state === 'walking') return `Indexing project · scanning folders (${s.dirs})`;
  if (s.state === 'hashing') {
    const gb = (n: number) => (n / 1e9).toFixed(1);
    return `Indexing project · ${s.hashed}/${s.toHash} files · ${gb(s.bytes)} of ${gb(s.bytesTotal)} GB`;
  }
  return null;
}

function emit(): void {
  const snapshot = projectIndexStatus();
  for (const listener of listeners) {
    try { listener(snapshot); } catch { /* a listener must not break the index */ }
  }
}
