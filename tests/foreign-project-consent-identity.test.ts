// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** A remote project's code permission belongs to its actual source and opening. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetProjectCodeConsentForTests, answerProjectCodeConsent, pendingProjectCodeConsent,
  projectCodeConsentKey, registerProjectCodeConsentHost, requestProjectCodeConsent, setProjectCodeConsent,
} from '../src/core/project/rv-project-code-consent';
import { loadRuntimeScript, type RuntimeScriptConsent } from '../src/core/rv-script-runtime-loader';
import { ModelPluginManager } from '../src/core/rv-model-plugin-manager';
import type { RVViewer } from '../src/core/rv-viewer';
import { ProjectStore } from '../src/core/project/project-store';
import { runtimeScriptConsentFor } from '../src/core/project/rv-project-code-consent';
import { byteOriginOf, classifyByteOrigin, restoreCodeOrigin } from '../src/core/engine/rv-script-trust';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, clientFor } from './helpers/in-memory-connect-server';
import { _setConnectFolderClientForTests } from '../src/core/project/connect/connect-project-folders';

beforeEach(() => { localStorage.clear(); _resetProjectCodeConsentForTests(); });
afterEach(() => { _resetProjectCodeConsentForTests(); vi.restoreAllMocks(); });

function manifestOpening(url: string) {
  const blob = new Blob(['{}']);
  restoreCodeOrigin(blob, { ...classifyByteOrigin(url), digest: 'cached' }, url);
  return { manifest: byteOriginOf(blob), closed: false, releases: new Set<() => void>() };
}

describe('native code consent belongs to the manifest directory and project id', () => {
  it('the model-plugin cache cannot skip consent when another project uses the same id/folder/scriptRef', async () => {
    let sourceOrigin = 'https://a.test';
    let imports = 0;
    const globals = globalThis as unknown as Record<string, unknown>;
    const previous = globals.__rvPhase1ProjectOrigin;
    const consent = vi.fn<RuntimeScriptConsent>(async ({ projectIdentity, scriptRef }) => {
      if (!projectIdentity) return false;
      const projectId = projectCodeConsentKey(projectIdentity.projectId, projectIdentity.sourceOrigin,
        manifestOpening(sourceOrigin + '/project.json'));
      return requestProjectCodeConsent({ projectId, projectName: 'Copied', scriptRef });
    });
    const manager = new ModelPluginManager({
      importers: {},
      scriptRefProvider: () => 'plugins/main.ts',
      projectFolderProvider: () => 'copied',
      runtimeScriptSource: () => ({
        projectIdentity: { projectId: 'copied', projectName: 'Copied', sourceOrigin },
        readBytes: async () => {
          imports++;
          return new TextEncoder().encode(`globalThis.__rvPhase1ProjectOrigin = ${JSON.stringify(sourceOrigin)};
            export function registerModelPlugins() {} export function unregisterModelPlugins() {}`).buffer;
        },
      }),
      runtimeScriptConsent: consent,
    });
    const viewer = {
      pendingModelUrl: null, projectAssetsPath: import.meta.env.BASE_URL,
      withDefaultOrigin: (_origin: string, fn: () => void) => fn(),
    } as unknown as RVViewer;
    const unmount = registerProjectCodeConsentHost();
    try {
      const first = manager.onModelLoading('models/same-name.glb', viewer);
      await vi.waitFor(() => expect(pendingProjectCodeConsent()).not.toBeNull());
      answerProjectCodeConsent(true);
      await first;
      expect(globals.__rvPhase1ProjectOrigin).toBe('https://a.test');
      sourceOrigin = 'https://b.test';
      const second = manager.onModelLoading('models/same-name.glb', viewer);
      await vi.waitFor(() => expect(pendingProjectCodeConsent()).not.toBeNull());
      expect(consent).toHaveBeenCalledTimes(2);
      expect(imports).toBe(2);
      expect(globals.__rvPhase1ProjectOrigin).toBe('https://a.test');
      answerProjectCodeConsent(false);
      await second;
      expect(globals.__rvPhase1ProjectOrigin).toBe('https://a.test');
    } finally { unmount(); globals.__rvPhase1ProjectOrigin = previous; }
  });

  it('a copied manifest id at another origin asks before importing each foreign project', async () => {
    const unmount = registerProjectCodeConsentHost();
    setProjectCodeConsent('copied-id', true); // legacy, valid only for local ids
    const importer = vi.fn(async () => ({ default: {} }));
    try {
      for (const sourceOrigin of ['https://a.test', 'https://b.test']) {
        const projectId = projectCodeConsentKey('copied-id', sourceOrigin, manifestOpening(sourceOrigin + '/project.json'));
        expect(projectId).toBe(`project:${sourceOrigin}/:copied-id`);
        const work = loadRuntimeScript('plugins/main.ts', {
          source: { readBytes: async () => new TextEncoder().encode(`// ${sourceOrigin}`).buffer },
          importer,
          consent: ({ scriptRef }) => requestProjectCodeConsent({ projectId, projectName: 'Copied', scriptRef }),
        });
        await vi.waitFor(() => expect(pendingProjectCodeConsent()?.projectId).toBe(projectId));
        expect(importer).not.toHaveBeenCalled();
        answerProjectCodeConsent(false);
        expect(await work).toBeNull();
      }
    } finally { unmount(); }
  });

  it.each(['folder', 'browser'])('preserves the local project id and stored answer for %s after restart', async kind => {
    const identity = () => {
      const store = new ProjectStore();
      Object.assign(store, { _project: { id: 'local', name: 'Local' }, _backend: { kind } });
      return store.getCodeConsentIdentity()!;
    };
    expect(identity()).toMatchObject({ projectId: 'local', sourceOrigin: null });
    setProjectCodeConsent('local', true);
    const raw = localStorage.getItem('rv-project-code-consent')!;
    _resetProjectCodeConsentForTests();
    localStorage.setItem('rv-project-code-consent', raw);
    expect(await runtimeScriptConsentFor(identity(), 'a.js')).toBe(true);
    expect(pendingProjectCodeConsent()).toBeNull();
  });

  it('restores a CONNECT grant only for its canonical folder, independent of the viewer host', async () => {
    const server = new InMemoryConnectServer();
    for (const id of ['lpf_b', 'lpf_c']) {
      const root = new FakeDir(id);
      root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'prj_same', name: 'Same',
        documents: [{ id: 'doc_a', path: 'a.glb', name: 'A' }] }));
      root.seedText('a.glb', 'fixture');
      server.addFolder({ id, projectId: 'prj_same', name: 'Same', root, canonicalPathKey: 'hash-' + id });
    }
    _setConnectFolderClientForTests(clientFor(server));
    const store = new ProjectStore();
    try {
      await store.openConnectFolder('lpf_b');
      const first = store.getCodeConsentIdentity()!;
      expect(first.sourceOrigin).toBeNull();
      setProjectCodeConsent(first.projectId, true);
      const raw = localStorage.getItem('rv-project-code-consent')!;
      await store.closeProject();
      _resetProjectCodeConsentForTests();
      localStorage.setItem('rv-project-code-consent', raw);
      await store.openConnectFolder('lpf_b');
      expect(await runtimeScriptConsentFor(store.getCodeConsentIdentity()!, 'a.js')).toBe(true);
      await store.openConnectFolder('lpf_c');
      const other = store.getCodeConsentIdentity()!;
      expect(other.projectId).not.toBe(first.projectId);
      registerProjectCodeConsentHost();
      const request = runtimeScriptConsentFor(other, 'a.js');
      expect(pendingProjectCodeConsent()?.projectId).toBe(other.projectId);
      answerProjectCodeConsent(false);
      expect(await request).toBe(false);
    } finally { await store.closeProject(); _setConnectFolderClientForTests(null); }
  });

  it('a bundled base or foreign manifest grant cannot identify an anonymous remote body', async () => {
    const store = new ProjectStore();
    const opening = { manifest: classifyByteOrigin(`blob:${location.origin}/manifest`),
      closed: false, releases: new Set<() => void>() };
    Object.assign(store, { _project: { id: 'same', name: 'Same' },
      _backend: { kind: 'bundled', baseUrl: location.href, codeOpening: opening } });
    expect(store.getCodeConsentIdentity()?.sourceOrigin).toBe('unknown');
    opening.manifest = manifestOpening('https://origin-b.test/project.json').manifest;
    const projectIdentity = store.getCodeConsentIdentity()!;
    expect(projectIdentity.sourceOrigin).toBe('https://origin-b.test');
    setProjectCodeConsent(projectCodeConsentKey('same', projectIdentity.sourceOrigin, opening), true);
    registerProjectCodeConsentHost();
    const importer = vi.fn(async () => ({ default: {} }));
    const result = loadRuntimeScript('a.js', {
      source: { opening, projectIdentity, documentOrigin: classifyByteOrigin(`blob:${location.origin}/body`),
        readBytes: async () => new TextEncoder().encode('export default {}').buffer },
      consent: ctx => runtimeScriptConsentFor(ctx.projectIdentity, ctx.scriptRef, ctx.verifiedOrigin, ctx.opening),
      importer,
    });
    await vi.waitFor(() => expect(pendingProjectCodeConsent()?.projectId).toBe('project:unknown:same'));
    answerProjectCodeConsent(false);
    expect(await result).toBeNull();
    expect(importer).not.toHaveBeenCalled();
  });

  it('requires verified manifest evidence even when a URL string names the right directory', () => {
    const url = location.origin + '/p/project.json?v=2#ignored';
    const opening = manifestOpening(url);
    const key = projectCodeConsentKey('id', location.origin, opening);
    expect(key).toBe(`project:${location.origin}/p/:id`);
    expect(projectCodeConsentKey('id', null)).toBe('id');
    expect(projectCodeConsentKey(key, null)).not.toBe(key);
    // A delimiter inside a manifest id cannot impersonate a nested directory.
    const nested = manifestOpening(location.origin + '/p/:other/project.json');
    expect(projectCodeConsentKey('other/:id', location.origin, opening))
      .not.toBe(projectCodeConsentKey('id', location.origin, nested));
    expect(projectCodeConsentKey('id', 'unknown', opening)).toBe('project:unknown:id');
    expect(projectCodeConsentKey('id', location.origin)).toBe('project:unknown:id');
    opening.manifest = classifyByteOrigin(url);
    expect(projectCodeConsentKey('id', location.origin, opening)).toBe('project:unknown:id');
  });

  it.each(['browser', 'bundled'])('a %s grant cannot authorize the other backend with the same id', async first => {
    const store = new ProjectStore();
    const opening = manifestOpening(location.origin + '/p/project.json');
    const run = (kind: string) => {
      const backend = kind === 'bundled' ? { kind, codeOpening: opening } : { kind };
      Object.assign(store, { _project: { id: 'same', name: 'Same' }, _backend: backend });
      return runtimeScriptConsentFor(store.getCodeConsentIdentity()!, 'a.js', false, backend.codeOpening);
    };
    registerProjectCodeConsentHost();
    const grant = run(first);
    answerProjectCodeConsent(true);
    expect(await grant).toBe(true);
    const other = run(first === 'browser' ? 'bundled' : 'browser');
    expect(pendingProjectCodeConsent()?.projectId).toBe(first === 'browser' ? `project:${location.origin}/p/:same` : 'same');
    answerProjectCodeConsent(false);
    expect(await other).toBe(false);
    expect(await run(first)).toBe(true);
  });

  it('ignores a bare id grant for HTTP without migrating it away from OPFS', async () => {
    localStorage.setItem('rv-project-code-consent', JSON.stringify({ same: { v: 1, decision: 'granted', at: 1 } }));
    const identity = { projectId: 'same', projectName: 'Same', sourceOrigin: location.origin };
    registerProjectCodeConsentHost();
    const request = runtimeScriptConsentFor(identity, 'a.js', false, manifestOpening(location.origin + '/p/project.json'));
    expect(pendingProjectCodeConsent()?.projectId).toBe(`project:${location.origin}/p/:same`);
    answerProjectCodeConsent(false);
    expect(await request).toBe(false);
    expect(await runtimeScriptConsentFor({ ...identity, sourceOrigin: null }, 'a.js')).toBe(true);
  });
});
