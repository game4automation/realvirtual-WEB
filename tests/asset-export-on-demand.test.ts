// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import { AssetDocument, type AssetBase } from '../src/core/editor/rv-asset-document';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { saveDocument, forgetSavedRevisions, isSaving } from '../src/core/editor/rv-save-document';
import { downloadAssetGlb, GlbDownloadError } from '../src/core/editor/rv-asset-library-save';
import { downloadAssetGlbOrAsk } from '../src/core/hmi/scene/asset-glb-download';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { getPendingSaveDialog, resetSaveDialogsForTests } from '../src/core/hmi/scene/save-dialog-store';
import { enqueueDocumentEdit } from '../src/core/hmi/rv-bind-queue';

const h = vi.hoisted(() => ({
  load: vi.fn(),
  warm: vi.fn(),
  order: [] as string[],
  files: new Map<string, Uint8Array>(),
  holdDepth: 0,
}));

// Control delivery at the loader boundary, then use the real serializer. A
// rejected delivery must reach the same catch/finally as a failed import().
vi.mock('../src/core/editor/rv-asset-glb-export-loader', () => ({
  loadAssetGlbExporter: () => h.load(),
  warmAssetGlbExporter: () => h.warm(),
}));
vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => store }));
vi.mock('../src/core/thumbnails/rv-thumbnail-write', () => ({
  writeDocumentThumbnail: async () => { h.order.push('thumbnail'); return null; },
}));

const backend = {
  id: 'export-on-demand', kind: 'browser' as const, writable: true, isActive: true,
  async readDocument() { return null; },
  async listDocuments() { return []; },
  async writeDocument(path: string, bytes: Uint8Array, options: { expectedRevision: unknown }) {
    expect(options.expectedRevision).toBe('create');
    expect(h.holdDepth).toBe(1);
    h.order.push('write');
    h.files.set(path, bytes);
    return { revision: 'rev-export' };
  },
};
const store = {
  getBackend: () => backend,
  getProject: () => ({ id: 'project-export', documents: [...h.files.keys()].map(path => ({ id: 'copy', path })) }),
  async addCreatedDocument(_backend: unknown, _id: string, path: string) { expect(h.files.has(path)).toBe(true); },
  rescanDocuments: async () => { h.order.push('rescan'); },
};

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const documents: AssetDocument[] = [];
const resources: Array<{ dispose(): void }> = [];
function fixture(base: AssetBase = {
  kind: 'document', documentId: 'doc-export', name: 'Belt', path: 'models/Belt.glb',
}) {
  const scene = new Scene();
  const root = new Group();
  root.name = 'Belt';
  root.userData.note = 'authored extras';
  const geometry = new BoxGeometry(1, 2, 3);
  const material = new MeshStandardMaterial();
  resources.push(geometry, material);
  const mesh = new Mesh(geometry, material);
  mesh.name = 'Part';
  const helper = new Object3D();
  helper.name = 'Runtime helper';
  helper.userData._rvRuntimeVisual = true;
  root.add(mesh, helper);
  scene.add(root);
  const registry = new NodeRegistry();
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  let doc: AssetDocument;
  const saved: unknown[] = [];
  const preExportListeners = new Set<() => void>();
  const viewer = {
    scene, registry, currentModelRoot: root, renderer: {},
    signalStore: null, transportManager: null,
    on: (event: string, listener: () => void) => {
      if (event === 'asset-editor-pre-export') preExportListeners.add(listener);
      return () => { preExportListeners.delete(listener); };
    }, markRenderDirty() {}, markShadowsDirty() {},
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
    holdRendering: () => {
      h.order.push('hold'); h.holdDepth++;
      return () => { h.order.push('release'); h.holdDepth--; };
    },
    emit: (event: string, payload: unknown) => {
      if (event === 'asset-editor-pre-export') {
        h.order.push('pre-export');
        for (const listener of preExportListeners) listener();
      }
      if (event === 'document-saved') {
        h.order.push('document-saved');
        expect(doc.dirty).toBe(false);
        expect(doc.lockOwner?.kind).toBe('save');
        expect(isSaving(doc)).toBe(true);
        saved.push(payload);
      }
    },
  } as unknown as RVViewer;
  doc = new AssetDocument(viewer, { id: 'asset-export', base, name: 'Belt' });
  documents.push(doc);
  doc.renameDocument('Edited Belt');
  expect(doc.dirty).toBe(true);
  return { viewer, doc, root, saved };
}

function assertGlb(bytes: Uint8Array, name: string, partX = 0, partY = 0): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + view.getUint32(12, true))));
  expect(json.scenes[0].name).toBe(name);
  expect(json.scenes[0].extras.note).toBe('authored extras');
  expect(json.nodes.some((node: { name?: string }) => node.name === 'Part')).toBe(true);
  const part = json.nodes.find((node: { name?: string }) => node.name === 'Part');
  // Match translationOf in baseline-placement-save-roundtrip.test.ts: the
  // serializer can encode the authored pose as a matrix instead of TRS.
  const translation = Array.isArray(part.matrix) ? part.matrix.slice(12, 15) : part.translation ?? [0, 0, 0];
  expect(translation).toEqual([partX, partY, 0]);
  if (Array.isArray(part.matrix)) {
    expect(part.matrix).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, partX, partY, 0, 1]);
  } else {
    expect(part.rotation ?? [0, 0, 0, 1]).toEqual([0, 0, 0, 1]);
    expect(part.scale ?? [1, 1, 1]).toEqual([1, 1, 1]);
  }
  expect(json.nodes.some((node: { name?: string }) => node.name === 'Runtime helper')).toBe(false);
  expect(json.meshes).toHaveLength(1);
}

function holdDelivery(holdDepth: 0 | 1 = 1) {
  const requested = deferred<void>();
  const delivery = deferred<typeof import('../src/core/editor/rv-asset-glb-export')>();
  h.load.mockImplementationOnce(() => {
    expect(h.holdDepth).toBe(holdDepth);
    h.order.push('load'); requested.resolve(); return delivery.promise;
  });
  return { requested: requested.promise, release: async () => {
    delivery.resolve(await import('../src/core/editor/rv-asset-glb-export'));
  } };
}

function startCompositeEdit(doc: AssetDocument, part: Object3D) {
  const halfway = deferred<void>();
  const finish = deferred<void>();
  const pose = (x: number, y: number) => ({
    position: [x, y, 0] as [number, number, number],
    quaternion: [0, 0, 0, 1] as [number, number, number, number],
    scale: [1, 1, 1] as [number, number, number],
  });
  const done = enqueueDocumentEdit(doc, async () => {
    await doc.withTransaction('Two-step edit', async () => {
      const path = NodeRegistry.computeNodePath(part);
      doc.transformNode(path, pose(1, 0), pose(0, 0));
      await doc.whenIdle();
      halfway.resolve();
      await finish.promise;
      doc.transformNode(path, pose(1, 1), pose(1, 0));
      await doc.whenIdle();
    });
  });
  return { halfway: halfway.promise, finish: () => finish.resolve(), done };
}

beforeEach(() => {
  h.order.length = 0; h.files.clear(); h.holdDepth = 0;
  h.load.mockReset(); h.warm.mockReset();
  h.load.mockImplementation(() => {
    h.order.push('load');
    return import('../src/core/editor/rv-asset-glb-export');
  });
  forgetSavedRevisions(); resetSaveDialogsForTests();
});
afterEach(() => {
  for (const doc of documents.splice(0)) doc.dispose();
  for (const resource of resources.splice(0)) resource.dispose();
  resetSaveDialogsForTests(); vi.restoreAllMocks();
  expect(h.holdDepth).toBe(0);
});

describe('asset export delivered on demand', () => {
  it.each(['in-place', 'save-as', 'into-project', 'library'] as const)(
    '%s keeps GLB content, saved state, thumbnail and event ordering', async (path) => {
      const { viewer, doc, root, saved } = fixture(path === 'into-project'
        ? { kind: 'builtinModel', url: '/models/Belt.glb', name: 'Belt' }
        : path === 'library'
          ? { kind: 'document', documentId: 'doc-export', name: 'Belt', path: 'library/Custom/Belt.glb' }
          : undefined);
      doc.transformNode(NodeRegistry.computeNodePath(root.children[0]), {
        position: [2, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
      }, {
        position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
      });
      await doc.whenIdle();
      expect(root.children[0].position.toArray()).toEqual([2, 0, 0]);
      const floor = doc.document.opCount;
      expect(floor).toBe(1);
      expect(h.load).not.toHaveBeenCalled();
      const result = await saveDocument(viewer, doc, {
        forceNamePrompt: path === 'save-as', requestName: async () => 'Copy',
      });
      expect(result.kind).toBe('saved');
      if (result.kind !== 'saved') throw new Error(JSON.stringify(result));
      expect(result.relPath).toBe(path === 'save-as' || path === 'into-project'
        ? 'models/Copy.glb' : path === 'library' ? 'library/Custom/Belt.glb' : 'models/Belt.glb');
      expect(result.copied).toBe(path === 'save-as' || path === 'into-project');
      assertGlb(h.files.get(result.relPath)!, path === 'save-as' || path === 'into-project' ? 'Copy' : 'Edited Belt', 2);
      expect(h.load).toHaveBeenCalledTimes(1);
      expect(doc.document.baselineFloor).toBe(floor);
      expect(doc.document.canUndo()).toBe(false);
      expect(doc.dirty).toBe(false);
      expect(doc.lockOwner).toBeNull();
      expect(doc.isAutosaveSuspended).toBe(false);
      expect(isSaving(doc)).toBe(false);
      expect(saved).toEqual([{
        documentId: 'documentId' in result.base ? result.base.documentId : undefined,
        relPath: result.relPath,
      }]);
      expect(h.order).toEqual(['hold', 'load', 'pre-export', 'write', 'thumbnail', 'document-saved', 'rescan', 'release']);
    });

  it.each([false, true])('holds rendering through the initial drain when queued work makes a clean document dirty: %s', async (edit) => {
    const { viewer, doc, root } = fixture();
    doc.document.markSaved();
    expect(doc.dirty).toBe(false);
    if (!edit) h.load.mockRejectedValueOnce(new Error('Exporter chunk unavailable'));
    const started = deferred<void>();
    const finish = deferred<void>();
    const queued = enqueueDocumentEdit(doc, async () => {
      started.resolve();
      await finish.promise;
      expect(h.holdDepth).toBe(1);
      h.order.push('drain');
      if (edit) {
        doc.transformNode(NodeRegistry.computeNodePath(root.children[0]), {
          position: [3, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
        }, {
          position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
        });
        await doc.whenIdle();
      }
    });
    await started.promise;
    const saving = saveDocument(viewer, doc);
    expect(h.order).toEqual(['hold']);
    expect(h.load).not.toHaveBeenCalled();
    finish.resolve();
    await queued;
    expect((await saving).kind).toBe(edit ? 'saved' : 'no-op');
    expect(h.order).toEqual(edit
      ? ['hold', 'drain', 'load', 'pre-export', 'write', 'thumbnail', 'document-saved', 'rescan', 'release']
      : ['hold', 'drain', 'release']);
    expect(h.load).toHaveBeenCalledTimes(edit ? 1 : 0);
    expect(doc.dirty).toBe(false);
    expect(doc.lockOwner).toBeNull();
    expect(isSaving(doc)).toBe(false);
    if (edit) assertGlb(h.files.get('models/Belt.glb')!, doc.name, 3);
    else expect(h.files.size).toBe(0);
  });

  it('keeps the initial hold while acquiring an already delivered exporter', async () => {
    const { viewer, doc } = fixture();
    const exporter = await import('../src/core/editor/rv-asset-glb-export');
    h.load.mockImplementationOnce(() => {
      expect(h.holdDepth).toBe(1);
      h.order.push('load');
      return Promise.resolve(exporter);
    });
    expect((await saveDocument(viewer, doc)).kind).toBe('saved');
    expect(h.order).toEqual(['hold', 'load', 'pre-export', 'write', 'thumbnail', 'document-saved', 'rescan', 'release']);
    assertGlb(h.files.get('models/Belt.glb')!, doc.name);
  });

  it('rechecks a clean no-op after delivery and releases the single hold', async () => {
    const { viewer, doc, saved } = fixture();
    const delivery = holdDelivery();
    const saving = saveDocument(viewer, doc);
    await delivery.requested;
    expect(h.order).toEqual(['hold', 'load']);
    await enqueueDocumentEdit(doc, async () => { doc.document.markSaved(); });
    expect(doc.dirty).toBe(false);
    await delivery.release();
    expect(await saving).toEqual({ kind: 'no-op' });
    expect(h.order).toEqual(['hold', 'load', 'release']);
    expect(h.load).toHaveBeenCalledTimes(1);
    expect(h.files.size).toBe(0);
    expect(saved).toEqual([]);
    expect(doc.lockOwner).toBeNull();
    expect(doc.isAutosaveSuspended).toBe(false);
    expect(isSaving(doc)).toBe(false);
  });

  it('failed delivery writes nothing, keeps the document dirty and releases every save guard for retry', async () => {
    const { viewer, doc, saved } = fixture();
    const floor = doc.document.baselineFloor;
    h.load.mockImplementationOnce(() => {
      expect(h.holdDepth).toBe(1);
      h.order.push('load');
      return Promise.reject(new Error('Exporter chunk unavailable'));
    });
    expect(await saveDocument(viewer, doc)).toEqual({ kind: 'error', message: 'Exporter chunk unavailable' });
    expect(h.files.size).toBe(0);
    expect(saved).toEqual([]);
    expect(h.order).not.toContain('thumbnail');
    expect(doc.dirty).toBe(true);
    expect(doc.document.baselineFloor).toBe(floor);
    expect(doc.lockOwner).toBeNull();
    expect(doc.isAutosaveSuspended).toBe(false);
    expect(isSaving(doc)).toBe(false);
    expect(h.holdDepth).toBe(0);
    expect(h.order).toEqual(['hold', 'load', 'release']);
    await doc.document.runExclusive(async () => { h.order.push('queue-free'); });
    expect((await saveDocument(viewer, doc)).kind).toBe('saved');
    expect(doc.dirty).toBe(false);
  });

  it('a racing save is refused while delivery holds the lock and leaves the edit queue free', async () => {
    const { viewer, doc, saved } = fixture();
    const requested = deferred<void>();
    const delivery = deferred<typeof import('../src/core/editor/rv-asset-glb-export')>();
    h.load.mockImplementationOnce(() => { requested.resolve(); return delivery.promise; });
    const first = saveDocument(viewer, doc);
    await requested.promise;
    expect(doc.lockOwner?.kind).toBe('save');
    expect(isSaving(doc)).toBe(true);
    expect(h.holdDepth).toBe(1);
    expect(doc.isAutosaveSuspended).toBe(true);
    expect(doc.tryLock('test-run')).toBeNull();
    expect(doc.tryLock('replace')).toBeNull();
    expect(h.files.size).toBe(0);
    expect((await saveDocument(viewer, doc)).kind).toBe('blocked');
    let entered = false;
    await doc.document.runExclusive(async () => { entered = true; });
    expect(entered).toBe(true);
    delivery.resolve(await import('../src/core/editor/rv-asset-glb-export'));
    expect((await first).kind).toBe('saved');
    expect(entered).toBe(true);
    expect(saved).toHaveLength(1);
    expect(h.load).toHaveBeenCalledTimes(1);
    expect((await saveDocument(viewer, doc)).kind).toBe('no-op');
    expect(h.load).toHaveBeenCalledTimes(1);
  });

  it('download shows a delivery error, keeps dirty state and retries with the same GLB content', async () => {
    const { viewer, doc, saved } = fixture();
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
      blobs.push(blob as Blob); return 'blob:export-on-demand';
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    // core/editor does not present the failure: it rejects, and the HMI-layer caller shows the dialog.
    h.load.mockRejectedValueOnce(new Error('Exporter chunk unavailable'));
    const failed = downloadAssetGlb(viewer, doc, doc.name);
    await expect(failed).rejects.toBeInstanceOf(GlbDownloadError);
    await expect(failed).rejects.toThrow('Exporter chunk unavailable');
    expect(getPendingSaveDialog()).toBeNull();
    expect(doc.lockOwner).toBeNull();
    h.load.mockRejectedValueOnce(new Error('Exporter chunk unavailable'));
    expect(await downloadAssetGlbOrAsk(viewer, doc, doc.name)).toBe(false);
    const dialog = getPendingSaveDialog();
    expect(dialog).toMatchObject({ kind: 'save-problem', reason: 'GLB download failed: Exporter chunk unavailable', canDownload: false });
    expect(blobs).toHaveLength(0);
    expect(click).not.toHaveBeenCalled();
    expect(doc.dirty).toBe(true);
    expect(doc.lockOwner).toBeNull();
    if (dialog?.kind === 'save-problem') dialog.resolve('cancel');
    expect(await downloadAssetGlb(viewer, doc, doc.name)).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    assertGlb(new Uint8Array(await blobs[0].arrayBuffer()), doc.name);
    expect(doc.dirty).toBe(true);
    expect(h.files.size).toBe(0);
    expect(saved).toEqual([]);
  });

  it.each(['save', 'download'] as const)('%s waits for the complete multi-step edit started during delivery', async (path) => {
    const { viewer, doc, root } = fixture();
    const delivery = holdDelivery(path === 'save' ? 1 : 0);
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
      blobs.push(blob as Blob); return 'blob:complete-edit';
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const writing = path === 'save' ? saveDocument(viewer, doc) : downloadAssetGlb(viewer, doc, doc.name);
    await delivery.requested;
    const edit = startCompositeEdit(doc, root.children[0]);
    await edit.halfway;
    expect(root.children[0].position.toArray()).toEqual([1, 0, 0]);
    expect(h.order).toEqual(path === 'save' ? ['hold', 'load'] : ['load']);
    await delivery.release();
    // Both the bind/composite tail and the raw op tail must be drained. Queueing
    // this barrier advances the save continuation without any wall-clock wait.
    await doc.document.runExclusive(async () => {});
    expect(h.files.size).toBe(0);
    expect(click).not.toHaveBeenCalled();
    expect(h.order).not.toContain('pre-export');
    edit.finish();
    await edit.done;
    const result = await writing;
    const bytes = path === 'save'
      ? h.files.get('models/Belt.glb')!
      : new Uint8Array(await blobs[0].arrayBuffer());
    expect(path === 'save' ? (result as { kind: string }).kind : result).toBe(path === 'save' ? 'saved' : true);
    assertGlb(bytes, 'Edited Belt', 1, 1);
  });

  it('resets a directly previewed non-Drive member after delivery and before the GLB is written', async () => {
    const { viewer, doc, root } = fixture();
    const member = root.children[0];
    const home = {
      position: member.position.clone(), quaternion: member.quaternion.clone(), scale: member.scale.clone(),
    };
    // DriveDragPreview snapshots ordinary rigid members/passive links, writes
    // their local transforms directly and restores them on pre-export. Model
    // that event seam here; no Drive component can mask a missing reset.
    viewer.on('asset-editor-pre-export', () => {
      member.position.copy(home.position);
      member.quaternion.copy(home.quaternion);
      member.scale.copy(home.scale);
      member.updateMatrixWorld(true);
    });
    const delivery = holdDelivery();
    const saving = saveDocument(viewer, doc);
    await delivery.requested;
    const floor = doc.document.opCount;
    member.position.set(8, 9, 10);
    member.quaternion.setFromAxisAngle(member.up, Math.PI / 2);
    member.updateMatrixWorld(true);
    expect(doc.document.opCount).toBe(floor);
    expect(h.order).toEqual(['hold', 'load']);
    await delivery.release();
    expect((await saving).kind).toBe('saved');
    assertGlb(h.files.get('models/Belt.glb')!, doc.name);
    expect(h.order).toEqual(['hold', 'load', 'pre-export', 'write', 'thumbnail', 'document-saved', 'rescan', 'release']);
  });

  const REFUSAL = 'The document changed or was closed while preparing the GLB download. Download it again from the open document.';
  it.each([
    ['switched', 'raw'], ['disposed', 'raw'], ['switched', 'dialog'], ['disposed', 'dialog'],
  ] as const)('refuses download when the document is %s during delivery (%s)', async (change, via) => {
    const { viewer, doc } = fixture();
    const delivery = holdDelivery(0);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const downloading = via === 'raw'
      ? downloadAssetGlb(viewer, doc, doc.name)
      : downloadAssetGlbOrAsk(viewer, doc, doc.name);
    // Observe the settlement at once so a rejection is never unhandled while the hold is released.
    const settled = downloading.then(v => ({ v }), (error: unknown) => ({ error }));
    await delivery.requested;
    if (change === 'switched') Object.assign(viewer, { currentModelRoot: new Group() });
    else doc.dispose();
    await delivery.release();
    const outcome = await settled;
    expect(createUrl).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    if (via === 'raw') {
      // core/editor reports nothing itself: it rejects with the reason, and no dialog appears.
      expect('error' in outcome && outcome.error).toBeInstanceOf(GlbDownloadError);
      expect('error' in outcome && (outcome.error as Error).message).toBe(REFUSAL);
      expect(getPendingSaveDialog()).toBeNull();
    } else {
      expect(outcome).toEqual({ v: false });
      const dialog = getPendingSaveDialog();
      expect(dialog).toMatchObject({
        kind: 'save-problem', canDownload: false, reason: `GLB download failed: ${REFUSAL}`,
      });
      // Exactly one dialog: resolving it leaves none behind.
      if (dialog?.kind === 'save-problem') dialog.resolve('cancel');
      expect(getPendingSaveDialog()).toBeNull();
    }
    expect(doc.lockOwner).toBeNull();
    expect(doc.dirty).toBe(true);
    expect(h.files.size).toBe(0);
    if (change === 'disposed') documents.splice(documents.indexOf(doc), 1);
  });

  it.each(['switched', 'disposed'] as const)('abandons save when the document is %s during delivery', async (change) => {
    const { viewer, doc, saved } = fixture();
    const floor = doc.document.baselineFloor;
    const delivery = holdDelivery();
    const saving = saveDocument(viewer, doc);
    await delivery.requested;
    if (change === 'switched') Object.assign(viewer, { currentModelRoot: new Group() });
    else doc.dispose();
    await delivery.release();
    expect(await saving).toEqual({ kind: 'target-changed' });
    expect(h.order).toEqual(['hold', 'load', 'release']);
    expect(h.files.size).toBe(0);
    expect(saved).toEqual([]);
    expect(doc.dirty).toBe(true);
    expect(doc.document.baselineFloor).toBe(floor);
    expect(doc.isAutosaveSuspended).toBe(false);
    expect(isSaving(doc)).toBe(false);
    expect(doc.lockOwner).toBeNull();
    if (change === 'disposed') documents.splice(documents.indexOf(doc), 1);
  });

  it('download holds the document op queue throughout serialization', async () => {
    const { viewer, doc } = fixture();
    const exporting = deferred<void>();
    const finish = deferred<ArrayBuffer>();
    h.load.mockResolvedValueOnce({ exportAssetGlb: () => { exporting.resolve(); return finish.promise; } });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:queued-export');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const downloading = downloadAssetGlb(viewer, doc, doc.name);
    await exporting.promise;
    let entered = false;
    const queued = doc.document.runExclusive(async () => { entered = true; });
    await Promise.resolve();
    expect(entered).toBe(false);
    finish.resolve(new ArrayBuffer(0));
    expect(await downloading).toBe(true);
    await queued;
    expect(entered).toBe(true);
  });
});

describe('export warm-up follows authoring mode entry', () => {
  it.each(['editor', 'planner'])('requests warm-up on %s entry, never on plain HMI startup', (mode) => {
    const host = {
      viewer: {}, pluginsForMode: () => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] }),
      enablePlugin() {}, disablePlugin() {}, callPlugin() {}, setContext() {}, emit() {},
    } as unknown as ModeHost;
    const manager = new ModeManager(host);
    for (const id of ['hmi', 'editor', 'planner']) manager.register({ id, label: id });
    manager.setMode('hmi');
    expect(h.warm).not.toHaveBeenCalled();
    expect(h.load).not.toHaveBeenCalled();
    manager.setMode(mode);
    expect(manager.activeMode).toBe(mode);
    expect(h.warm).toHaveBeenCalledTimes(1);
  });
});
