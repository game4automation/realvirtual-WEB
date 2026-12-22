// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene, type Object3D } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { RVViewer } from '../src/core/rv-viewer';
import '../src/core/engine/rv-scene-loader';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { inlinePickPort } from './fixtures/bake-fixture';
import { getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { carryByteOrigin } from '../src/core/engine/rv-script-trust';
import { modelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { parametricStoreFor } from '../src/core/editor/rv-parametric-edit-store';
import { parametricPreviewFor } from '../src/core/editor/rv-parametric-preview-service';
import { createParametricPreviewHost } from '../src/core/editor/rv-parametric-preview';
import { createParametricPreviewInstance } from '../src/core/editor/rv-parametric-preview-instance';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setParametricParamsImpl } from '../src/core/editor/rv-parametric-command';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { ParametricParamRow } from '../src/core/hmi/rv-parametric-params-editor';
import type { ParamDef } from '../src/core/engine/rv-parametric-component';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { makeFakeLoader, OUTER_URL } from './helpers/nested-placement-fixture';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { ParametricWindowsHost } from '../src/core/hmi/ParametricWindowsHost';
import { parametricWindowsFor } from '../src/core/hmi/parametric-window-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { deferred } from './helpers/start-layout-apply-fixture';
import { flushNow } from '../src/hooks/shared-ui-ticker';

await Promise.all([
  import('../src/core/hmi/ParametricWindow'),
  import('../src/core/hmi/rv-parametric-params-editor'),
]);

const releases: (() => void)[] = [];
function parameterEditorCommitted() {
  return new Promise<void>(resolve => {
    const ready = () => {
      if (!screen.queryByRole('textbox', { name: /Length/ })) return;
      observer.disconnect(); resolve();
    };
    const observer = new MutationObserver(ready);
    releases.push(() => observer.disconnect());
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    ready();
  });
}

const def: ParamDef = { Name: 'L', Label: 'Length', Type: 'number', Min: 10, Max: 100, Step: 1, Default: 20 };
function family() {
  const node = new Group(); node.name = 'Family';
  const parts = new Group(); parts.name = '_Parts';
  const part = new Group(); part.name = 'Profile';
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); mesh.name = 'Body';
  part.add(mesh); parts.add(part); node.add(parts);
  node.userData.realvirtual = { ParametricComponent: {
    ApiVersion: 1, Params: [def], Values: { L: 20 },
    Code: "function generate(v) { return { instances: [{ part: 'Profile', name: 'Profile', positionMm: [v.L, 0, 0] }], nodes: [], messages: [] }; }",
  } };
  let index = 0; node.traverse(n => setNodeId(n, `preview-fixture-${index++}`));
  return node;
}

function fixture(loader?: GLTFLoader) {
  const model = new Group(); model.name = 'Document'; setNodeId(model, 'preview-document');
  carryByteOrigin(model, { originClass: 'local-input', sourceUrl: null });
  const scene = new Scene(); scene.add(model);
  const registry = new NodeRegistry(); const bakeRegistry = new BakeRegistry();
  const uber = new RVUberMaterial(false);
  const placements = new PlacementInstancer({ bakeRegistry: () => bakeRegistry, loader,
    uber: () => uber, pickPort: inlinePickPort });
  const frames = new Set<() => void>();
  const events = new Map<string, Set<() => void>>();
  const viewer = {
    scene, registry, bakeRegistry, placements, currentModelRoot: model, currentModelScope: null,
    currentModelUrl: 'https://example.invalid/assets/family.glb', runtime: null, simTime: 0,
    signalStore: null, transportManager: null, drives: [], getPlugin: () => undefined,
    onBeforeFrame(fn: () => void) { frames.add(fn); return () => { frames.delete(fn); }; },
    on(name: string, fn: () => void) {
      let listeners = events.get(name); if (!listeners) { listeners = new Set(); events.set(name, listeners); }
      listeners.add(fn); return () => { listeners!.delete(fn); };
    },
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, rebuildGroupedBvh() {},
    refitRaycastSubtrees() {}, rebuildIKPaths() {}, buildMeshBvhsAsync() {}, selectionManager: { select() {} },
  } as unknown as RVViewer;
  const register = (root: Object3D) => root.traverse(n => {
    registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n);
  });
  const dispose = () => { placements.clearDocument({ documentRoots: [model] }); placements.dispose(); uber.dispose(); };
  return { model, scene, registry, bakeRegistry, placements, viewer, register, frames, events, dispose };
}

afterEach(async () => {
  cleanup(); for (const release of releases.splice(0)) release();
  setActiveAssetContext(null); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); await clearCadGlbCache();
});

describe('parametric preview scene integration', () => {
  it('commits a window input through the asset command as one undo step and refreshes after undo and redo', async () => {
    const f = fixture(); const node = family(); f.model.add(node); f.register(f.model);
    Object.assign(f.viewer, { modes: { activeMode: 'editor' } });
    const doc = scratchAssetDocument(f.viewer); setActiveAssetContext({ viewer: f.viewer, doc });
    const previous = commandRegistry.get('editor.setParametricParams');
    const unregister = commandRegistry.register({
      id: 'editor.setParametricParams', label: 'Set family parameters', available: true,
      unavailableReason: 'Family unavailable', scope: 'editor', readOnly: false, toolClass: 'edit',
      argsSchema: { address: 'string', values: 'string' }, undoLabel: 'Set family parameters',
      impl: async () => setParametricParamsImpl, eagerImpl: setParametricParamsImpl,
    });
    const windows = parametricWindowsFor(f.viewer);
    try {
      expect(windows.open(f.registry.getAddressForNode(node)!)).toBeUndefined();
      render(<ParametricWindowsHost viewer={f.viewer} />);
      await act(async () => { await import('../src/core/hmi/ParametricWindow'); });
      await act(async () => { await import('../src/core/hmi/rv-parametric-params-editor'); });
      await parameterEditorCommitted();
      expect(screen.getByRole('textbox', { name: /Length/ })).toBeTruthy();
      const key = windows.getSnapshot()[0].key;
      const before = doc.toDraft().ops.length;
      const store = parametricStoreFor(f.viewer, node, doc);
      const committed = new Promise<void>(resolve => {
        let unsubscribe = () => {};
        const ready = () => {
          if (node.userData.realvirtual.ParametricComponent.Values.L !== 55 || store.getSnapshot().busy) return;
          unsubscribe(); resolve();
        };
        unsubscribe = store.subscribe(ready); releases.push(unsubscribe); ready();
      });
      fireEvent.change(screen.getByRole('textbox', { name: /Length/ }), { target: { value: '55' } });
      fireEvent.keyDown(screen.getByRole('textbox', { name: /Length/ }), { key: 'Enter' });
      fireEvent.blur(screen.getByRole('textbox', { name: /Length/ }));
      await act(async () => { await committed; });
      expect(node.userData.realvirtual.ParametricComponent.Values.L).toBe(55);
      expect(parametricStoreFor(f.viewer, node, doc).getSnapshot().busy).toBe(false);
      await doc.whenIdle();
      expect(doc.toDraft().ops).toHaveLength(before + 1);
      await act(async () => { await doc.undo(); await doc.whenIdle(); flushNow(); });
      expect((screen.getByRole('textbox', { name: /Length/ }) as HTMLInputElement).value).toBe('20');
      expect(doc.toDraft().ops).toHaveLength(before);
      expect(windows.getSnapshot()[0].key).toBe(key);
      await act(async () => { await doc.redo(); await doc.whenIdle(); flushNow(); });
      expect((screen.getByRole('textbox', { name: /Length/ }) as HTMLInputElement).value).toBe('55');
      expect(windows.getSnapshot()[0].key).toBe(key);
    } finally {
      cleanup(); windows.close(); unregister(); if (previous) commandRegistry.register(previous);
      doc.dispose(); f.dispose();
    }
  });

  it('asset preview preserves the tree, document, op log, dirty flag, export and undo; release commits one undo', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fixture(); const node = family(); f.model.add(node); f.register(f.model);
    const doc = scratchAssetDocument(f.viewer); setActiveAssetContext({ viewer: f.viewer, doc });
    const store = parametricStoreFor(f.viewer, node, doc);
    const preview = parametricPreviewFor(store);
    const before = { snapshot: doc.getSnapshot(), ops: doc.toDraft().ops, epoch: modelEditEpoch(),
      json: parseGlbChunks(await exportAssetGlb(f.model)).json };
    const host = createParametricPreviewHost(f.viewer, node, store);
    let shown = false;
    const displayed = deferred();
    const calculate = host.calculate;
    host.calculate = async (values, signal) => {
      const lease = await calculate(values, signal);
      return { release: lease.release, show() { lease.show(); shown = true; displayed.resolve(); } };
    };
    const commits: Promise<unknown>[] = [];
    const context = { viewer: f.viewer, doc, selection: [], mode: 'editor', handle: null } as CommandContext;
    const edit = vi.fn((value: number | string | boolean) => {
      preview.cancel();
      commits.push(Promise.resolve(setParametricParamsImpl.run(context, {
        address: f.registry.getAddressForNode(node)!, values: JSON.stringify({ L: value }),
      })));
    });
    try {
      render(<ParametricParamRow def={def} value={20} onDraft={L => preview.draft({ L }, () => host)} onCancel={() => preview.cancel()} onEdit={edit} />);
      const label = screen.getByTestId('rv-scrub-label');
      vi.spyOn(label, 'setPointerCapture').mockImplementation(() => {});
      vi.spyOn(label, 'releasePointerCapture').mockImplementation(() => {});
      // One unit per pixel: 20 + 44 = 64.
      fireEvent.pointerDown(label, { pointerId: 1, clientX: 0, button: 0 });
      fireEvent.pointerMove(label, { pointerId: 1, clientX: 44 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        await displayed.promise;
      });
      expect(shown).toBe(true);
      expect(edit).not.toHaveBeenCalled();
      expect(node.visible).toBe(true); // editor sources are never hidden for a preview
      expect(node.userData.realvirtual.ParametricComponent.Values).toEqual({ L: 20 });
      expect(doc.getSnapshot()).toEqual(before.snapshot); expect(doc.toDraft().ops).toEqual(before.ops);
      expect(doc.dirty).toBe(false); expect(modelEditEpoch()).toBe(before.epoch);
      expect(parseGlbChunks(await exportAssetGlb(f.model)).json).toEqual(before.json);
      const transient = f.scene.children.find(n => n.userData._rvSynthetic)!;
      expect(transient).toBeTruthy(); expect(transient.parent).toBe(f.scene);
      transient.traverse(n => {
        expect(identityIdOf(n)).toBeNull(); expect(n.userData._rvSynthetic).toBe(true);
        expect(f.registry.getPathForNode(n)).toBeNull();
      });
      fireEvent.pointerUp(label, { pointerId: 1, clientX: 44 });
      expect(edit).toHaveBeenCalledOnce();
      await Promise.all(commits); await doc.whenIdle();
      expect(doc.toDraft().ops).toHaveLength(before.ops.length + 1);
      expect(node.userData.realvirtual.ParametricComponent.Values.L).toBe(64);
      await doc.undo(); await doc.whenIdle();
      expect(node.userData.realvirtual.ParametricComponent.Values.L).toBe(20);
    } finally { preview.cancel(); doc.dispose(); f.dispose(); }
  });

  it('two users of the same layout variant: discarding preview releases only its reference', async () => {
    const loader = { loadAsync: async () => { const root = new Group(); root.name = 'Asset'; root.add(family()); return { scene: root }; } } as unknown as GLTFLoader;
    const f = fixture(loader); const ref = { catalogId: 'preview-asset', glbUrl: 'blob:rv-test/preview-asset.glb' };
    let lease: Awaited<ReturnType<typeof createParametricPreviewInstance>> | undefined;
    try {
      const baked = await f.placements.resolveBaked(ref, { overrides: {
        byAddress: { '#preview-fixture-0': { ParametricComponent: { Values: { L: 40 } } } },
      } });
      const original = f.placements.createRoot(baked);
      f.placements.materialize(original, baked, { id: 'persistent-user', label: 'Placement', catalogId: ref.catalogId });
      f.model.add(original); f.register(f.model);
      const fam = original.getObjectByName('Family')!;
      const record = { id: 'persistent-user', ...ref };
      const host = { findPlacedAncestor: () => ({ id: record.id, root: original }),
        store: { getSnapshot: () => ({ placed: [record] }) }, _placements: f.placements, _documentScope: () => null };
      const extrasBefore = JSON.stringify(fam.userData);
      const source = await LayoutPlannerPlugin.prototype.resolveParametricPreview.call(host as never, fam, { L: 40 });
      expect(source.baked).toBe(baked); expect(JSON.stringify(fam.userData)).toBe(extrasBefore);
      const epoch = modelEditEpoch(); const progress = f.placements.progress;
      lease = await createParametricPreviewInstance(f.viewer, source, () => true); lease.show();
      expect(original.visible).toBe(false); expect(baked.instances).toBe(2);
      expect(modelEditEpoch()).toBe(epoch); expect(f.placements.progress).toEqual(progress);
      const geometry = baked.chunks[0].geometry; const dispose = vi.spyOn(geometry, 'dispose');
      f.placements.modelCache.invalidate(ref.glbUrl); // cache retirement, while both users still own it
      expect(baked.retired).toBe(true); expect(baked.disposed).toBe(false);
      lease.release(); lease.release();
      expect(original.visible).toBe(true); expect(baked.instances).toBe(1);
      expect(dispose).not.toHaveBeenCalled(); expect(baked.disposed).toBe(false);
      expect(f.bakeRegistry.instanceOf(original)?.chunks[0].geometry).toBe(geometry);
      f.placements.release(original);
      expect(baked.disposed).toBe(true); expect(dispose).toHaveBeenCalledOnce();
    } finally { lease?.release(); f.dispose(); }
  });

  it('nested previews keep identity and registration out of the document and leave the main queue alone', async () => {
    const { loader } = makeFakeLoader(); const f = fixture(loader);
    let lease: Awaited<ReturnType<typeof createParametricPreviewInstance>> | undefined;
    try {
      const baked = await f.placements.resolveBaked({ catalogId: 'outer-preview', glbUrl: OUTER_URL });
      const original = new Group(); f.model.add(original); f.register(f.model);
      const epoch = modelEditEpoch(); const progress = f.placements.progress;
      lease = await createParametricPreviewInstance(f.viewer, { baked, original, pivot: false, overlay: false }, () => true);
      lease.show();
      const root = f.scene.children.find(n => n.userData._rvSynthetic)!;
      expect(root.getObjectByName('Slide')).toBeTruthy();
      root.traverse(n => { expect(identityIdOf(n)).toBeNull(); expect(getNodeId(n)).toBeNull(); expect(f.registry.getPathForNode(n)).toBeNull(); });
      expect(f.bakeRegistry.stats().instances).toBe(0);
      expect(f.placements.progress).toEqual(progress); expect(modelEditEpoch()).toBe(epoch);
      lease.release(); expect(baked.instances).toBe(0);
      for (const entry of f.placements.modelCache.knownEntries()) {
        expect(f.placements.modelCache.peekBaked(entry.key)?.instances).toBe(0);
      }
    } finally { lease?.release(); f.dispose(); }
  });

  it('refuses an incomplete nested preview and releases its instance without retiring the cached asset', async () => {
    const { loader } = makeFakeLoader(); const f = fixture(loader);
    try {
      f.placements.maxPlacementsPerLoad = 0;
      const baked = await f.placements.resolveBaked({ catalogId: 'outer-preview', glbUrl: OUTER_URL });
      const original = new Group(); f.model.add(original);
      const epoch = modelEditEpoch();
      await expect(createParametricPreviewInstance(f.viewer, { baked, original, pivot: false, overlay: false }, () => true))
        .rejects.toThrow('Preview exceeds the placement limit');
      expect(baked.instances).toBe(0); expect(baked.retired).toBe(false); expect(baked.disposed).toBe(false);
      expect(f.scene.children.some(n => n.userData._rvSynthetic)).toBe(false);
      expect(original.visible).toBe(true); expect(modelEditEpoch()).toBe(epoch);
    } finally { f.dispose(); }
  });

  it('tears down a queued asset preview when the document context changes', () => {
    const f = fixture(); const node = family(); f.model.add(node); f.register(f.model);
    const doc = scratchAssetDocument(f.viewer); setActiveAssetContext({ viewer: f.viewer, doc });
    const store = parametricStoreFor(f.viewer, node, doc); const preview = parametricPreviewFor(store);
    try {
      preview.draft({ L: 70 }, () => createParametricPreviewHost(f.viewer, node, store));
      expect(f.frames.size).toBe(1);
      setActiveAssetContext(null);
      expect(store.getSnapshot().previewing).toBe(false); expect(store.getSnapshot().draft.L).toBe(20);
      expect(f.frames.size).toBe(0); expect(doc.dirty).toBe(false); expect(doc.toDraft().ops).toHaveLength(0);
    } finally { preview.cancel(); doc.dispose(); f.dispose(); }
  });
});
