// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — E15: the five raw writers refuse on a CONNECT folder with a named
 * message, change no file and leave no partial state.
 *
 *  - ZIP import (`importProject`): entries, manifest and Git templates — three write sites, one
 *    refusal at the entry, before the first of them;
 *  - Git templates of "create project" (`createProjectFromScenes`);
 *  - library pack (`packProjectWithLibraries`), CONNECT as target and as source.
 */

import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
import { importProject } from '../src/core/project/rv-project-transport';
import { createProjectFromScenes } from '../src/core/project/rv-project-create';
import { packProjectWithLibraries } from '../src/core/project/rv-library-pack';

function served(seed?: (root: FakeDir) => void) {
  const root = new FakeDir('Target');
  seed?.(root);
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_t', projectId: 'p', name: 'Target', root });
  return { root, server, dir: connectHandleFor(server, 'lpf_t') };
}

function mutations(server: InMemoryConnectServer) {
  return server.log.filter(e => e.method !== 'GET' && e.method !== 'HEAD');
}

async function archive(): Promise<Blob> {
  const zip = new JSZip();
  zip.file('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_zip', name: 'Zipped', documents: [] }));
  zip.file('models/a.glb', 'glb');
  zip.file('.gitignore', 'node_modules');
  return zip.generateAsync({ type: 'blob' });
}

describe('raw writers on a CONNECT folder (E15)', () => {
  it('ZIP import refuses before writing entries, manifest or Git templates', async () => {
    const { root, server, dir } = served();
    const result = await importProject(await archive(), dir);
    expect(result.kind).toBe('error');
    expect((result as { message: string }).message).toMatch(/^Importing a project archive is not available for a project opened through CONNECT\. Nothing was changed\./);
    expect(mutations(server)).toEqual([]);
    expect(root.childNames()).toEqual([]);
  });

  it('the same archive still imports into a browser folder (F10)', async () => {
    const target = new FakeDir('Browser');
    const result = await importProject(await archive(), asDirHandle(target));
    expect(result.kind).toBe('imported');
    expect(target.has('project.json')).toBe(true);
  });

  it('create project (bodies, manifest, Git templates) refuses on a CONNECT folder', async () => {
    const { root, server, dir } = served();
    const result = await createProjectFromScenes(dir, 'New', []);
    expect(result).toMatchObject({ ok: false, reason: 'write-failed' });
    expect((result as { message: string }).message).toMatch(/^Creating a project \(with its Git templates\) is not available for a project opened through CONNECT\. Nothing was changed\./);
    expect(mutations(server)).toEqual([]);
    expect(root.childNames()).toEqual([]);
  });

  it('library pack refuses with a CONNECT target', async () => {
    const source = new FakeDir('Source');
    source.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 's', name: 'S', documents: [] }));
    const { root, server, dir } = served();
    const result = await packProjectWithLibraries({
      projectDir: asDirHandle(source), target: dir, openLibrary: async () => null, libraryNodes: [],
    });
    expect(result.kind).toBe('error');
    expect((result as { message: string }).message).toMatch(/^Packing a project with its libraries is not available for a project opened through CONNECT\. Nothing was changed\./);
    expect(mutations(server)).toEqual([]);
    expect(root.childNames()).toEqual([]);
  });

  it('library pack refuses with a CONNECT source, writing nothing into the browser target', async () => {
    const { server, dir } = served(root => root.seedText('project.json', '{"schemaVersion":2,"id":"s","name":"S","documents":[]}'));
    const target = new FakeDir('Out');
    const result = await packProjectWithLibraries({
      projectDir: dir, target: asDirHandle(target), openLibrary: async () => null, libraryNodes: [],
    });
    expect(result.kind).toBe('error');
    // The NAMED refusal, not a later failure: the guard answered before any read or write.
    expect((result as { message: string }).message).toBe(
      'Packing a project with its libraries is not available for a project opened through CONNECT. Nothing was changed. '
      + 'Open the folder in the browser (Projects > Add) to use it.');
    expect(server.log).toEqual([]);
    expect(target.childNames()).toEqual([]);
    expect(mutations(server)).toEqual([]);
  });
});
