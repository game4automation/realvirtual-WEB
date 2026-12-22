// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-786 — opening a REAL folder (OPFS handle) goes through the index
 * worker: new files get rows with their digest, a moved file keeps its id
 * (documents-projects rule 4), a changed file never keeps a stale hash, an
 * unchanged project is not written, and document revisions match their bytes.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { projectIndexStatus } from '../src/core/project/rv-project-index-status';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearAllSceneOwners } from '../src/core/project/rv-scene-owner';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';

const ROOT_NAME = 'plan786-store-test';

async function rootDir(): Promise<FileSystemDirectoryHandle> {
  const storage = await navigator.storage.getDirectory();
  return storage.getDirectoryHandle(ROOT_NAME, { create: true });
}

async function writeAt(path: string, data: Uint8Array | string): Promise<void> {
  const parts = path.split('/');
  const name = parts.pop()!;
  let dir = await rootDir();
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
  const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await writable.write(typeof data === 'string' ? data : data.slice());
  await writable.close();
}

async function readManifest(): Promise<{ text: string; rows: RvDocumentEntry[] }> {
  const file = await (await (await rootDir()).getFileHandle('project.json')).getFile();
  const text = await file.text();
  return { text, rows: ((JSON.parse(text) as RvProject).documents ?? []) as RvDocumentEntry[] };
}

function manifest(documents: Partial<RvDocumentEntry>[] = []): string {
  return JSON.stringify({ schemaVersion: 3, id: 'prj_786', name: 'Index fixture', documents });
}

function bytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) % 256;
  return out;
}

async function open(): Promise<ProjectStore> {
  const store = new ProjectStore();
  expect(await store.openProjectFolder(await rootDir(), { skipPermissionRequest: true })).toBe(true);
  return store;
}

async function resetAll(): Promise<void> {
  localStorage.clear();
  clearAllScenes();
  clearAllSceneOwners();
  setDraftScope(null);
  resetProjectStore();
  await clearAllBlobs();
  const storage = await navigator.storage.getDirectory();
  await storage.removeEntry(ROOT_NAME, { recursive: true }).catch(() => {});
}

describe('plan-786 open through the folder index', () => {
  let store: ProjectStore | null = null;
  beforeEach(resetAll);
  afterEach(async () => { await store?.closeProject(); store = null; await resetAll(); });

  it('registers new files with their digest, through the worker', async () => {
    const a = bytes(1000, 1);
    const b = bytes(2000, 2);
    await writeAt('project.json', manifest());
    await writeAt('a.glb', a);
    await writeAt('sub/b.glb', b);
    await writeAt('.pipeline/ignored.glb', a);

    store = await open();
    expect(projectIndexStatus().state).toBe('done');
    const { rows } = await readManifest();
    const byPath = new Map(rows.map(r => [r.path, r] as const));
    expect([...byPath.keys()].sort()).toEqual(['a.glb', 'sub/b.glb']);
    expect(byPath.get('a.glb')!.sha256).toBe(await revisionOfBytes(a));
    expect(byPath.get('sub/b.glb')!.sha256).toBe(await revisionOfBytes(b));
    expect(byPath.get('sub/b.glb')!.sizeBytes).toBe(2000);
  });

  it('keeps the id of a moved file and never leaves a stale hash on a changed one', async () => {
    const moved = bytes(1500, 3);
    const before = bytes(700, 4);
    const after = bytes(800, 5);
    await writeAt('project.json', manifest([
      { id: 'doc_moved', path: 'old/part.glb', name: 'part', sizeBytes: moved.length, mtimeMs: 1, sha256: await revisionOfBytes(moved) },
      { id: 'doc_edit', path: 'edit.glb', name: 'edit', sizeBytes: before.length, mtimeMs: 1, sha256: await revisionOfBytes(before) },
    ]));
    await writeAt('new/part.glb', moved);
    await writeAt('edit.glb', after);

    store = await open();
    const { rows } = await readManifest();
    const movedRow = rows.find(r => r.id === 'doc_moved')!;
    expect(movedRow.path).toBe('new/part.glb');
    const edited = rows.find(r => r.id === 'doc_edit')!;
    expect(edited.sizeBytes).toBe(after.length);
    expect(edited.sha256).toBe(await revisionOfBytes(after));
  });

  it('writes nothing when nothing changed, and derives the revision from document bytes', async () => {
    const a = bytes(1200, 6);
    await writeAt('project.json', manifest());
    await writeAt('a.glb', a);
    store = await open();
    const first = (await readManifest()).text;
    await store.closeProject();

    store = await open();
    expect((await readManifest()).text).toBe(first);
    const record = await store.getBackend()!.readDocument('a.glb');
    expect(record?.revision).toBe(await revisionOfBytes(a));
  });
});
