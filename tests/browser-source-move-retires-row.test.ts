// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
//
// "Move to…" out of the browser project (no project.json file) must take the
// source row with it: documents-projects rule 2 (a row without bytes is a card
// the user cannot open) and rule 4 (a move keeps the id, so the id must not stay
// behind in the source). Repro from plan-2715 (draft-move-to-folder
// characterization), expectation inverted.
import { expect, it } from 'vitest';
import { BrowserBackend } from '../src/core/project/backends/browser-backend';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { FakeDir, FailureInjector, asDirHandle } from './helpers/fake-fs-handles';
import { withTransferSession } from '../src/core/project/rv-document-transfer';
import { moveDocumentAcrossSources } from '../src/core/library/library-asset-ops';
import { fakeGlb } from './helpers/fake-document-project';
import type { RvProject } from '../src/core/project/rv-project-types';

function folderTarget() {
  const dir = new FakeDir('target', new FailureInjector());
  dir.seedText('project.json', JSON.stringify({ schemaVersion: 3, id: 'folder', name: 'Folder', documents: [] }));
  return { dir, backend: new FolderBackend(asDirHandle(dir), { writable: true, id: 'folder:move-test' }) };
}

it('a move out of the browser project removes the source row and keeps the id in the target', async () => {
  const id = `browser-move-${crypto.randomUUID()}`;
  const source = new BrowserBackend(id, { requestPersistence: false });
  const row = { id: 'doc_draft', name: 'Untitled', path: 'Drafts/Untitled.glb' };
  const other = { id: 'doc_keep', name: 'Keep', path: 'Keep.glb', custom: 'survives' };
  const project = { schemaVersion: 3, id, name: 'Browser project', documents: [row, other], extra: 1 } as unknown as RvProject;
  const target = folderTarget();
  await source.activate();
  try {
    await source.writeDocument(row.path, fakeGlb(), { expectedRevision: 'create' });
    await source.writeDocument(other.path, fakeGlb('keep'), { expectedRevision: 'create' });
    await source.writeManifest(project);
    const result = await withTransferSession({
      source: { label: 'Browser project', backend: source, isActiveProject: true },
      target: { label: 'Folder', backend: target.backend, dir: asDirHandle(target.dir) },
    }, session => moveDocumentAcrossSources(session, row));
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result));
    expect(result.warning).toBeUndefined();
    expect(result.id).toBe(row.id);
    expect((await target.backend.readManifest())?.documents?.map(doc => doc.id)).toContain(row.id);
    expect(await source.readDocumentUrl(row.path)).toBeNull();

    const reloaded = await new BrowserBackend(id, { requestPersistence: false }).readManifest();
    expect(reloaded?.documents?.map(doc => doc.id)).toEqual([other.id]);
    // Unknown fields survive the write (rule 5).
    expect(reloaded?.documents?.[0]).toMatchObject({ custom: 'survives' });
    expect((reloaded as unknown as { extra?: number }).extra).toBe(1);
  } finally { await source.deactivate(); }
});

