// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Scene, type Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { buildInitContext } from '../src/core/engine/rv-init-context';
import { initializeComponents, runOnSceneReady, type DeferredLogic } from '../src/core/engine/rv-scene-loader';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { registerComponent, type RVComponent } from '../src/core/engine/rv-component-registry';
import { directionToGltfAxis, DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { registerCadProvider } from '../src/core/editor/rv-cad-provider';
import { encodeByteGlb } from './helpers/native-byte-glb';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { memoryCacheStorage } from './helpers/memory-cache-api';

// Entirely synthetic, source-defined data. No CAD/USD fixture or project files.
function bytes() {
  const positions = new Float32Array([0, 0, 0, 0.1, 0, 0, 0, 0.1, 0]);
  return encodeByteGlb({ asset: { version: '2.0' }, scene: 0,
    scenes: [{ nodes: [0] }], nodes: [
      { name: 'Imported', children: [1, 3] },
      { name: 'Joint', children: [2], extras: { realvirtual: { Drive: {
        Direction: 'RotationY', StartPosition: 35, UseLimits: true, LowerLimit: -90, UpperLimit: 90,
      } } } },
      { name: 'Body', translation: [1, 0, 0], mesh: 0 },
      { name: 'Feature', extras: { realvirtual: { ImportLazyProbe: {} } } },
    ], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: positions.byteLength }], bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0.1, 0.1, 0] }],
  }, new Uint8Array(positions.buffer));
}

function host() {
  const scene = new Scene(), model = new Group(); model.name = 'Asset'; scene.add(model);
  const registry = new NodeRegistry(); registry.registerNode('Asset', model);
  const signalStore = new SignalStore();
  const liveListeners = new Set<object>(), logicRoots = new Set<Object3D>();
  const deferred: DeferredLogic[] = [];
  let disposed = 0;
  const transportManager = { sensors: [], surfaces: [], sources: [] as { node: Object3D; dispose(): void }[], sinks: [], grips: [], gripTargets: [], notifyTopologyChanged() {} };
  const viewer = { scene, registry, signalStore, transportManager, currentModelRoot: model,
    drives: [], logicRunState: 'gated', markRenderDirty() {}, markShadowsDirty() {}, emit() {},
    on: () => () => {}, registerDeferredLogic(entry: DeferredLogic) { deferred.push(entry); }, rebuildGroupedBvh() {},
    logicEngine: { addSubtree: (root: Object3D) => { logicRoots.add(root); }, removeSubtree: (root: Object3D) => { logicRoots.delete(root); } },
    initContext: () => buildInitContext({ scene, registry, signalStore, transportManager: transportManager as never }),
  } as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  Object.assign(viewer, { features });
  let activated = false;
  features.define({ id: 'import-lazy-probe', label: 'Import lazy probe', origin: 'core',
    activation: ['component:ImportLazyProbe'], load: async () => ({ activate() {
      activated = true;
      class Probe implements RVComponent {
        isOwner = true;
        constructor(public node: Object3D) {}
        init() { liveListeners.add(this); transportManager.sources.push(this); }
        dispose() { liveListeners.delete(this); disposed++; }
      }
      registerComponent({ type: 'ImportLazyProbe', schema: {}, create: node => new Probe(node) });
    } }) });
  return { viewer, registry, model, features, activated: () => activated, deferred, liveListeners, logicRoots, disposed: () => disposed };
}

const cadlink = { File: 'synthetic.simready', Sha256: 'synthetic-revive', Quality: 'usd', Converter: 'connect' as const,
  ImportScaleFactor: 1, ZIsUpVector: false };
const origin = { v: 1 as const, kind: 'test-source', revision: 'fixed' };

beforeEach(() => {
  vi.stubGlobal('caches', memoryCacheStorage());
  class NodeFileReader {
    result: ArrayBuffer | null = null;
    onloadend?: () => void;
    onerror?: (error: unknown) => void;
    readAsArrayBuffer(blob: Blob): void {
      void blob.arrayBuffer().then(bytes => { this.result = bytes; this.onloadend?.(); }).catch(error => this.onerror?.(error));
    }
  }
  vi.stubGlobal('FileReader', NodeFileReader);
});
afterEach(async () => { registerCadProvider('simready', null); await clearCadGlbCache(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('importCad component lifecycle (plan-2632 P2)', () => {
  it('awaits lazy types and revives Drive immediately; undo/redo and replay keep pose and ids', async () => {
    const first = host(), doc = scratchAssetDocument(first.viewer);
    expect(first.activated()).toBe(false);
    const path = await doc.importCad({ glb: bytes(), cadlink }, { origin });
    expect(first.activated()).toBe(true);
    expect(first.registry.getComponentsAt(`${path}/Feature`).map(([type]) => type)).toContain('ImportLazyProbe');
    expect(first.deferred).toHaveLength(1);
    const firstDeferred = first.deferred[0];
    expect(firstDeferred.pending.map(({ type }) => type)).toContain('ImportLazyProbe');
    expect(first.viewer.transportManager!.sources).toHaveLength(0);
    expect(first.liveListeners.size).toBe(0);
    // Simulate release of the collected gate, including the viewer's late-init pass.
    for (const d of first.deferred.splice(0)) {
      initializeComponents(d.pending, d.context);
      runOnSceneReady(d.pending, d.context);
    }
    expect(first.viewer.transportManager!.sources).toHaveLength(1);
    expect(first.liveListeners.size).toBe(1);
    const drive = first.viewer.drives[0];
    expect(drive.currentPosition).toBe(35);
    const body = first.registry.getNode(`${path}/Joint/Body`)!;
    first.model.updateMatrixWorld(true);
    const pose = body.matrixWorld.toArray();
    const ids: string[] = [];
    first.registry.getNode(path)!.traverse(n => ids.push(identityIdOf(n)!));
    const axis = directionToGltfAxis(DriveDirection.RotationY);
    expect(drive.node.quaternion.y).toBeCloseTo(axis.y * Math.sin(35 * Math.PI / 360), 10);
    const ops = JSON.parse(JSON.stringify(doc.toDraft().ops));
    expect(ops[0].origin).toEqual(origin);
    await doc.undo();
    expect(first.registry.getNode(path)).toBeNull();
    expect(first.viewer.drives).toHaveLength(0);
    expect(first.viewer.transportManager!.sources).toHaveLength(0);
    expect(first.liveListeners.size).toBe(0);
    expect(first.logicRoots.size).toBe(0);
    expect(first.disposed()).toBe(1);
    await doc.redo();
    expect(first.viewer.drives).toHaveLength(1);
    expect(first.deferred).toHaveLength(1);
    expect(first.deferred[0]).not.toBe(firstDeferred);
    expect(first.deferred[0].pending.map(({ type }) => type)).toContain('ImportLazyProbe');
    expect(first.viewer.transportManager!.sources).toHaveLength(0);
    expect(first.liveListeners.size).toBe(0);
    for (const d of first.deferred.splice(0)) {
      initializeComponents(d.pending, d.context);
      runOnSceneReady(d.pending, d.context);
    }
    expect(first.viewer.transportManager!.sources).toHaveLength(1);
    expect(first.liveListeners.size).toBe(1);
    expect(first.logicRoots.size).toBe(1);
    first.model.updateMatrixWorld(true);
    expect(body.matrixWorld.toArray()).toEqual(pose);
    const saved = await exportAssetGlb(first.registry.getNode(path)!, 'synthetic');
    const reload = host(), reloadedDoc = scratchAssetDocument(reload.viewer);
    const reloadPath = await reloadedDoc.importCad({ glb: saved, cadlink: { ...cadlink, Sha256: 'synthetic-saved' } });
    reload.model.updateMatrixWorld(true);
    expect(reload.registry.getNode(`${reloadPath}/Joint/Body`)!.matrixWorld.toArray()).toEqual(pose);
    reloadedDoc.dispose();
    await doc.undo();
    expect(first.viewer.drives).toHaveLength(0);
    doc.executor.flushTrash();
    expect(first.viewer.drives).toHaveLength(0);
    expect(first.liveListeners.size).toBe(0);
    expect(first.logicRoots.size).toBe(0);
    expect(first.viewer.transportManager!.sources).toHaveLength(0);
    expect(first.disposed()).toBe(2);
    doc.dispose();

    const next = host(), restored = scratchAssetDocument(next.viewer);
    await restored.replayOps(ops);
    expect(next.activated()).toBe(true);
    expect(next.registry.getComponentsAt(`${path}/Feature`).map(([type]) => type)).toContain('ImportLazyProbe');
    next.model.updateMatrixWorld(true);
    const replayIds: string[] = [];
    next.registry.getNode(path)!.traverse(n => replayIds.push(identityIdOf(n)!));
    expect(replayIds).toEqual(ids);
    expect(next.registry.getNode(`${path}/Joint/Body`)!.matrixWorld.toArray()).toEqual(pose);
    restored.dispose();
  });

  it('initializes every component in a source-defined import with more than 100 components', async () => {
    const h = host(), doc = scratchAssetDocument(h.viewer);
    const count = 128;
    const glb = encodeByteGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
      nodes: [{ name: 'Many', children: Array.from({ length: count }, (_v, i) => i + 1) },
        ...Array.from({ length: count }, (_v, i) => ({ name: `Feature${i}`, extras: { realvirtual: { ImportLazyProbe: {} } } }))] });
    const started = performance.now();
    const path = await doc.importCad({ glb, cadlink: { ...cadlink, Sha256: 'many-synthetic' } });
    console.info(`[plan-2632 P2] importCad with ${count} components: ${(performance.now() - started).toFixed(1)} ms`);
    const ids = new Set<string>();
    h.registry.getNode(path)!.traverse(n => ids.add(identityIdOf(n)!));
    expect(ids.size).toBe(count + 1);
    for (let i = 0; i < count; i++) expect(h.registry.getComponentsAt(`${path}/Feature${i}`).map(([type]) => type)).toContain('ImportLazyProbe');
    doc.dispose();
  });

  it('passes the serialized origin to a provider after cache eviction, without an imported tree', async () => {
    const first = host(), doc = scratchAssetDocument(first.viewer);
    await doc.importCad({ glb: bytes(), cadlink }, { origin });
    const ops = JSON.parse(JSON.stringify(doc.toDraft().ops)); doc.dispose();
    await clearCadGlbCache();
    const retessellate = vi.fn(async () => bytes());
    registerCadProvider('simready', { importFile: async () => { throw new Error('not a file source'); }, retessellate });
    const next = host(), restored = scratchAssetDocument(next.viewer);
    await restored.replayOps(ops);
    expect(retessellate).toHaveBeenCalledWith(cadlink, { modelRoot: next.model, viewer: next.viewer }, origin);
    expect(restored.executor.takeMissingCadGeometry()).toEqual([]);
    restored.dispose();
  });

  it('waits before attaching nodes and rejects a document switch during feature activation', async () => {
    const h = host(), doc = scratchAssetDocument(h.viewer);
    let release!: () => void;
    vi.spyOn(h.features, 'ensureForComponentTypes').mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const pending = doc.importCad({ glb: bytes(), cadlink });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(h.model.children).toHaveLength(0);
    Object.assign(h.viewer, { currentModelRoot: new Group() });
    release();
    // Executor failures are reported by the document; the abandoned root stays untouched.
    await pending.catch(() => {});
    expect(h.model.children).toHaveLength(0);
    doc.dispose();
  });

  it('serializes names for concurrent imports blocked on feature activation, including undo and replay', async () => {
    const h = host(), doc = scratchAssetDocument(h.viewer);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ensure = vi.spyOn(h.features, 'ensureForComponentTypes').mockImplementation(() => gate);
    const prepared = vi.spyOn(doc.executor, 'provideCadPayload');
    const first = doc.importCad({ glb: bytes(), cadlink }, { name: 'Part' });
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    const second = doc.importCad({ glb: bytes(), cadlink }, { name: 'Part' });
    await vi.waitFor(() => expect(prepared).toHaveBeenCalledTimes(2));
    expect(h.model.children).toHaveLength(0);
    release();
    const paths = await Promise.all([first, second]);
    expect(new Set(paths).size).toBe(2);
    for (const path of paths) expect(h.registry.getNode(path)).toBeTruthy();
    const ops = JSON.parse(JSON.stringify(doc.toDraft().ops));
    await doc.undo(); expect(h.registry.getNode(paths[1])).toBeNull();
    expect(h.registry.getNode(paths[0])).toBeTruthy();
    await doc.redo(); expect(h.registry.getNode(paths[1])).toBeTruthy();
    const next = host(), replay = scratchAssetDocument(next.viewer);
    await replay.replayOps(ops);
    for (const path of paths) expect(next.registry.getNode(path)).toBeTruthy();
    replay.dispose(); doc.dispose();
  });
});
