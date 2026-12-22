// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { getProjectStore } from '../src/core/project/project-store';
import { createDocument, duplicateDocument } from '../src/core/project/rv-document-ops';
import { stableDocumentId } from '../src/core/project/rv-project-documents';
import { migrateProjectDocuments } from '../src/core/project/rv-project-documents-migration';
import type { RvProject } from '../src/core/project/rv-project-types';
import { persistImportedGlb, _resetImportedGlbUrlsForTests } from '../src/core/import/rv-import-persistence';
import { editorCopy } from './helpers/editor-copy';
import { fakeGlb, installFakeDocumentProject } from './helpers/fake-document-project';

vi.mock('../src/core/editor/rv-asset-glb-export', () => ({
  exportAssetGlb: async () => fakeGlb('copy').buffer,
}));

it.each(['builtinModel', 'providerAsset'] as const)(
  'Save into project as registers a fresh qualified ID for a %s in each project', async kind => {
    const ids = new Set<string>();
    for (const id of ['prj_first', 'prj_second']) {
      const project = installFakeDocumentProject({ id });
      try {
        const editor = editorCopy(kind === 'builtinModel'
          ? { kind, url: '/models/Alpha.glb', name: 'Alpha' }
          : { kind, providerId: 'cloud', sourceId: 'parts', assetId: 'alpha', label: 'Alpha' });
        const scan = vi.spyOn(getProjectStore(), 'rescanDocuments').mockResolvedValue(undefined);
        const result = await editor.save().finally(() => scan.mockRestore());
        expect(result).toMatchObject({ kind: 'saved', copied: true, relPath: 'models/Beta.glb' });
        const rows = await project.backend.listDocuments();
        expect(rows).toMatchObject([{ path: 'models/Beta.glb', name: 'Beta' }]);
        const row = rows[0]!;
        expect(row.id).not.toBe(stableDocumentId(row.path));
        expect(editor.doc.base).toEqual({ kind: 'document', documentId: row.id, projectId: id, path: row.path, name: row.name });
        ids.add(row.id);
      } finally { project.restore(); }
    }
    expect(ids.size).toBe(2);
  },
);

it('does not adopt a competing row at the new copy path', async () => {
  const project = installFakeDocumentProject();
  try {
    const store = getProjectStore();
    const editor = editorCopy({ kind: 'builtinModel', url: '/Alpha.glb', name: 'Alpha' });
    const write = project.backend.writeDocument.bind(project.backend);
    vi.spyOn(project.backend, 'writeDocument').mockImplementation(async (...args) => {
      const result = await write(...args);
      await store.applyManifestDelta(current => ({
        ...current, documents: [{ id: 'competing', name: 'Beta', path: 'models/Beta.glb' }],
      }));
      return result;
    });
    expect(await editor.save()).toMatchObject({ kind: 'error' });
    expect(editor.doc.markSaved).not.toHaveBeenCalled();
    expect((await project.backend.listDocuments())[0]?.id).toBe('competing');
  } finally { project.restore(); }
});

it('Untitled, Untitled 2, Untitled 3 and their copies have disjoint IDs across projects', async () => {
  const ids = new Set<string>();
  for (const id of ['prj_first', 'prj_second']) {
    const project = installFakeDocumentProject({ id });
    try {
      const store = getProjectStore();
      const first = await createDocument(store, 'Untitled');
      await createDocument(store, 'Untitled');
      await createDocument(store, 'Untitled');
      await duplicateDocument(store, first.documentId);
      const rows = await project.backend.listDocuments();
      expect(rows.map(row => row.name)).toEqual(['Untitled', 'Untitled 2', 'Untitled 3', 'Untitled copy']);
      expect(rows[3]!.copiedFrom).toBe(first.documentId);
      for (const row of rows) {
        expect(row.id).not.toBe(stableDocumentId(row.path));
        ids.add(row.id);
      }
    } finally { project.restore(); }
  }
  expect(ids.size).toBe(8);
});

it('each read of an ID-less legacy entry still derives the same path ID', async () => {
  const legacy = JSON.stringify({ schemaVersion: 1, id: 'prj_old', name: 'Old', models: [{ path: 'Untitled.glb' }] });
  for (let read = 0; read < 2; read++) {
    const migrated = await migrateProjectDocuments(JSON.parse(legacy) as RvProject);
    expect(migrated.project.documents?.[0]?.id).toBe(stableDocumentId('Untitled.glb'));
  }
});

it('imports register independent document IDs before the next scan', async () => {
  const ids = new Set<string>();
  for (const id of ['prj_first', 'prj_second']) {
    const project = installFakeDocumentProject({ id });
    try {
      const path = 'library/imports/Part.glb';
      vi.spyOn(project.backend, 'readDocumentUrl').mockImplementation(async () =>
        project.files.has(path) ? { url: 'blob:part', release() {} } : null);
      const imported = await persistImportedGlb('Part', new Blob([fakeGlb() as BlobPart]));
      expect(imported.persisted).toBe(true);
      const rows = await project.backend.listDocuments();
      expect(rows).toMatchObject([{ path, name: 'Part' }]);
      expect(rows[0]!.id).not.toBe(stableDocumentId(path));
      ids.add(rows[0]!.id);
    } finally {
      _resetImportedGlbUrlsForTests();
      project.restore();
    }
  }
  expect(ids.size).toBe(2);
});
