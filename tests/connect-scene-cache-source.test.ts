// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — R2-5: the source key reaches the scene cache's origin, its
 * reconciliation and the draft scope. With a filled cache and DIFFERENT bytes under the SAME ids,
 * switching from a browser folder to a CONNECT folder reads the new source instead of serving the
 * cached body of the old one.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';
import { readSceneOwner } from '../src/core/project/rv-scene-owner';
import { getDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';

const PROJECT_ID = 'prj_same';
const enc = (s: string) => new TextEncoder().encode(s);

function projectFolder(name: string, body: string): FakeDir {
  const root = new FakeDir(name);
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: PROJECT_ID, name: 'Same', activeSceneId: 'doc_x',
    documents: [{ id: 'doc_x', path: 'x.glb', name: 'X' }],
  }));
  root.seedBytes('x.glb', enc(body));
  return root;
}

let store: ProjectStore;

beforeEach(() => {
  localStorage.clear();
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_b', projectId: PROJECT_ID, name: 'Same', root: projectFolder('B', 'bytes from CONNECT') });
  _setConnectFolderClientForTests(clientFor(server));
  store = new ProjectStore();
});

afterEach(async () => {
  await store.closeProject();
  _setConnectFolderClientForTests(null);
  localStorage.clear();
});

describe('scene cache and draft scope follow the source (R2-5)', () => {
  it('a body cached from the browser folder is not served for the CONNECT folder with the same ids', async () => {
    await store.openProjectFolder(asDirHandle(projectFolder('A', 'bytes from the browser folder')), { skipPermissionRequest: true });
    expect(await store.hydrateScene('doc_x')).toBe(true);
    expect(readSceneOwner('doc_x')?.cachedFrom).toBe(PROJECT_ID);
    expect(getDraftScope()).toBe(PROJECT_ID);

    expect(await store.openConnectFolder('lpf_b')).toBe(true);
    expect(getDraftScope()).toBe(`${PROJECT_ID}@connect:lpf_b`);
    expect(await store.hydrateScene('doc_x')).toBe(true);
    const owner = readSceneOwner('doc_x');
    expect(owner?.cachedFrom).toBe(`${PROJECT_ID}@connect:lpf_b`);
    expect(owner?.cachedRevision).toBe(await revisionOfBytes(enc('bytes from CONNECT')));
    expect(owner?.projectIds).toEqual(expect.arrayContaining([PROJECT_ID, `${PROJECT_ID}@connect:lpf_b`]));
  });

  it('back to the browser folder: the CONNECT body is foreign there too', async () => {
    await store.openConnectFolder('lpf_b');
    await store.hydrateScene('doc_x');
    await store.openProjectFolder(asDirHandle(projectFolder('A', 'bytes from the browser folder')), { skipPermissionRequest: true });
    await store.hydrateScene('doc_x');
    expect(readSceneOwner('doc_x')?.cachedRevision).toBe(await revisionOfBytes(enc('bytes from the browser folder')));
    expect(getDraftScope()).toBe(PROJECT_ID);
  });
});

// ─── B3 (rework 1): "keep cached version" survives the active-scene hydration ──

describe('keep cached version on a CONNECT project (B3)', () => {
  it('the retained scene is stamped with the source-qualified owner and survives _seedSceneMetas()', async () => {
    const OLD = '2025-01-01T10:00:00.000Z';
    const NEW = '2025-06-01T10:00:00.000Z';
    const local = {
      id: 'scn_k', name: 'Local edit', createdAt: OLD, modifiedAt: NEW, schemaVersion: 3,
      base: { kind: 'empty' }, edits: { ops: [], settings: { catalogUrls: [], gridSizeMm: 500 } },
    };
    localStorage.setItem('rv-scenes/scn_k', JSON.stringify(local));
    const root = new FakeDir('K');
    root.seedText('project.json', JSON.stringify({
      schemaVersion: 2, id: 'prj_keep', name: 'Keep', activeSceneId: 'scn_k',
      documents: [{ id: 'scn_k', name: 'Folder version', path: 'scenes/scn_k.scene.glb', modifiedAt: OLD }],
    }));
    root.seedDir('scenes').seedBytes('scn_k.scene.glb', enc('folder bytes'));
    const server = new InMemoryConnectServer();
    server.addFolder({ id: 'lpf_k', projectId: 'prj_keep', name: 'Keep', root });
    _setConnectFolderClientForTests(clientFor(server));
    let prompted = 0;
    store.setConflictPrompt(items => { prompted++; return Object.fromEntries(items.map(i => [i.id, 'keep-cache' as const])); });

    expect(await store.openConnectFolder('lpf_k')).toBe(true);
    expect(prompted).toBe(1);

    expect(readSceneOwner('scn_k')?.cachedFrom).toBe('prj_keep@connect:lpf_k');
    expect(JSON.parse(localStorage.getItem('rv-scenes/scn_k')!).name).toBe('Local edit');
  });
});
