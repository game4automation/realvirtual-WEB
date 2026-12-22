// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// @rv-requires-private: exercises the editor implementation through the registry.
// Real-viewer/scratch-document pattern: editor-redo-components.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { saveDocument, forgetSavedRevisions } from '../src/core/editor/rv-save-document';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered, MODEL_ROOT_LOCKED } from '../src/core/hmi/editor-command-descriptors';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroJobs, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { clearAllProblems } from '../src/core/hmi/problems-store';

// Use the real document save/export, replacing only its destination and thumbnail.
// Same seam as editor-save-authored-names.test.ts.
const h = vi.hoisted(() => ({ backend: null as null | Record<string, unknown> }));
vi.mock('../src/core/project/project-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/project/project-store')>();
  return {
    ...actual,
    getProjectStore: () => h.backend
      ? { getBackend: () => h.backend, getProject: () => ({ id: 'prj_tag', documents: [] }) }
      : actual.getProjectStore(),
  };
});
vi.mock('../src/core/thumbnails/rv-thumbnail-write', async () =>
  (await import('./helpers/mock-thumbnail-write')).mockThumbnailWriteModule());

let handle: TestViewerHandle | undefined;
let doc: AssetDocument | undefined;

function closeSession(): void {
  setActiveAssetContext(null);
  doc?.dispose(); doc = undefined;
  handle?.dispose(); handle = undefined;
}

afterEach(() => {
  macroRecorder._resetForTest();
  macroJobs._resetForTest();
  h.backend = null;
  forgetSavedRevisions('tag-test');
  closeSession();
  clearAllProblems();
});

async function freshSession() {
  handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
  viewer.modes.setMode('editor');
  const root = new Group(); root.name = 'Asset';
  for (const name of ['CarrierA', 'CarrierB', 'Other']) {
    const node = new Object3D(); node.name = name;
    if (name !== 'CarrierB') node.userData.tag = name === 'Other' ? 'Part' : 'Previous';
    root.add(node);
  }
  const data = await objectToGlb(root);
  await viewer.loadModel('tag-test.glb', { data, preserveHierarchy: true, preserveAuthoringHierarchy: true });
  await viewer.whenSceneReady();
  doc = scratchAssetDocument(viewer, 'TagAsset');
  setActiveAssetContext({ viewer, doc });
  ensureEditorCommandsRegistered();
  await commandRegistry.preload(['editor.setTag', 'editor.undo', 'editor.redo']);
  const paths = ['Asset/CarrierA', 'Asset/CarrierB'];
  const nodes = paths.map((p) => viewer.registry!.getNode(p)!);
  expect(nodes.every(Boolean)).toBe(true);
  const document = doc;
  const execute = (args: unknown) => commandRegistry.execute('editor.setTag', args, { origin: 'mcp', viewer });
  return { viewer, doc: document, data, paths, nodes, execute };
}

describe('editor.setTag (plan-2361 L2)', () => {
  it('sets both MUs, filters by tag and restores both previous states in ONE undo step', async () => {
    const s = await freshSession();
    const before = s.doc.document.opCount;
    expect(await s.execute({ paths: s.paths.join(', '), tag: ' Carrier/Shared ' }))
      .toMatchObject({ ok: true, value: { changed: 2, tag: 'Carrier/Shared' } });
    expect(s.nodes.map((n) => n.userData.tag)).toEqual(['Carrier/Shared', 'Carrier/Shared']);
    expect(s.doc.document.opCount).toBe(before + 1);

    const sensorNode = new Object3D();
    const sensor = new RVSensor(sensorNode, AABB.fromHalfSize(sensorNode, new Vector3(1, 1, 1)));
    sensor.LimitSensorToTag = 'Carrier/Shared';
    const units = [...s.nodes, s.viewer.registry!.getNode('Asset/Other')!]
      .map((node) => new RVMovingUnit(node, 'test', new Vector3(0.05, 0.05, 0.05)));
    try {
      expect(units.map((mu) => sensor.accepts(mu))).toEqual([true, true, false]);
    } finally {
      sensor.dispose();
    }

    expect(await commandRegistry.execute('editor.undo', { count: 1 }, { origin: 'ui', viewer: s.viewer }))
      .toMatchObject({ ok: true });
    expect(s.nodes[0].userData.tag).toBe('Previous');
    expect(s.nodes[1].userData).not.toHaveProperty('tag');
    expect(s.doc.document.opCount).toBe(before);
    expect(await commandRegistry.execute('editor.redo', { count: 1 }, { origin: 'ui', viewer: s.viewer }))
      .toMatchObject({ ok: true });
    expect(s.nodes.map((n) => n.userData.tag)).toEqual(['Carrier/Shared', 'Carrier/Shared']);
    expect(await s.execute({ paths: s.paths, tag: 'Carrier/Shared' }))
      .toMatchObject({ ok: true, value: { changed: 0 } });
    expect(s.doc.document.opCount).toBe(before + 1);

    expect(await s.execute({ paths: s.paths, tag: '' })).toMatchObject({ ok: true, value: { changed: 2, tag: '' } });
    for (const n of s.nodes) expect(n.userData).not.toHaveProperty('tag');
    await s.doc.undo();
    expect(s.nodes.map((n) => n.userData.tag)).toEqual(['Carrier/Shared', 'Carrier/Shared']);
  }, 60_000);

  it('records concrete selection paths and a trimmed tag through web_execute', async () => {
    const s = await freshSession();
    s.viewer.selectionManager.selectPaths(s.paths);
    const commands = new McpCommandTools(() => s.viewer);
    const macros = new McpMacroTools(() => s.viewer);
    expect(JSON.parse(await macros.webMacroRecordStart('tag-selection'))).toMatchObject({ recording: 'tag-selection' });
    expect(JSON.parse(await commands.webExecute('editor.setTag', JSON.stringify({ paths: null, tag: ' Carrier ' }))))
      .toMatchObject({ ok: true, value: { changed: 2, tag: 'Carrier' } });
    expect(JSON.parse(await macros.webMacroRecordStop())).toMatchObject({ steps: 1 });
    const macro = macroBookOf(s.doc.document).macros.get('tag-selection')!;
    expect(macro.steps).toHaveLength(1);
    expect(macro.steps[0]).toMatchObject({ kind: 'command', command: 'editor.setTag', args: { paths: s.paths, tag: 'Carrier' } });
    // prepare() must not trim away invalid edge controls before enabled().
    expect(JSON.parse(await commands.webExecute('editor.setTag', JSON.stringify({ paths: s.paths, tag: '\tCarrier' }))))
      .toMatchObject({ ok: false, error: expect.stringContaining('control characters') });
  }, 60_000);

  it('saves node extras through saveDocument and reloads the tags', async () => {
    const s = await freshSession();
    await s.execute({ paths: s.paths, tag: 'Carrier' });
    const writes: Uint8Array[] = [];
    h.backend = {
      id: 'tag-test', kind: 'browser', writable: true, isActive: true,
      async writeDocument(_path: unknown, bytes: Uint8Array) { writes.push(bytes); return { revision: 'rev-1' }; },
      async readDocument() { return null; },
      async readDocumentUrl() { return null; },
      async listDocuments() { return []; },
    };
    expect(await saveDocument(s.viewer, s.doc)).toMatchObject({ kind: 'saved' });
    expect(writes).toHaveLength(1);
    const bytes = writes[0].slice().buffer as ArrayBuffer;
    const view = new DataView(bytes);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, view.getUint32(12, true))));
    for (const name of ['CarrierA', 'CarrierB']) {
      expect(json.nodes.find((n: { name: string }) => n.name === name).extras.tag).toBe('Carrier');
    }
    const reloaded = await new GLTFLoader().parseAsync(bytes, '');
    expect(reloaded.scene.getObjectByName('CarrierA')!.userData.tag).toBe('Carrier');
    expect(reloaded.scene.getObjectByName('CarrierB')!.userData.tag).toBe('Carrier');
    expect(reloaded.scene.getObjectByName('Other')!.userData.tag).toBe('Part');
  }, 60_000);

  it('refuses unknown paths, roots, synthetic nodes, placed content and invalid tags without partial writes', async () => {
    const s = await freshSession();
    const before = s.doc.document.opCount;
    expect(await s.execute({ paths: [s.paths[0], 'Asset/Missing'], tag: 'Carrier' }))
      .toMatchObject({ ok: false, kind: 'disabled', reason: 'Node not found: Asset/Missing' });
    // GLB loading wraps the exported Asset group in a scene: only that scene is the model root.
    const modelRoot = s.viewer.currentModelRoot!;
    expect(modelRoot).toBeTruthy();
    expect(s.viewer.registry!.getNode('Asset')).not.toBe(modelRoot);
    const modelRootPath = s.viewer.registry!.getPathForNode(modelRoot);
    expect(modelRootPath).toBeTruthy();
    expect(s.viewer.registry!.getNode(modelRootPath!)).toBe(modelRoot);
    expect(await s.execute({ paths: modelRootPath, tag: 'Carrier' }))
      .toMatchObject({ ok: false, reason: MODEL_ROOT_LOCKED });
    expect(s.doc.document.opCount).toBe(before);
    s.nodes[1].userData._rvSynthetic = true;
    expect(await s.execute({ paths: s.paths, tag: 'Carrier' }))
      .toMatchObject({ ok: false, reason: expect.stringContaining('Synthetic') });
    delete s.nodes[1].userData._rvSynthetic;
    // The real reference-scope helper reads AssetReference on the ancestry.
    setAssetReference(s.nodes[1], { assetId: 'placed-tag-fixture', path: 'library/part.glb' });
    expect(await s.execute({ paths: s.paths, tag: 'Carrier' }))
      .toMatchObject({ ok: false, kind: 'disabled', reason: expect.stringContaining('is part of the placed asset') });
    await expect(s.doc.applyOp({ ...assetOpHeader(), kind: 'setNodeTag', nodePath: s.paths[1], tag: 'Carrier', prev: null }))
      // In the asset document the direct op hits the placed-content refusal (rv-reference-scope.ts), which
      // names the node and its placed asset; the command above already pins kind 'disabled'.
      .rejects.toThrow(/is part of the placed asset .*Open that asset \(double-click the reference\)/);
    for (const tag of [null, 12, {}, 'A\nB', '\tCarrier', 'Carrier\u007f', 'Carrier\u0085']) {
      expect(await s.execute({ paths: s.paths[0], tag })).toMatchObject({ ok: false, kind: 'disabled' });
    }
    expect(await s.execute({ paths: [], tag: 'Carrier' })).toMatchObject({ ok: false, kind: 'disabled' });
    expect(await s.execute({ paths: null, tag: 'Carrier' })).toMatchObject({ ok: false, kind: 'disabled' });
    expect(s.doc.document.opCount).toBe(before);
    expect(s.nodes[0].userData.tag).toBe('Previous');
    expect(s.nodes[1].userData).not.toHaveProperty('tag');
  }, 60_000);

  it('replays a persisted draft with tag ops and retains its single undo entry', async () => {
    const s = await freshSession();
    await s.execute({ paths: s.paths, tag: 'Carrier' });
    const draft = JSON.parse(JSON.stringify(s.doc.toDraft()));
    closeSession();
    const restored = await freshSession();
    setActiveAssetContext(null);
    restored.doc.dispose();
    doc = new AssetDocument(restored.viewer, { ...draft.shell });
    await doc.replayOps(draft.ops);
    expect(restored.nodes.map((n) => n.userData.tag)).toEqual(['Carrier', 'Carrier']);
    expect(doc.document.opCount).toBe(1);
    await doc.undo();
    expect(restored.nodes[0].userData.tag).toBe('Previous');
    expect(restored.nodes[1].userData).not.toHaveProperty('tag');
    await doc.redo();
    expect(restored.nodes.map((n) => n.userData.tag)).toEqual(['Carrier', 'Carrier']);
  }, 60_000);
});
