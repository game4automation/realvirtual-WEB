// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { glbWithSceneExtras, seedBlob } from './helpers/glb-scene-extras';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { ProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';
import { discoverDeclaredScriptRefs } from '../src/core/rv-model-plugin-manager';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearAllSceneOwners } from '../src/core/project/rv-scene-owner';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';
import type { RvProject } from '../src/core/project/rv-project-types';

vi.mock('../src/core/rv-model-plugin-manager', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/rv-model-plugin-manager')>(),
  discoverDeclaredScriptRefs: vi.fn(async () => []),
}));

let store: ProjectStore;
beforeEach(async () => {
  localStorage.clear(); clearAllScenes(); clearAllSceneOwners(); setDraftScope(null); resetProjectStore();
  await clearAllBlobs();
  vi.mocked(discoverDeclaredScriptRefs).mockResolvedValue([]);
  store = new ProjectStore();
});
afterEach(async () => {
  await store.closeProject();
  _setConnectFolderClientForTests(null);
  vi.restoreAllMocks(); localStorage.clear();
});

describe.each(['browser', 'CONNECT'] as const)('plan-2551 migration boundary: %s', kind => {
  it.each(['none', 'script', 'handoff', 'both'] as const)('%s pending: only the existing named writes, then a zero-write reopen', async pending => {
    const root = new FakeDir('migration-fixture');
    const blob = glbWithSceneExtras({}, 128, 11_000);
    await seedBlob(root, 'part.glb', blob);
    const base: RvProject = { schemaVersion: 2, id: 'migration', name: 'Synthetic migrations', kind: 'internal',
      documents: [{ id: 'd', path: 'part.glb', name: 'Part' }] };
    if (pending === 'handoff') base['rv-project/script-ref-migration'] = { at: 'done', assigned: 0, assignedIds: [], caseMismatches: [] };
    if (pending === 'script' || pending === 'both') {
      vi.mocked(discoverDeclaredScriptRefs).mockResolvedValue([{ scriptRef: 'plugins/index.ts', models: ['part'] }]);
    }
    const handoff = JSON.stringify({ bindings: [{ Model: 'part.glb', ConnectRef: 'connect/part.connect.json' }] });
    if (pending === 'handoff' || pending === 'both') root.seedDir('connect').seedText('migration-bindings.json', handoff);
    root.seedText('project.json', JSON.stringify(base));
    root.seedText('project.json.bak', 'previous backup');
    const original = await root.readText('project.json');
    const server = new InMemoryConnectServer();
    server.addFolder({ id: 'migrations', projectId: base.id, name: 'Fixture', root,
      canonicalPathKey: `migration-${crypto.randomUUID()}` });
    server.setLastModified(blob, 11_000);
    _setConnectFolderClientForTests(clientFor(server));
    const mutations = vi.spyOn(root.failures, 'check');
    // The reason identifies the actual existing migration; the index has no cache-only reason.
    const commit = vi.spyOn(store as unknown as { _commitManifest(reason: string, ...args: unknown[]): Promise<unknown> }, '_commitManifest');
    const open = () => kind === 'CONNECT' ? store.openConnectFolder('migrations')
      : store.openProjectFolder(asDirHandle(root), { skipPermissionRequest: true });
    expect(await open()).toBe(true);
    const expected = pending === 'none' ? [] : pending === 'both' ? ['migrate scriptRefs', 'adopt CONNECT handoff']
      : [pending === 'script' ? 'migrate scriptRefs' : 'adopt CONNECT handoff'];
    expect(commit.mock.calls.map(([reason]) => reason)).toEqual(expected);
    expect(mutations.mock.calls.filter(([point, name]) => point === 'write' && name === 'project.json')).toHaveLength(expected.length);
    const saved = JSON.parse((await root.readText('project.json'))!) as RvProject;
    if (pending === 'none') {
      expect(await root.readText('project.json')).toBe(original);
      expect(await root.readText('project.json.bak')).toBe('previous backup');
      expect(saved).not.toHaveProperty('rv-project/library-project-migration');
    } else {
      expect(saved.documents![0]!.sha256).toMatch(/^[a-f0-9]{64}$/);
      if (pending === 'script' || pending === 'both') expect(saved.documents![0]!.scriptRef).toBe('plugins/index.ts');
      if (pending === 'handoff' || pending === 'both') expect(saved.documents![0]!.connectRef).toBe('connect/part.connect.json');
    }
    if (pending === 'handoff' || pending === 'both') expect(await root.readTextAt('connect', 'migration-bindings.json')).toBe(handoff);
    await store.closeProject(); commit.mockClear(); mutations.mockClear(); server.log.length = 0;
    const beforeReopen = await root.readText('project.json');
    const backup = await root.readText('project.json.bak');
    expect(await open()).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    expect(await root.readText('project.json')).toBe(beforeReopen);
    expect(await root.readText('project.json.bak')).toBe(backup);
    expect(mutations.mock.calls.filter(([point]) => point === 'write')).toEqual([]);
    if (kind === 'CONNECT') expect(server.requests('PUT')).toEqual([]);
  });
});
