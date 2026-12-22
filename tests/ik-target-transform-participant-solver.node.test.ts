// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 Phase 1 (9.3, R6) — a path point moved by a plain `transformNode`
 * op (what `editor.transform` and the asset editor's gizmo send) is re-solved
 * by the IKTarget participant with the REAL authoring solve against the world
 * pose the point will have: the stored angles are exactly the configuration
 * whose TCP is that pose. Same addressed-robot rig as `ik-edit-external-pose`,
 * with the FK oracle as the solver.
 */
import { beforeEach, afterEach, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { Object3D, Quaternion, Scene, Vector3 } from 'three';
import { Document, NodeIO } from '@gltf-transform/core';
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { fkOracleProvider } from './helpers/robot-fk-oracle';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createRuntimeNode, initSubtree } from '../src/core/engine/rv-scene-loader';
import type { RVViewer } from '../src/core/rv-viewer';

let doc: RvDocument | null = null;
let path: RVIKPath | null = null;
afterEach(() => {
  path?.dispose(); path = null; doc?.dispose(); doc = null;
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  releaseAllAxes(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

it('a moved point stores the angles whose TCP is its new world pose; undo restores the taught ones', async () => {
  vi.stubGlobal('window', new EventTarget());
  const scene = new Scene(); scene.name = 'Project';
  const tree = addressedRobotTree();
  const sourceRobot = tree.children[0];
  sourceRobot.remove(sourceRobot.getObjectByName('ExistingPath')!);
  Object.assign(sourceRobot.userData.realvirtual.RobotIK, { a1: 0, a2: 0, b: 0, c1: .1, c2: .2, c3: .1, c4: .1 });
  const taught = [20, -15, 25, 10, -20, 15];
  const moved = [-15, 20, -10, 15, 5, -20];
  const sourcePath = new Object3D(); sourcePath.name = 'Path'; setNodeId(sourcePath, 'nid-path');
  sourcePath.position.set(.25, .125, -.1);
  sourcePath.userData.realvirtual = { ...sourcePath.userData.realvirtual, IKPath: {
    RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: 'plc-robot#nid-addressed-robot' },
    Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: '#nid-target' }] } };
  const gltf = new Document(); const buffer = gltf.createBuffer();
  const positions = gltf.createAccessor().setType('VEC3').setArray(new Float32Array([0, 0, 0, .1, 0, 0, 0, .1, 0])).setBuffer(buffer);
  const mesh = gltf.createMesh().addPrimitive(gltf.createPrimitive().setAttribute('POSITION', positions));
  const encode = (node: Object3D): ReturnType<Document['createNode']> => {
    const result = gltf.createNode(node.name).setTranslation(node.position.toArray()).setRotation(node.quaternion.toArray()).setScale(node.scale.toArray()).setExtras(node.userData);
    if (node.name === 'Body') result.setMesh(mesh);
    for (const child of node.children) result.addChild(encode(child));
    return result;
  };
  gltf.createScene().addChild(encode(tree));
  const data = await new NodeIO().writeBinary(gltf);
  const loaded = await loadBakedGLB('participant.glb', new Scene(), { data: data.slice().buffer });
  const placementRoot = new Object3D(); placementRoot.name = 'RobotOne'; placementRoot.position.x = 1;
  setNodeId(placementRoot, 'plc-robot'); scene.add(placementRoot, sourcePath);
  const bakeRegistry = new BakeRegistry();
  const instancer = new PlacementInstancer({ bakeRegistry: () => bakeRegistry, uber: () => null, isWebGPU: () => false });
  const instance = instancer.materialize(placementRoot, loaded.bakedAsset!, { id: 'plc-robot', label: 'RobotOne', catalogId: 'synthetic', pivot: true });
  const registry = new NodeRegistry(); registry.registerDocument(scene);
  registry.registerOccurrence(placementRoot, 'plc-robot');
  const init = { registry, scene, signalStore: loaded.signalStore, transportManager: loaded.transportManager };
  initSubtree(placementRoot, { ...init, aliases: instance.aliases });
  initSubtree(sourcePath, init);
  const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  path = registry.getAll<RVIKPath>('IKPath')[0].instance;
  const chain = robot.getJointChain()!;
  scene.updateMatrixWorld(true);
  const tcp = (angles: number[]) => { const fk = chainFk(chain, angles).tcp; return { pos: new Vector3(...fk.pos).applyMatrix4(robot.node.matrixWorld), quat: fk.quat }; };
  const parentInverse = sourcePath.matrixWorld.clone().invert();
  const start = tcp(taught);
  const targetNode = createRuntimeNode(init, { parentPath: registry.getPathForNode(sourcePath)!, name: 'Target',
    position: start.pos.clone().applyMatrix4(parentInverse).toArray(), quaternion: [...start.quat], scale: [1, 1, 1],
    components: { IKTarget: { AxisPos: taught } } }, 'nid-target')!;
  path.rebuildTargets(registry);
  const target = registry.componentOn<RVIKTarget>(targetNode, 'IKTarget')!;
  const oracle = fkOracleProvider(chain); oracle.teach(taught); oracle.teach(moved); ikSolverRegistry.register(oracle);
  const solves = vi.spyOn(oracle, 'solveCobot');

  const viewer = { scene, registry, currentModelRoot: scene, signalStore: loaded.signalStore, documentOpenId: 'd', _loadGeneration: 0,
    whenSceneReady: async () => {}, markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {}, getPlugin: () => true,
    selectionManager: { getSnapshot: () => ({ nodes: [], selectedPaths: [], primaryNode: null, primaryPath: null }) },
    renderer: { domElement: { style: {} } }, controls: { enabled: true }, features: { ensure: async () => {} },
  } as unknown as RVViewer;
  activateRobotTools(viewer);
  doc = new RvDocument({ id: 'p', name: 'P', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });

  // The new pose in the point's parent frame — exactly what editor.transform sends (no scale).
  const goal = tcp(moved);
  const local = goal.pos.clone().applyMatrix4(parentInverse);
  const parentQuat = sourcePath.getWorldQuaternion(new Quaternion());
  const localQuat = parentQuat.clone().invert().multiply(new Quaternion(...goal.quat));
  const prev = { position: targetNode.position.toArray() as [number, number, number], quaternion: targetNode.quaternion.toArray() as [number, number, number, number] };
  await doc.applyOp({ id: 'mv', ts: Date.now(), schemaV: 1, kind: 'transformNode', nodePath: registry.getPathForNode(targetNode)!,
    transform: { position: local.toArray() as [number, number, number], quaternion: localQuat.toArray() as [number, number, number, number] }, prev });

  expect(doc.ops).toHaveLength(1);
  expect(targetNode.userData.realvirtual.IKTarget.AxisPos.map((v: number) => +v.toFixed(6))).toEqual(moved);
  expect(target.AxisPos.map(v => +v.toFixed(6))).toEqual(moved);
  expect(new Vector3().setFromMatrixPosition(targetNode.matrixWorld).distanceTo(goal.pos)).toBeLessThan(1e-9);
  const solveCount = solves.mock.calls.length;
  expect(solveCount).toBeGreaterThan(0);
  await doc.undo();
  expect(targetNode.userData.realvirtual.IKTarget.AxisPos).toEqual(taught);
  expect(target.AxisPos).toEqual(taught);
  await doc.redo();
  expect(target.AxisPos.map(v => +v.toFixed(6))).toEqual(moved);
  expect(solves.mock.calls.length).toBe(solveCount);
});
