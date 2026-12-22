// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { getProjectStore, resetProjectStore, type ProjectSnapshot, type ProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { LIBRARY_PROJECT_MIGRATION_MARKER, type RvProject } from '../src/core/project/rv-project-types';
import { LIBRARY_PROJECT_MIGRATION_MARKER_KEY } from '../src/core/project/rv-library-trim-core.mjs';

const MANIFEST = 'project.json';

async function readDisk(dir: FakeDir): Promise<RvProject> {
  const file = await (await dir.getFileHandle(MANIFEST)).getFile();
  return JSON.parse(await file.text()) as RvProject;
}

async function harness(manifest: RvProject, opts: { writable?: boolean } = {}): Promise<{ store: ProjectStore; dir: FakeDir }> {
  resetProjectStore();
  const store = getProjectStore();
  const dir = new FakeDir('plant');
  const backend = { kind: 'folder', id: 'fake', writable: opts.writable !== false, writeManifest: undefined } as unknown as ProjectBackend;
  const internals = store as unknown as {
    _backend: unknown; _dir: unknown; _project: RvProject | null; _snapshot: ProjectSnapshot; _userDocuments: unknown[];
  };
  internals._backend = backend;
  internals._dir = asDirHandle(dir);
  const handle = await dir.getFileHandle(MANIFEST, { create: true });
  const w = await handle.createWritable();
  await w.write(JSON.stringify(manifest, null, 2));
  await w.close();
  internals._project = manifest;
  internals._userDocuments = [];
  internals._snapshot = { ...store.getSnapshot(), project: manifest, documents: [], writable: opts.writable !== false, backendKind: 'folder' } as unknown as ProjectSnapshot;
  return { store, dir };
}

describe('demo manifests stay self-contained on their first write', () => {
  afterEach(() => { resetProjectStore(); });

  // The deploy guard reads the marker key from the shared .mjs module; the eager
  // rv-project-types.ts keeps its own literal so the shared module stays lazy.
  it('the eager marker literal equals the shared deploy-guard key', () => {
    expect(LIBRARY_PROJECT_MIGRATION_MARKER).toBe(LIBRARY_PROJECT_MIGRATION_MARKER_KEY);
  });

  it.each([
    { kind: 'demo', migrated: false },
    { kind: 'library', migrated: false },
    { kind: 'internal', distribution: { demo: true }, migrated: false },
    { kind: 'internal', migrated: true },
  ])('writes $kind (published demo: $distribution) with migration=$migrated', async ({ migrated, ...extra }) => {
    const manifest = {
      schemaVersion: 2, id: 'prj_demo_test', name: 'Sample', canonicalName: 'sample', documents: [], ...extra,
    } as RvProject;
    const { store, dir } = await harness(manifest);
    await store.applyManifestDelta((current) => ({ ...current, description: 'touched' } as RvProject));
    const written = await readDisk(dir);
    expect(written.description).toBe('touched');
    if (migrated) {
      expect(written).toHaveProperty('libraries');
      expect(written).toHaveProperty(LIBRARY_PROJECT_MIGRATION_MARKER);
    } else {
      expect(written).not.toHaveProperty('libraries');
      expect(written).not.toHaveProperty(LIBRARY_PROJECT_MIGRATION_MARKER);
    }
  });
});
