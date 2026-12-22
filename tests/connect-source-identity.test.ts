// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — the source is part of a folder project's identity (§2.3, §2.9).
 *
 * Switching browser folder → CONNECT link, and between two CONNECT links with the same project id,
 * really opens the other source (file reads go to the other folder), asks for project-code consent
 * again (E12), and is never answered "already open". The restore target names the link; the shim
 * handle is never stored and no `rv-project/linked` row is written.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectStore, getProjectStore, parseLastProjectTarget, resetProjectStore } from '../src/core/project/project-store';
import { ModelPluginManager } from '../src/core/rv-model-plugin-manager';
import { projectRuntimeScriptOptions } from '../src/core/project/rv-project-runtime-script';
import type { RVViewer } from '../src/core/rv-viewer';
import { openProjectById, type OpenProjectDeps } from '../src/core/hmi/projects/open-project-by-id';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';
import { readLinkedProjects } from '../src/core/project/rv-project-linked';
import {
  answerProjectCodeConsent,
  pendingProjectCodeConsent,
  projectCodeConsent,
  projectCodeConsentKey,
  registerProjectCodeConsentHost,
  setProjectCodeConsent,
  _resetProjectCodeConsentForTests,
} from '../src/core/project/rv-project-code-consent';

const PROJECT_ID = 'prj_same';

function projectFolder(name: string, body: string): FakeDir {
  const root = new FakeDir(name);
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: PROJECT_ID, name: 'Same', documents: [{ id: 'doc_a', path: 'a.glb', name: 'A' }],
  }));
  root.seedText('a.glb', body);
  return root;
}

let server: InMemoryConnectServer;
let store: ProjectStore;

beforeEach(() => {
  localStorage.clear();
  _resetProjectCodeConsentForTests();
  server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_b', projectId: PROJECT_ID, name: 'Same', root: projectFolder('B', 'connect-b'), canonicalPathKey: 'hash-b' });
  server.addFolder({ id: 'lpf_c', projectId: PROJECT_ID, name: 'Same', root: projectFolder('C', 'connect-c'), canonicalPathKey: 'hash-c' });
  _setConnectFolderClientForTests(clientFor(server));
  store = new ProjectStore();
});

afterEach(async () => {
  await store.closeProject();
  _setConnectFolderClientForTests(null);
  localStorage.clear();
});

function deps(): OpenProjectDeps {
  return {
    currentProject: () => {
      const s = store.getSnapshot();
      return s.project ? { id: s.project.id, backend: s.backendKind, sourceKey: s.sourceKey ?? null } : null;
    },
    isLinked: () => false,
    resolveLinkedOpen: async () => ({ kind: 'missing' }),
    store,
  };
}

async function readA(): Promise<string> {
  const record = await store.getBackend()!.readDocument('a.glb');
  return new TextDecoder().decode(record!.bytes);
}

function consentKey(): string {
  const identity = store.getCodeConsentIdentity()!;
  return projectCodeConsentKey(identity.projectId, identity.sourceOrigin);
}

describe('source identity of folder projects', () => {
  it('browser folder → CONNECT → another CONNECT link with the same id: each open reads its own folder', async () => {
    expect(await store.openProjectFolder(asDirHandle(projectFolder('A', 'browser-a')), { skipPermissionRequest: true })).toBe(true);
    expect(await readA()).toBe('browser-a');
    expect(store.getSnapshot().sourceKey).toBeUndefined();

    expect(await openProjectById({ projectId: PROJECT_ID, backend: 'folder', connectFolderId: 'lpf_b' }, deps())).toBe('opened');
    expect(store.getSourceKey()).toBe('connect:lpf_b');
    expect(await readA()).toBe('connect-b');

    expect(await openProjectById({ projectId: PROJECT_ID, backend: 'folder', connectFolderId: 'lpf_c' }, deps())).toBe('opened');
    expect(store.getSourceKey()).toBe('connect:lpf_c');
    expect(await readA()).toBe('connect-c');

    expect(await openProjectById({ projectId: PROJECT_ID, backend: 'folder', connectFolderId: 'lpf_c' }, deps())).toBe('already-open');
  });

  it('without a ready CONNECT row, a browser target still opens its browser folder', async () => {
    await store.openConnectFolder('lpf_b');
    const browserRow = { projectId: PROJECT_ID, backend: 'folder' as const, browserFolder: true };
    const result = await openProjectById(browserRow, {
      ...deps(),
      isLinked: () => true,
      resolveLinkedOpen: async () => ({ kind: 'ready', dir: asDirHandle(projectFolder('A', 'browser-a')) }),
    });
    expect(result).toBe('opened');
    expect(await readA()).toBe('browser-a');
  });

  it('project-code consent is bound to id AND canonical path: another folder with the same id asks again (E12)', async () => {
    await store.openConnectFolder('lpf_b');
    const keyB = consentKey();
    setProjectCodeConsent(keyB, true);
    expect(projectCodeConsent(keyB)).toBe('granted');

    await store.openConnectFolder('lpf_c');
    const keyC = consentKey();
    expect(keyC).not.toBe(keyB);
    expect(projectCodeConsent(keyC)).toBeNull();

    await store.openProjectFolder(asDirHandle(projectFolder('A', 'browser-a')), { skipPermissionRequest: true });
    expect(projectCodeConsent(consentKey())).toBeNull();
  });

  it('through the REAL loader entry (the app\'s ModelPluginManager wiring): B granted runs, C with the same id asks again and stays off (E12)', async () => {
    // The project code of each folder marks which folder ran.
    for (const [id, folderName] of [['lpf_b', 'B'], ['lpf_c', 'C']] as const) {
      const plugins = server.folders.get(id)!.root.seedDir('plugins');
      plugins.seedText('index.ts', 'export {}');
      plugins.seedText('index.js', `globalThis.__rvConsentProbe = ${JSON.stringify(folderName)};
        export function registerModelPlugins() {} export function unregisterModelPlugins() {}`);
    }
    resetProjectStore();
    const app = getProjectStore();
    const globals = globalThis as unknown as Record<string, unknown>;
    globals.__rvConsentProbe = undefined;
    // Exactly the options the boot passes (boot-core-plugins.ts), with a fixed binding.
    const manager = new ModelPluginManager({
      importers: {},
      scriptRefProvider: () => 'plugins/index.ts',
      projectFolderProvider: () => 'same',
      ...projectRuntimeScriptOptions(),
    });
    const viewer = {
      pendingModelUrl: null, projectAssetsPath: import.meta.env.BASE_URL,
      withDefaultOrigin: (_origin: string, fn: () => void) => fn(),
    } as unknown as RVViewer;
    const unregister = registerProjectCodeConsentHost();
    try {
      expect(await app.openConnectFolder('lpf_b')).toBe(true);
      const loadB = manager.onModelLoading('a.glb', viewer);
      await vi.waitFor(() => expect(pendingProjectCodeConsent()).not.toBeNull());
      expect(globals.__rvConsentProbe).toBeUndefined();
      answerProjectCodeConsent(true);
      await loadB;
      expect(globals.__rvConsentProbe).toBe('B');

      expect(await app.openConnectFolder('lpf_c')).toBe(true);
      const loadC = manager.onModelLoading('a.glb', viewer);
      await vi.waitFor(() => expect(pendingProjectCodeConsent()).not.toBeNull());
      answerProjectCodeConsent(false);
      await loadC;
      expect(globals.__rvConsentProbe).toBe('B');
    } finally {
      unregister();
      globals.__rvConsentProbe = undefined;
      await app.closeProject();
    }
  });

  it('a browser grant for the project id does not carry over to a CONNECT folder', async () => {
    await store.openProjectFolder(asDirHandle(projectFolder('A', 'browser-a')), { skipPermissionRequest: true });
    setProjectCodeConsent(consentKey(), true);
    await store.openConnectFolder('lpf_b');
    expect(projectCodeConsent(consentKey())).toBeNull();
  });

  it('opening a CONNECT folder writes no rv-project/linked row and remembers the link id for the restore', async () => {
    expect(await store.openConnectFolder('lpf_b')).toBe(true);
    expect(readLinkedProjects().some(l => l.id === PROJECT_ID)).toBe(false);
    const target = parseLastProjectTarget(localStorage.getItem('rv-project/last'));
    expect(target).toEqual({ backend: 'folder', projectId: PROJECT_ID, connectFolderId: 'lpf_b' });
  });

  it('restoreLastProject leaves a CONNECT target to the after-boot restore (rework 2)', async () => {
    localStorage.setItem('rv-project/last', JSON.stringify({ backend: 'folder', projectId: PROJECT_ID, connectFolderId: 'lpf_c' }));
    const fresh = new ProjectStore();
    expect(await fresh.restoreLastProject()).toBe(false);
    expect(fresh.getProject()).toBeNull();
    expect(server.log).toEqual([]);
  });

  it('an unknown connectFolderId value parses; an old target reads exactly as before', () => {
    expect(parseLastProjectTarget('prj_x')).toEqual({ backend: 'folder', projectId: 'prj_x' });
    expect(parseLastProjectTarget('{"backend":"folder","projectId":"p","connectFolderId":7}'))
      .toEqual({ backend: 'folder', projectId: 'p' });
  });

  it('a link CONNECT no longer lists explains the refusal and keeps the open project’s warnings', async () => {
    const dir = projectFolder('A', 'browser-a');
    dir.permissions.readwrite = 'denied';
    const handle = asDirHandle(dir);
    expect(await store.openProjectFolder(handle)).toBe(true);
    const warnings = store.getSnapshot().warnings;
    expect(warnings).toContain('Write access was declined — the project opens read-only.');

    expect(await store.openConnectFolder('lpf_gone')).toBe(false);
    expect(store.getSnapshot().warnings.join(' ')).toMatch(/CONNECT does not list/);
    expect(store.getProject()?.id).toBe(PROJECT_ID);
    await store.acceptConfirmedProjectMetadata(store.getProject()!, handle);
    expect(store.getSnapshot().warnings).toEqual(warnings);
  });
});
