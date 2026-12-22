// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-project-folder-index-worker — the Web Worker of the folder project index
 * (plan-786). It holds the project folder handle for one index run, walks it
 * once and hashes the files the main thread asks for, streaming.
 *
 * Protocol (one run per worker; the client terminates it afterwards):
 *   main → worker  { type: 'walk', root, known }
 *                  { type: 'hash', paths }
 *   worker → main  { type: 'walk-progress', dirs, files }
 *                  { type: 'walked', files, skipped }      | { type: 'walk-failed', message }
 *                  { type: 'hash-progress', bytes }       (one per 8 MB chunk)
 *                  { type: 'hashed', path, size, mtime, sha256 } | { type: 'hash-skipped', path }
 *                  { type: 'hash-done' }
 *
 * Only types are imported from the client side, so the worker bundle never
 * pulls in `new Worker(...)` or the project store.
 */

import { createSHA256 } from 'hash-wasm';
import {
  fileHandleAt,
  hashFileStreaming,
  walkProjectFolder,
  type IndexKnownRow,
} from './rv-project-folder-index-walk';

type WorkerRequest =
  | { type: 'walk'; root: FileSystemDirectoryHandle; known: IndexKnownRow[] }
  | { type: 'hash'; paths: string[] };

let root: FileSystemDirectoryHandle | null = null;

function post(message: unknown): void {
  (self as unknown as { postMessage(m: unknown): void }).postMessage(message);
}

async function handleWalk(request: Extract<WorkerRequest, { type: 'walk' }>): Promise<void> {
  root = request.root;
  try {
    const known = new Map(request.known.map(row => [row.path, row] as const));
    const result = await walkProjectFolder(root, known, {
      onProgress: p => post({ type: 'walk-progress', dirs: p.dirs, files: p.files }),
    });
    post({ type: 'walked', files: result.files, skipped: result.skipped });
  } catch (e) {
    post({ type: 'walk-failed', message: e instanceof Error ? e.message : String(e) });
  }
}

async function handleHash(request: Extract<WorkerRequest, { type: 'hash' }>): Promise<void> {
  const dir = root;
  if (!dir) { post({ type: 'hash-done' }); return; }
  const hasher = await createSHA256();
  for (const path of request.paths) {
    try {
      const handle = await fileHandleAt(dir, path);
      if (!handle) { post({ type: 'hash-skipped', path }); continue; }
      // The size and mtime reported back are those of the very File that was
      // hashed: a file rewritten during the read makes the read throw (the File
      // goes stale), so digest and stat always describe the same bytes.
      const file = await handle.getFile();
      const sha256 = await hashFileStreaming(file, hasher, bytes => post({ type: 'hash-progress', bytes }));
      post({ type: 'hashed', path, size: file.size, mtime: file.lastModified, sha256 });
    } catch {
      post({ type: 'hash-skipped', path });
    }
  }
  post({ type: 'hash-done' });
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request?.type === 'walk') void handleWalk(request);
  else if (request?.type === 'hash') void handleHash(request);
};
