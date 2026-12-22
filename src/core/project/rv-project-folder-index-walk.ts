// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-project-folder-index-walk — the I/O half of the folder project index
 * (plan-786), written as plain functions over a `FileSystemDirectoryHandle`.
 *
 * It runs inside the index worker (`rv-project-folder-index-worker.ts`) and is
 * imported by tests directly, so it must stay free of DOM, three.js and the
 * project store. It only READS: walking, stat'ing, reading GLB headers and
 * hashing. What becomes a manifest row is decided on the main thread by the
 * adopt verb (documents-projects rule 2).
 */

import { isPrivateSegment } from './rv-asset-identity';
import {
  EXTRAS_SCAN_GENERATION,
  sceneExtrasOfGlbBlob,
  type SceneExtrasOfFile,
} from './rv-project-documents';

/** File endings that are documents — the same list `FolderBackend` walks for. */
export const INDEX_ASSET_EXTENSIONS = ['.glb', '.gltf', '.splat', '.ksplat', '.ply'] as const;

/** Bytes per read while hashing: memory stays flat whatever the file size. */
export const HASH_CHUNK_BYTES = 8 * 1024 * 1024;

/** Four reads cap header buffers (up to 64 MiB each) across ALL directories. */
export const HEADER_READ_CONCURRENCY = 4;

/** What the main thread knows about a path from `project.json`. */
export interface IndexKnownRow {
  path: string;
  sizeBytes?: number;
  mtimeMs?: number;
  extrasScan?: number;
}

/** One asset file the walk found. */
export interface IndexedFile {
  path: string;
  size: number;
  /** `File.lastModified`; absent when the medium reports none. */
  mtime?: number;
  /** Set when the header was read this walk (null = read, nothing found). */
  extras?: SceneExtrasOfFile | null;
}

export interface WalkResult {
  files: IndexedFile[];
  /** Folders or files that could not be read; the walk went on without them. */
  skipped: string[];
}

export interface WalkProgress {
  dirs: number;
  files: number;
}

/** True for a file name the index treats as a document. */
export function isIndexedAssetName(name: string): boolean {
  const lower = name.toLowerCase();
  return INDEX_ASSET_EXTENSIONS.some(ext => lower.endsWith(ext));
}

/**
 * Whether the scene-extras header of a file must be read — the same pre-filter
 * `reconcileSceneExtrasCache` applies, so the worker reads exactly the headers
 * the main thread will ask for.
 */
export function needsHeaderRead(row: IndexKnownRow | undefined, size: number, mtime: number | undefined): boolean {
  if (!row || row.extrasScan !== EXTRAS_SCAN_GENERATION) return true;
  const sizeKnown = typeof row.sizeBytes === 'number' && row.sizeBytes === size;
  const mtimeKnown = typeof row.mtimeMs === 'number' && mtime !== undefined
    && Math.abs(row.mtimeMs - mtime) <= 1;
  return !(sizeKnown && mtimeKnown);
}

/**
 * Order paths the way `FolderBackend._walkMatching` lists them: depth first,
 * within a folder its files (sorted) before its subfolders (sorted). The walk
 * below visits folders concurrently, so the order is restored afterwards.
 */
export function compareWalkOrder(a: string, b: string): number {
  const as = a.split('/');
  const bs = b.split('/');
  const n = Math.min(as.length, bs.length);
  for (let i = 0; i < n; i++) {
    if (as[i] === bs[i]) continue;
    const aFile = i === as.length - 1;
    const bFile = i === bs.length - 1;
    if (aFile !== bFile) return aFile ? -1 : 1;
    return as[i]! < bs[i]! ? -1 : 1;
  }
  return as.length - bs.length;
}

/**
 * Walk the whole project folder once: every asset file with its size and
 * mtime, and — for files whose cached header is stale — their scene extras.
 * Dot folders (`.thumbnails`, `.trash`, `.pipeline` …) are skipped, like
 * everywhere else in the project layer. Up to `concurrency` folders are read
 * at the same time, because every directory read is a round trip.
 */
export async function walkProjectFolder(
  root: FileSystemDirectoryHandle,
  known: ReadonlyMap<string, IndexKnownRow>,
  opts: { concurrency?: number; onProgress?: (p: WalkProgress) => void } = {},
): Promise<WalkResult> {
  const concurrency = Math.max(1, opts.concurrency ?? 8);
  const files: IndexedFile[] = [];
  const skipped: string[] = [];
  const queue: Array<{ dir: FileSystemDirectoryHandle; prefix: string }> = [{ dir: root, prefix: '' }];
  let dirs = 0;
  let active = 0;
  let reads = 0;
  const waiting: Array<() => void> = [];
  const acquireRead = async () => {
    if (reads < HEADER_READ_CONCURRENCY) { reads += 1; return; }
    await new Promise<void>(resolve => waiting.push(resolve));
  };
  const releaseRead = () => {
    const next = waiting.shift();
    if (next) next();
    else reads -= 1;
  };
  let work = 0;
  let lastProgress = Date.now();
  const progress = () => {
    work += 1;
    if (work % 32 === 0 || Date.now() - lastProgress >= 2000) {
      lastProgress = Date.now();
      opts.onProgress?.({ dirs, files: files.length });
    }
  };
  opts.onProgress?.({ dirs, files: 0 });

  await new Promise<void>((resolve) => {
    const pump = (): void => {
      if (queue.length === 0 && active === 0) { resolve(); return; }
      while (active < concurrency && queue.length > 0) {
        const next = queue.shift()!;
        active += 1;
        void readFolder(next.dir, next.prefix).finally(() => {
          active -= 1;
          dirs += 1;
          opts.onProgress?.({ dirs, files: files.length });
          pump();
        });
      }
    };

    const readFolder = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
      const fileHandles: Array<[string, FileSystemFileHandle]> = [];
      try {
        for await (const [name, handle] of dir.entries()) {
          progress();
          if (handle.kind === 'directory') {
            if (!isPrivateSegment(name)) {
              queue.push({ dir: handle as FileSystemDirectoryHandle, prefix: `${prefix}${name}/` });
            }
          } else if (isIndexedAssetName(name)) {
            fileHandles.push([`${prefix}${name}`, handle as FileSystemFileHandle]);
          }
        }
      } catch {
        skipped.push(prefix === '' ? '.' : prefix.slice(0, -1));
        return;
      }
      let cursor = 0;
      const readFiles = async () => {
        while (cursor < fileHandles.length) {
          const [path, handle] = fileHandles[cursor++]!;
          await acquireRead();
          try {
            const file = await handle.getFile();
            progress();
            const mtime = typeof file.lastModified === 'number' ? file.lastModified : undefined;
            const entry: IndexedFile = { path, size: file.size };
            if (mtime !== undefined) entry.mtime = mtime;
            if (needsHeaderRead(known.get(path), file.size, mtime)) {
              entry.extras = path.toLowerCase().endsWith('.glb') ? await sceneExtrasOfGlbBlob(file) : null;
            }
            files.push(entry);
          } catch {
            skipped.push(path);
          } finally {
            progress();
            releaseRead();
          }
        }
      };
      await Promise.all(Array.from(
        { length: Math.min(HEADER_READ_CONCURRENCY, fileHandles.length) }, () => readFiles(),
      ));
    };

    pump();
  });

  files.sort((a, b) => compareWalkOrder(a.path, b.path));
  return { files, skipped };
}

/** The minimal incremental hasher the index needs (`hash-wasm`'s `IHasher`). */
export interface IncrementalHasher {
  init(): unknown;
  update(data: Uint8Array): unknown;
  digest(format: 'hex'): string;
}

/**
 * SHA-256 of a file in {@link HASH_CHUNK_BYTES} slices — the file is never held
 * in memory as a whole. The digest is the same lowercase hex a document
 * revision uses (`revisionOfBytes`), so it can be stored as a content-hash cache
 * on the row. Opening a document derives its revision independently.
 */
export async function hashFileStreaming(
  file: Blob,
  hasher: IncrementalHasher,
  onChunk?: (bytes: number) => void,
): Promise<string> {
  hasher.init();
  for (let offset = 0; offset < file.size; offset += HASH_CHUNK_BYTES) {
    const end = Math.min(file.size, offset + HASH_CHUNK_BYTES);
    const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    hasher.update(chunk);
    onChunk?.(chunk.byteLength);
  }
  return hasher.digest('hex');
}

/** Resolve a project-relative path to its file handle, or null. */
export async function fileHandleAt(
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<FileSystemFileHandle | null> {
  const parts = path.split('/').filter(Boolean);
  const name = parts.pop();
  if (!name) return null;
  try {
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    return await dir.getFileHandle(name);
  } catch {
    return null;
  }
}
