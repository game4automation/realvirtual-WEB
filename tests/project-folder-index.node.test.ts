// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-786 — the folder project index: walk, header pre-filter, streaming
 * hash, what to hash before / after registration, and cancellation.
 */

import { describe, expect, it } from 'vitest';
import { createSHA256 } from 'hash-wasm';
import {
  compareWalkOrder,
  hashFileStreaming,
  HASH_CHUNK_BYTES,
  HEADER_READ_CONCURRENCY,
  needsHeaderRead,
  walkProjectFolder,
  type IndexKnownRow,
} from '../src/core/project/rv-project-folder-index-walk';
import {
  hashMatchesStat,
  openFolderIndex,
  type FolderIndexWorkerLike,
  pathsToHashAfterAdopt,
  pathsToHashBeforeAdopt,
} from '../src/core/project/rv-project-folder-index';
import { formatProjectIndexProgress, projectIndexStatus, resetProjectIndexStatus, updateProjectIndexStatus } from '../src/core/project/rv-project-index-status';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import { applyDigestBatch as applyAdoptDelta, type DigestStatOp as AdoptOp } from '../src/core/project/rv-project-folder-index-adopt';

// ─── A minimal folder handle whose files carry a size AND an mtime ─────

type Tree = { [name: string]: Tree | File | 'unreadable' };

function file(name: string, bytes: number | Uint8Array, mtime = 1_700_000_000_000): File {
  const data = typeof bytes === 'number' ? new Uint8Array(bytes) : bytes;
  return new File([data.slice()], name, { lastModified: mtime });
}

function dirHandle(tree: Tree): FileSystemDirectoryHandle {
  const handle = {
    kind: 'directory',
    async *entries() {
      for (const [name, value] of Object.entries(tree)) {
        if (value === 'unreadable') {
          yield [name, { kind: 'directory', async *entries() { throw new Error('denied'); } }];
        } else if (value instanceof File) {
          yield [name, { kind: 'file', getFile: async () => value }];
        } else {
          yield [name, dirHandle(value)];
        }
      }
    },
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

/** A GLB with a JSON chunk carrying a classification. */
function glb(name: string, mtime?: number): File {
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ extras: { realvirtual: {} } }],
  }));
  const pad = (4 - (json.length % 4)) % 4;
  const jsonLen = json.length + pad;
  const out = new Uint8Array(20 + jsonLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, out.length, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  for (let i = 0; i < pad; i++) out[20 + json.length + i] = 0x20;
  return file(name, out, mtime);
}

describe('plan-786 walkProjectFolder', () => {
  it('lists asset files once, skips dot folders, keeps the FolderBackend order', async () => {
    const root = dirHandle({
      'b.glb': file('b.glb', 10),
      'notes.txt': file('notes.txt', 3),
      sub: { 'z.glb': file('z.glb', 5), deeper: { 'a.ply': file('a.ply', 7) } },
      'a.glb': file('a.glb', 20),
      '.pipeline': { 'x.glb': file('x.glb', 99) },
      '.thumbnails': { 'a.png': file('a.png', 1) },
    });
    const r = await walkProjectFolder(root, new Map());
    expect(r.files.map(f => f.path)).toEqual(['a.glb', 'b.glb', 'sub/z.glb', 'sub/deeper/a.ply']);
    expect(r.files[0]).toMatchObject({ path: 'a.glb', size: 20, mtime: 1_700_000_000_000 });
    expect(r.skipped).toEqual([]);
  });

  it('reads a header only for files whose cached extras are stale', async () => {
    const root = dirHandle({ 'fresh.glb': glb('fresh.glb', 5000), 'cached.glb': glb('cached.glb', 6000) });
    const cachedSize = (await glb('cached.glb').arrayBuffer()).byteLength;
    const known = new Map<string, IndexKnownRow>([
      ['cached.glb', { path: 'cached.glb', sizeBytes: cachedSize, mtimeMs: 6000, extrasScan: 3 }],
    ]);
    const r = await walkProjectFolder(root, known);
    const fresh = r.files.find(f => f.path === 'fresh.glb')!;
    const cached = r.files.find(f => f.path === 'cached.glb')!;
    expect('extras' in fresh).toBe(true);
    expect(fresh.extras).not.toBeUndefined();
    expect('extras' in cached).toBe(false);
  });

  it('skips an unreadable folder and walks on', async () => {
    const root = dirHandle({ 'ok.glb': file('ok.glb', 4), locked: 'unreadable' });
    const r = await walkProjectFolder(root, new Map());
    expect(r.files.map(f => f.path)).toEqual(['ok.glb']);
    expect(r.skipped).toEqual(['locked']);
  });

  it('needsHeaderRead mirrors the reconcile pre-filter (1 ms tolerance, scan generation 3)', () => {
    expect(needsHeaderRead(undefined, 10, 5)).toBe(true);
    expect(needsHeaderRead({ path: 'a', sizeBytes: 10, mtimeMs: 5.4, extrasScan: 3 }, 10, 5)).toBe(false);
    expect(needsHeaderRead({ path: 'a', sizeBytes: 10, mtimeMs: 5, extrasScan: 2 }, 10, 5)).toBe(true);
    expect(needsHeaderRead({ path: 'a', sizeBytes: 11, mtimeMs: 5, extrasScan: 3 }, 10, 5)).toBe(true);
  });

  it('compareWalkOrder puts a folder\'s files before its subfolders', () => {
    const paths = ['sub/a.glb', 'z.glb', 'a/b/c.glb', 'a/x.glb'];
    expect([...paths].sort(compareWalkOrder)).toEqual(['z.glb', 'a/x.glb', 'a/b/c.glb', 'sub/a.glb']);
  });
});

describe('plan-786 streaming hash', () => {
  it('equals the document revision of the same bytes, across several chunks', async () => {
    const bytes = new Uint8Array(HASH_CHUNK_BYTES * 2 + 12345);
    for (let i = 0; i < bytes.length; i += 4093) bytes[i] = i % 251;
    let chunks = 0;
    const sha = await hashFileStreaming(new Blob([bytes]), await createSHA256(), () => { chunks += 1; });
    expect(chunks).toBe(3);
    expect(sha).toBe(await revisionOfBytes(bytes));
  });
});

describe('plan-786 what to hash', () => {
  const row = (path: string, extra: Partial<RvDocumentEntry> = {}): RvDocumentEntry =>
    ({ id: `doc_${path}`, path, name: path, ...extra }) as RvDocumentEntry;
  const sha = (c: string) => c.repeat(64);

  it('before registration: move candidates by size and changed rows that carry a hash', () => {
    const rows = [
      row('gone.glb', { sizeBytes: 100, sha256: sha('a') }),          // file missing → moves
      row('same.glb', { sizeBytes: 5, mtimeMs: 1, sha256: sha('b') }),  // unchanged
      row('edited.glb', { sizeBytes: 5, mtimeMs: 1, sha256: sha('c') }),// changed, has hash
      row('nohash.glb', { sizeBytes: 5, mtimeMs: 1 }),                  // changed, no hash
    ];
    const stats = [
      { path: 'same.glb', size: 5, mtime: 1 },
      { path: 'edited.glb', size: 6, mtime: 2 },
      { path: 'nohash.glb', size: 6, mtime: 2 },
      { path: 'moved/gone.glb', size: 100, mtime: 9 },   // candidate (same size)
      { path: 'other.glb', size: 7, mtime: 9 },          // new, not a candidate
    ];
    expect(pathsToHashBeforeAdopt(rows, stats).sort()).toEqual(['edited.glb', 'moved/gone.glb']);
  });

  it('a missing row without a size makes every unregistered file a candidate', () => {
    const rows = [row('gone.glb', { sha256: sha('a') })];
    const stats = [{ path: 'x.glb', size: 1 }, { path: 'y.glb', size: 2 }, { path: 'imports/z.glb', size: 3 }];
    expect(pathsToHashBeforeAdopt(rows, stats).sort()).toEqual(['x.glb', 'y.glb']);
  });

  it('after registration: rows without a hash whose file is there, largest first', () => {
    const rows = [row('small.glb'), row('big.glb'), row('done.glb', { sha256: sha('d') }), row('gone.glb')];
    const stats = [
      { path: 'small.glb', size: 1 }, { path: 'big.glb', size: 9 }, { path: 'done.glb', size: 3 },
    ];
    expect(pathsToHashAfterAdopt(rows, stats)).toEqual(['big.glb', 'small.glb']);
  });

  it('a hash is used only while the file still matches the walk', () => {
    const stat = { path: 'a.glb', size: 5, mtime: 10 };
    expect(hashMatchesStat({ path: 'a.glb', size: 5, mtime: 10, sha256: sha('e') }, stat)).toBe(true);
    expect(hashMatchesStat({ path: 'a.glb', size: 5, mtime: 11, sha256: sha('e') }, stat)).toBe(false);
    expect(hashMatchesStat({ path: 'a.glb', size: 5, mtime: 10, sha256: sha('e') }, undefined)).toBe(false);
  });
});

describe('plan-786 splash line', () => {
  it('formats walking and hashing, nothing otherwise', () => {
    const base = projectIndexStatus();
    expect(formatProjectIndexProgress({ ...base, state: 'walking', dirs: 42 }))
      .toBe('Indexing project · scanning folders (42)');
    expect(formatProjectIndexProgress({
      ...base, state: 'hashing', hashed: 212, toHash: 390, bytes: 1.2e9, bytesTotal: 3.07e9,
    })).toBe('Indexing project · 212/390 files · 1.2 of 3.1 GB');
    expect(formatProjectIndexProgress({ ...base, state: 'done' })).toBeNull();
  });
});


describe('plan-786 walk liveness and bounds', () => {
  it('reports progress before a large directory finishes enumerating', async () => {
    let resume!: () => void;
    let reached!: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const halfway = new Promise<void>(resolve => { reached = resolve; });
    let entries = 0;
    const observed: number[] = [];
    const root = {
      async *entries() {
        for (let i = 0; i < 128; i++) {
          if (i === 64) { reached(); await blocked; }
          entries += 1;
          yield [`note${i}.txt`, { kind: 'file' }];
        }
      },
    } as unknown as FileSystemDirectoryHandle;
    const walk = walkProjectFolder(root, new Map(), {
      onProgress: p => { if (p.dirs === 0 && entries > 0) observed.push(entries); },
    });
    await halfway;
    try {
      expect(entries).toBe(64);
      expect(observed).toEqual([32, 64]);
    } finally { resume(); }
    expect((await walk).skipped).toEqual([]);
  });

  it('bounds concurrent header reads across directories and reports header progress', async () => {
    let active = 0;
    let peak = 0;
    let reads = 0;
    const tree: Tree = {};
    for (let d = 0; d < 3; d++) {
      const sub: Tree = {};
      for (let i = 0; i < 40; i++) {
        const f = glb(`${i}.glb`);
        const slice = f.slice.bind(f);
        f.slice = (start, end, type) => {
          const blob = slice(start, end, type);
          const arrayBuffer = blob.arrayBuffer.bind(blob);
          blob.arrayBuffer = async () => {
            active += 1;
            reads += 1;
            peak = Math.max(peak, active);
            try { return await arrayBuffer(); }
            finally { active -= 1; }
          };
          return blob;
        };
        sub[f.name] = f;
      }
      tree[`sub${d}`] = sub;
    }
    const headerProgress: number[] = [];
    const result = await walkProjectFolder(dirHandle(tree), new Map(), {
      onProgress: p => { if (p.dirs === 1 && p.files > 0) headerProgress.push(p.files); },
    });
    expect(peak).toBe(HEADER_READ_CONCURRENCY);
    expect(peak).toBeLessThanOrEqual(4);
    expect(active).toBe(0);
    expect(reads).toBe(240);
    expect(result.files).toHaveLength(120);
    expect(result.skipped).toEqual([]);
    expect(headerProgress.some(n => n < 40)).toBe(true);
  });
});

describe('plan-786 client cancellation', () => {
  it('terminates during the walk and ignores late progress without changing the new status', async () => {
    resetProjectIndexStatus();
    let terminated = 0;
    const worker: FolderIndexWorkerLike = {
      onmessage: null, onerror: null, postMessage() {}, terminate() { terminated += 1; },
    };
    const abort = new AbortController();
    const opening = openFolderIndex({} as FileSystemDirectoryHandle, [], {
      createWorker: () => worker, signal: abort.signal,
    });
    expect(projectIndexStatus().state).toBe('walking');
    const lateMessage = worker.onmessage!;
    abort.abort();
    updateProjectIndexStatus({ state: 'walking', files: 77 });
    lateMessage({ data: { type: 'walk-progress', files: 999, dirs: 99 } } as MessageEvent);
    lateMessage({ data: { type: 'walked', files: [], skipped: [] } } as MessageEvent);
    expect(await opening).toBeNull();
    expect(terminated).toBe(1);
    expect(projectIndexStatus()).toMatchObject({ state: 'walking', files: 77, dirs: 0 });
    resetProjectIndexStatus();
  });
});


describe('plan-786 digest batch merge', () => {
  const digest: AdoptOp = {
    op: 'stat', id: 'doc_a', path: 'a.glb', sizeBytes: 3, mtimeMs: 10, sha256: 'a'.repeat(64),
    expectedStat: { sizeBytes: 3, mtimeMs: 10 },
  };
  function project(extra: Partial<RvDocumentEntry> = {}): RvProject {
    return { schemaVersion: 3, id: 'prj_batch', name: 'Batch', documents: [
      { id: 'doc_a', path: 'a.glb', name: 'a', sizeBytes: 3, mtimeMs: 10, ...extra },
    ] } as RvProject;
  }

  it('fills in the digest when the current row still matches the hashed stat', () => {
    const result = applyAdoptDelta(project(), [digest]);
    expect(result.project.documents![0]).toMatchObject({ sizeBytes: 3, mtimeMs: 10, sha256: 'a'.repeat(64) });
    expect(result.log.map(line => line.kind)).toEqual(['rehash']);
  });

  it.each([{ sizeBytes: 4 }, { mtimeMs: 11 }, { path: 'moved.glb' }])(
    'drops the stale digest after a concurrent row update: %j', extra => {
      const current = project({ sha256: 'b'.repeat(64), ...extra });
      const result = applyAdoptDelta(current, [digest]);
      expect(result.project).toBe(current);
      expect(result.log).toEqual([]);
    },
  );
});
