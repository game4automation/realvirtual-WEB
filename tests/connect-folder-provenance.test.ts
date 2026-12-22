// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { fakeGlb } from './helpers/fake-document-project';
import { getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';
import { connectFolderOf } from '../src/core/engine/rv-local-filesystem';
import { isIntegrationBase } from '../src/core/engine/rv-integration-base-origin';
import { SceneStore } from '../src/core/hmi/scene/scene-store';

let handle: TestViewerHandle | undefined;
let scenes: SceneStore | undefined;
beforeEach(() => { localStorage.clear(); resetProjectStore(); });
afterEach(async () => {
  scenes?.dispose(); scenes = undefined;
  handle?.dispose(); handle = undefined;
  await getProjectStore().closeProject();
  resetProjectStore(); _setConnectFolderClientForTests(null);
});

async function recordEditorReturn(store: SceneStore) {
  const sw = await store.baseSwitch();
  const handover = store.beginProjectionHandover();
  expect(handover).not.toBeNull();
  const authored = fakeGlb('Edited').slice().buffer;
  expect(await handover!.returnAuthored!(authored)).toBeNull();
  handover!.release();
  const marker = store.document.ops.at(-1)!;
  expect(marker.kind).toBe('editorReturn');
  expect(await sw.bytesOf(marker.id)).toBe(authored);
  expect.soft(isIntegrationBase(authored)).toBe(true);
  return authored;
}

describe('CONNECT folder document provenance', () => {
  async function openConnectDocument() {
    const root = new FakeDir('Provenance');
    root.seedText('project.json', JSON.stringify({
      schemaVersion: 2, id: 'prj_provenance', name: 'Provenance', kind: 'internal',
      documents: [{ id: 'doc_x', name: 'X', path: 'models/X.glb' }],
    }));
    root.seedDir('models').seedBytes('X.glb', fakeGlb('X'));
    const server = new InMemoryConnectServer();
    server.addFolder({ id: 'lpf_provenance', projectId: 'prj_provenance', name: 'Provenance', root });
    _setConnectFolderClientForTests(clientFor(server));
    const projects = getProjectStore();
    expect(await projects.openConnectFolder('lpf_provenance')).toBe(true);
    expect(projects.getBackend()?.kind).toBe('folder');
    expect(connectFolderOf((projects.getBackend() as { directory?: unknown }).directory)).toBeDefined();
    handle = await createTestViewer('webgl', { desRunner: false });
    scenes = new SceneStore(handle.viewer);
    await scenes.openDocument('doc_x', { updateUrl: false });
    return { handle, scenes };
  }

  it('keeps the local-read proof and document identity through open and reprojection', async () => {
    const { handle, scenes } = await openConnectDocument();
    expect(handle.viewer.modelProvenance.originClass).toBe('local-input');
    expect(handle.viewer.modelProvenance.trusted).toBe(true);
    expect(scenes.documentIdentity()).toMatchObject({ documentId: 'doc_x' });
    expect(scenes.isTransient()).toBe(false);

    await scenes.reprojectFromBaseBytes();
    expect(handle.viewer.modelProvenance.originClass).toBe('local-input');
    expect(handle.viewer.modelProvenance.trusted).toBe(true);
    expect(scenes.documentIdentity()).toMatchObject({ documentId: 'doc_x' });
  }, 30_000);

  it('keeps an owned document local after an editor return', async () => {
    const { handle, scenes } = await openConnectDocument();
    const bytes = await recordEditorReturn(scenes);
    await scenes.reprojectFromBaseBytes();
    expect.soft(handle.viewer.modelProvenance.originClass, 'first return').toBe('local-input');
    expect(scenes.isTransient()).toBe(false);
    expect(scenes.documentIdentity()).toMatchObject({ documentId: 'doc_x' });
    await scenes.reprojectFromBaseBytes({ bytes, ops: [] });
    expect(handle.viewer.modelProvenance.originClass).toBe('local-input');
    expect(handle.viewer.modelProvenance.trusted).toBe(true);
    expect(scenes.isTransient()).toBe(false);
    expect(scenes.documentIdentity()).toMatchObject({ documentId: 'doc_x' });
  }, 30_000);

  it('keeps a foreign workspace transient even with editor-return bytes', async () => {
    const { handle, scenes } = await openConnectDocument();
    const bytes = await recordEditorReturn(scenes);
    // A transient workspace cannot bind an editor. Replay the very same marker
    // after the owned workspace has used it for the first return.
    await scenes.reprojectFromBaseBytes();
    const url = URL.createObjectURL(new Blob([fakeGlb('Shared').slice()], { type: 'model/gltf-binary' }));
    try {
      await scenes.openModelUrl(url, 'Shared');
      expect(scenes.isTransient()).toBe(true);
      await scenes.reprojectFromBaseBytes({ bytes, ops: [] });
      expect(handle.viewer.modelProvenance.originClass).toBe('foreign-or-unknown');
      expect(handle.viewer.modelProvenance.trusted).toBe(false);
      expect(scenes.isTransient()).toBe(true);
      expect(scenes.documentIdentity()).toBeNull();
    } finally {
      URL.revokeObjectURL(url);
    }
  }, 30_000);
});
