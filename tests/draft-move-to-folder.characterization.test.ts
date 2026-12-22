// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { BrowserBackend } from '../src/core/project/backends/browser-backend';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { FakeDir, FailureInjector, asDirHandle } from './helpers/fake-fs-handles';
import { withTransferSession } from '../src/core/project/rv-document-transfer';
import { moveDocumentAcrossSources } from '../src/core/library/library-asset-ops';
import { fakeGlb } from './helpers/fake-document-project';
import { draftRowsOf } from '../src/core/drafts/drafts-verbs';
import type { RvProject } from '../src/core/project/rv-project-types';

it('keeps the target id and removes the browser source manifest row after reload', async () => {
  const id = `draft-characterization-${crypto.randomUUID()}`;
  const source = new BrowserBackend(id, { requestPersistence: false });
  const row = { id: 'doc_draft', name: 'Untitled', path: 'Drafts/Untitled.glb' };
  const project = { schemaVersion: 3, id, name: 'Browser project', documents: [row] } as RvProject;
  const dir = new FakeDir('target', new FailureInjector());
  dir.seedText('project.json', JSON.stringify({ schemaVersion: 3, id: 'folder', name: 'Folder', documents: [] }));
  const target = new FolderBackend(asDirHandle(dir), { writable: true, id: 'folder:characterization' });
  await source.activate();
  try {
    await source.writeDocument(row.path, fakeGlb(), { expectedRevision: 'create' });
    await source.writeManifest(project);
    const result = await withTransferSession({
      source: { label: 'Browser project', backend: source, isActiveProject: true },
      target: { label: 'Folder', backend: target, dir: asDirHandle(dir) },
    }, session => moveDocumentAcrossSources(session, row));
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error(JSON.stringify(result));
    expect(result.id).toBe(row.id);
    expect((await target.readManifest())?.documents?.map(doc => doc.id)).toContain(row.id);
    const reloaded = await new BrowserBackend(id, { requestPersistence: false }).readManifest();
    expect(reloaded).not.toBeNull();
    expect(reloaded!.documents?.map(doc => doc.id)).not.toContain(row.id);
    // The production helper only calls rows drafts for workspace-default.
    expect(draftRowsOf({ ...reloaded!, id: 'workspace-default' })).not.toContainEqual(row);
    expect(await source.readDocumentUrl(row.path)).toBeNull();
  } finally { await source.deactivate(); }
});
