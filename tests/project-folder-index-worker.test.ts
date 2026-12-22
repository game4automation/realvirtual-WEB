// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-786 — the folder index worker for real: a real directory handle (OPFS,
 * the one kind a test can create) is posted to the real module worker, walked
 * and hashed with hash-wasm, and the digests equal the document revisions.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { openFolderIndex, type HashedFile } from '../src/core/project/rv-project-folder-index';
import { projectIndexStatus } from '../src/core/project/rv-project-index-status';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';

const ROOT_NAME = 'plan786-index-test';

async function opfsProject(files: Record<string, Uint8Array>): Promise<FileSystemDirectoryHandle> {
  const storage = await navigator.storage.getDirectory();
  await storage.removeEntry(ROOT_NAME, { recursive: true }).catch(() => {});
  const root = await storage.getDirectoryHandle(ROOT_NAME, { create: true });
  for (const [path, bytes] of Object.entries(files)) {
    const parts = path.split('/');
    const name = parts.pop()!;
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await writable.write(bytes.slice());
    await writable.close();
  }
  return root;
}

afterEach(async () => {
  const storage = await navigator.storage.getDirectory();
  await storage.removeEntry(ROOT_NAME, { recursive: true }).catch(() => {});
});

describe('plan-786 folder index worker', () => {
  it('walks a real folder handle in the worker and hashes like revisionOfBytes', async () => {
    const big = new Uint8Array(9 * 1024 * 1024 + 7);   // two hash chunks
    for (let i = 0; i < big.length; i += 997) big[i] = i % 253;
    const small = new Uint8Array([1, 2, 3, 4, 5]);
    const root = await opfsProject({
      'a.glb': small,
      'sub/big.glb': big,
      '.pipeline/skip.glb': small,
      'readme.txt': small,
    });

    const session = await openFolderIndex(root, []);
    expect(session, 'the worker path must start for a real handle').not.toBeNull();
    try {
      expect(session!.incomplete).toBe(false);
      expect(session!.stats.map(s => s.path)).toEqual(['a.glb', 'sub/big.glb']);
      expect(projectIndexStatus().files).toBe(2);

      const hashed: HashedFile[] = [];
      const outcome = await session!.hash(['sub/big.glb', 'a.glb', 'missing.glb'], f => hashed.push(f));
      expect(outcome).toBe('done');
      const byPath = new Map(hashed.map(f => [f.path, f.sha256] as const));
      expect(byPath.get('a.glb')).toBe(await revisionOfBytes(small));
      expect(byPath.get('sub/big.glb')).toBe(await revisionOfBytes(big));
      expect(byPath.has('missing.glb')).toBe(false);
      expect(projectIndexStatus().bytes).toBe(big.length + small.length);
    } finally {
      session?.dispose();
    }
  });
});
