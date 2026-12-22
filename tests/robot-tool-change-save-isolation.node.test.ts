// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Actual baked fixtures and all public save entry points, with an in-memory CAS backend.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Scene } from 'three';
import { RVRobotToolChange } from '../../realvirtual-WebViewer-Private~/src/robotics/rv-robot-tool-change';
import { toolTcpProvider } from '../../realvirtual-WebViewer-Private~/src/robotics/rv-robot-tool-tcp-provider';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { requestToolChange } from '../src/core/engine/rv-robot-tool-change-port';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { robotToolsViewer } from './helpers/robot-fk-oracle';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { installGlbFileReader, robotDerivedTcpFixture } from './helpers/robot-derived-tcp-fixture';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import type { ComposedFrame } from '../src/core/engine/rv-glb-compose';

const state = vi.hoisted(() => ({ store: null as SceneStore | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: async () => null, dropSceneGlbBody: async () => {},
  sceneGlbBodyRevision: async () => null, writeSceneGlbBody: async () => ({ revision: 'draft', target: 'opfs' }),
}));
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  installGlbFileReader(); setRobotToolTcpProvider(toolTcpProvider);
});
afterEach(() => {
  setActiveEditTarget(null); state.store?.dispose(); state.store = null;
  setRobotToolTcpProvider(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetProblemsForTests();
});

async function capture(mode: 'authored' | 'coupled' | 'pinned') {
  const f = await robotDerivedTcpFixture(true);
  let runtime: RVRobotToolChange | undefined;
  try {
    await f.attach();
    // The fixture materialises placements through its test host. Supply the
    // same two resolved frame records the real viewer holds for flat export.
    const frames = [f.robot.node, f.socket].map((referenceNode, i) => ({
      referenceNode, subtreeRoot: referenceNode, sha256: '', url: '',
      occurrence: i ? 'robot/socket' : 'robot', parentOccurrence: i ? 'robot' : '', depth: i + 1,
      assetId: i ? 'tool' : 'robot', sourceKey: i ? 'tool' : 'robot', sizeBytes: 0,
      ownSignatureState: 'none', effectiveState: 'none', signaturePresent: false,
      renamedNodes: new Map(), gltfNodeIndices: new Map(), gltfNodeNames: [], updated: false,
    } as ComposedFrame));
    const viewer = Object.assign(robotToolsViewer(f.loaded, f.host.scene), f.host, {
      currentModelRoot: f.loaded.root, currentModelScope: null, lastLoadResult: f.loaded,
      getPlugin: () => undefined,
    });
    viewer.lastLoadResult = { ...f.loaded, composition: { ...f.loaded.composition, frames } } as typeof f.loaded;
    const parents = new Map<unknown, unknown>(), indices = new Map<unknown, number[]>();
    f.loaded.root.traverse(node => {
      parents.set(node, node.parent);
      const geometry = (node as import('three').Mesh).geometry;
      if (geometry?.index) indices.set(geometry, Array.from(geometry.index.array));
    });
    const authored = JSON.stringify(f.robot.node.userData.realvirtual);
    runtime = new RVRobotToolChange(f.registry, f.loaded.root, () => 'continuous');
    const outputs = async () => {
      const project = installFakeDocumentProject();
      const store = state.store = new SceneStore(viewer);
      try {
        store.markGlbActive('ownership.glb', 'Tool change'); store.adoptProjectedBaseBytes(f.files.get('world')!);
        const livePose = f.socket.matrix.elements.slice();
        const editor = new Uint8Array(await exportAssetGlb(f.robot.node, undefined, undefined, undefined, { registry: f.registry }));
        const scene = await store.exportSceneGlb();
        const embedded = await store.exportSceneGlb({ embedReferences: true });
        expect(await store.save()).toBe('saved');
        const saved = project.files.get('Tool change.glb')!.slice();
        await store.saveAs('Tool change copy');
        const saveAs = project.files.get('Tool change copy.glb')!.slice();
        expect(f.socket.matrix.elements).toEqual(livePose);
        return { editor, scene, embedded, saved, saveAs };
      } finally { store.dispose(); state.store = null; project.restore(); }
    };
    const baseline = await outputs();
    if (mode !== 'authored') {
      const seat = f.registry.getNodeByAddress('other-socket', 'robot')!;
      expect(requestToolChange(f.robot, seat, 'release')).toEqual({ ok: true });
      if (mode === 'coupled') expect(requestToolChange(f.robot, seat, 'take')).toEqual({ ok: true });
    }
    const actual = await outputs();
    expect(JSON.stringify(f.robot.node.userData.realvirtual)).toBe(authored);
    f.loaded.root.traverse(node => {
      expect(node.parent).toBe(parents.get(node));
      const geometry = (node as import('three').Mesh).geometry;
      if (geometry?.index) expect(Array.from(geometry.index.array)).toEqual(indices.get(geometry));
    });
    // An embedded export reloads through the real recipe, including its bake.
    const loaded = await loadBakedGLB('roundtrip.glb', new Scene(), { data: actual.embedded.slice().buffer as ArrayBuffer, loadKinematicsSidecar: false });
    expect(loaded.registry.getAll('RobotIK')).toHaveLength(1);
    return { baseline, actual };
  } finally {
    runtime?.dispose(); state.store?.dispose(); state.store = null; f.dispose();
  }
}

it.each(['coupled', 'pinned'] as const)('editor save, scene save/save-as and embedded export/reload are byte-identical with a %s tool', async mode => {
  const { baseline, actual } = await capture(mode);
  for (const entry of ['editor', 'scene', 'embedded', 'saved', 'saveAs'] as const) expect(actual[entry], entry).toEqual(baseline[entry]);
  expect(parseGlbChunks(actual.embedded).json).toEqual(parseGlbChunks(baseline.embedded).json);
}, 120_000);
