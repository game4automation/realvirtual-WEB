// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { saveDocument } from '../src/core/editor/rv-save-document';
import {
  bindCodeOpening, byteOriginOf, carryByteOrigin, checkCodeBytes, classifyByteOrigin,
  draftSource, markLocalInputBytes, restoreCodeOrigin, trustedCodeOrigin, type CodeOpening,
} from '../src/core/engine/rv-script-trust';
import { opened, originKey, resumeBodyOrigin } from '../src/core/hmi/scene/rv-scene-draft-origin';
import { dropSceneGlbBody, readSceneGlbBody, writeSceneGlbBody } from '../src/core/hmi/scene/rv-scene-glb-io';
import { docPathOf, type ProjectBackend } from '../src/core/project/backends/project-backend';
import { getProjectStore } from '../src/core/project/project-store';
import {
  _resetCodeConsentForTests, answerCodeConsent, pendingCodeConsent, registerCodeConsentHost,
  resetCodeConsent, scriptOriginConsentKey, setCodeConsent,
} from '../src/core/project/rv-code-consent';
import { projectAssetUrl } from '../src/core/project/rv-project-asset-source';
import {
  projectCodeConsentKey, runtimeScriptConsentFor, setProjectCodeConsent,
} from '../src/core/project/rv-project-code-consent';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { createTestViewer } from './helpers/create-test-viewer';
import { editorCopy } from './helpers/editor-copy';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { assembleGlb } from './helpers/glb-fixture';

const projectId = 'prj_save_as';
const original = { id: 'save-as-source', name: 'Alpha', path: 'Alpha.glb' };
const directory = location.origin + '/p/save-as/';

function scriptedGlb(marker = 'base') {
  return assembleGlb({
    asset: { version: '2.0', extras: { marker } }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Monitor', extras: { realvirtual: { WebComponent: {
      Active: true, ApiVersion: 1, Language: 'js', TypeId: 'SaveAsTest', Code: 'function setup() { return {}; }',
    } } } }],
  }, null);
}

// Keep both base digests identical so only the document ID can distinguish the slots.
vi.mock('../src/core/editor/rv-asset-glb-export', () => ({ exportAssetGlb: async () => scriptedGlb() }));

// Use the HTTP cache boundary with a real digest, as in web-component-demo-trust.
async function cachedBytes(url: string, bytes: ArrayBuffer) {
  const cached = new Blob([bytes]);
  restoreCodeOrigin(cached, { ...classifyByteOrigin(url), digest: await revisionOfBytes(bytes) }, url);
  carryByteOrigin(bytes, byteOriginOf(cached));
  await checkCodeBytes(byteOriginOf(bytes), bytes, url);
  return bytes;
}

async function manifestOpening(base: string, documents = [original]): Promise<CodeOpening> {
  const json = JSON.stringify({ schemaVersion: 3, id: projectId, name: 'Save As', documents });
  const bytes = await cachedBytes(base + 'project.json', new TextEncoder().encode(json).buffer);
  return { manifest: byteOriginOf(bytes), closed: false, releases: new Set() };
}

async function remoteDocument(opening: CodeOpening, row = original) {
  const bytes = await cachedBytes(directory + row.path, scriptedGlb());
  bindCodeOpening(bytes, opening, row.id, row.path);
  return bytes;
}

afterEach(() => {
  vi.restoreAllMocks();
  _resetCodeConsentForTests();
});

it('Save As keeps the opening but only the original draft resumes with verified script origin', async () => {
  const handle = await createTestViewer('webgl', { desRunner: false });
  const { viewer } = handle;
  const project = installFakeDocumentProject({
    id: projectId, documents: [original], files: { [original.path]: new Uint8Array(scriptedGlb()) },
  });
  const off = registerCodeConsentHost('script', viewer);
  const slots: string[] = [];
  async function autosave(id: string, base: Uint8Array) {
    const sceneId = `draft/${id}`;
    await writeSceneGlbBody({
      sceneId, name: id, glb: new Uint8Array(scriptedGlb('edited')),
      expectedRevision: null, baseSha: await revisionOfBytes(base),
    });
    slots.push(sceneId);
    return sceneId;
  }
  try {
    const plugin = new WebComponentPlugin({ allowScripts: false });
    viewer.use(plugin);
    const data = await remoteDocument(await manifestOpening(directory));
    await viewer.loadModel(directory + original.path, { data, selfContained: true });
    expect(pendingCodeConsent(viewer)).toBeNull();
    await plugin.whenWired();
    expect(plugin.instances).toHaveLength(1);
    const openId = viewer.documentOpenId;
    const sourceSlot = await autosave(original.id, project.files.get(original.path)!);
    const sourceKey = await originKey(sourceSlot);
    const stamp = localStorage.getItem(sourceKey);
    expect(stamp).toBeTruthy();

    const { doc } = editorCopy({
      kind: 'document', projectId, documentId: original.id, name: original.name, path: original.path,
    });
    vi.spyOn(getProjectStore(), 'rescanDocuments').mockResolvedValue(undefined);
    const saved = await saveDocument(viewer, doc as never, {
      forceNamePrompt: true, requestName: async () => 'Beta',
    });
    expect(saved).toMatchObject({ kind: 'saved', copied: true });
    const copy = project.documents().find(row => row.path === 'Beta.glb')!;
    expect(copy.id).not.toBe(original.id);
    expect(doc.base).toMatchObject({ documentId: copy.id });
    expect(viewer.documentOpenId).toBe(openId);
    expect(opened?.current()).toBe(true);
    expect(project.files.get(copy.path)).toEqual(project.files.get(original.path));
    const copySlot = await autosave(copy.id, project.files.get(copy.path)!);
    expect(localStorage.getItem(await originKey(copySlot))).toBeNull();
    expect(localStorage.getItem(sourceKey)).toBe(stamp);

    // Reopen against a served project. Only a stamped draft may recover HTTP evidence.
    const opening = await manifestOpening(directory, project.documents());
    const readDocument = vi.fn<ProjectBackend['readDocument']>(async ref => {
      const meta = project.documents().find(row => row.path === docPathOf(ref));
      if (!meta) return null;
      const bytes = new Uint8Array(await remoteDocument(opening, meta));
      return { meta, bytes, revision: await revisionOfBytes(bytes) };
    });
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({
      ...project.backend, kind: 'bundled', writable: false, codeOpening: opening, readDocument,
    });
    async function resume(slot: string, row: typeof original) {
      const body = await readSceneGlbBody(slot);
      if (!body) throw new Error(`Missing ${slot}`);
      const bytes = body.glb.slice().buffer;
      await resumeBodyOrigin(slot, body, bytes, row.id, projectAssetUrl(row.path), markLocalInputBytes);
      return bytes;
    }

    const copied = await resume(copySlot, copy);
    expect(readDocument).not.toHaveBeenCalled();
    expect(byteOriginOf(copied).originClass).toBe('local-input');
    expect(trustedCodeOrigin(byteOriginOf(copied))).toBe(false);
    expect(draftSource(byteOriginOf(copied))).toBeNull();
    // Even an explicit Always for the source origin cannot answer for the copy.
    setCodeConsent(scriptOriginConsentKey(location.origin), true);
    await viewer.loadModel(directory + copy.path, { data: copied, selfContained: true, editedScene: true });
    const question = pendingCodeConsent(viewer);
    expect(question).toMatchObject({ kind: 'script', origin: null });
    answerCodeConsent(question!.id, false, false, viewer);
    await plugin.whenWired();
    expect(plugin.instances).toHaveLength(0);
    resetCodeConsent(scriptOriginConsentKey(location.origin));

    expect(localStorage.getItem(sourceKey)).toBe(stamp);
    const resumed = await resume(sourceSlot, original);
    expect(readDocument).toHaveBeenCalledWith(original.path);
    expect(draftSource(byteOriginOf(resumed))).toMatchObject({ documentId: original.id, url: directory + original.path });
    await viewer.loadModel(directory + original.path, { data: resumed, selfContained: true, editedScene: true });
    expect(pendingCodeConsent(viewer)).toBeNull();
    await plugin.whenWired();
    expect(plugin.instances).toHaveLength(1);
  } finally {
    off();
    handle.dispose();
    project.restore();
    for (const slot of slots) await dropSceneGlbBody(slot);
  }
}, 90_000);

it('a saved copy keeps a project-code grant only in the same verified manifest directory', async () => {
  const identity = { projectId, projectName: 'Save As', sourceOrigin: location.origin };
  const key = (opening: CodeOpening) => projectCodeConsentKey(projectId, identity.sourceOrigin, opening);
  const request = (opening: CodeOpening) => runtimeScriptConsentFor(identity, 'plugins/main.ts', false, opening);
  const source = await manifestOpening(directory);
  const documents = [original, { id: 'save-as-copy', name: 'Beta', path: 'Beta.glb' }];
  const same = await manifestOpening(directory, documents);
  const other = await manifestOpening(location.origin + '/p/other/', documents);
  const off = registerCodeConsentHost('project');
  try {
    expect(key(source)).toBe(`project:${directory}:${projectId}`);
    setProjectCodeConsent(key(source), true);
    expect(key(same)).toBe(key(source));
    const allowed = request(same);
    expect(pendingCodeConsent()).toBeNull();
    expect(await allowed).toBe(true);

    expect(key(other)).not.toBe(key(source));
    const pending = request(other);
    const question = pendingCodeConsent();
    expect(question).toMatchObject({ kind: 'project', projectId: key(other) });
    answerCodeConsent(question!.id, false);
    expect(await pending).toBe(false);
  } finally { off(); }
});
