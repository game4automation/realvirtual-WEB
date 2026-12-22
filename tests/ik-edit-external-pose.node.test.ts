// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { Euler, Object3D, PerspectiveCamera, Quaternion, Scene, Vector3 } from 'three';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { ikEditStore, type PoseField } from '../src/core/hmi/ik-edit-store';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { fkOracleProvider } from './helpers/robot-fk-oracle';
import type { RVViewer } from '../src/core/rv-viewer';
import { Document, NodeIO } from '@gltf-transform/core';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { applyLocalPose } from '../src/core/engine/rv-node-transform';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createRuntimeNode, initSubtree } from '../src/core/engine/rv-scene-loader';
import { freezeStaticMatrices } from '../src/core/engine/rv-freeze-static';

const state = vi.hoisted(() => ({ store: null as RvDocument | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store && Object.assign(state.store, { document: state.store, isTransient: () => false }) }));
let plugin: IKTargetEditPlugin | null = null;
let path: RVIKPath | null = null;
afterEach(() => {
  plugin?.dispose(); plugin = null; path?.dispose(); path = null;
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  releaseAllAxes(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  state.store?.dispose(); state.store = null;
});

it.each(['live', 'frozen-numeric', 'frozen-refresh'])('re-solves successive external target pose fields after unreachable intermediate poses (%s)', async mode => {
  const frozen = mode !== 'live';
  vi.stubGlobal('window', new EventTarget());
  const scene = new Scene(); scene.name = 'Project';
  const tree = addressedRobotTree();
  const sourceRobot = tree.children[0];
  sourceRobot.remove(sourceRobot.getObjectByName('ExistingPath')!);
  Object.assign(sourceRobot.userData.realvirtual.RobotIK, { a1: 0, a2: 0, b: 0, c1: .1, c2: .2, c3: .1, c4: .1 });
  const original = [20, -15, 25, 10, -20, 15];
  const moved = [-15, 20, -10, 15, 5, -20];
  const sourcePath = new Object3D(); sourcePath.name = 'Path'; setNodeId(sourcePath, 'nid-path'); tree.add(sourcePath);
  sourcePath.position.set(.25, .125, -.1);
  sourcePath.userData.realvirtual = { ...sourcePath.userData.realvirtual, IKPath: {
    RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: 'plc-robot#nid-addressed-robot' },
    Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: '#nid-target' }] } };
  const doc = new Document(); const buffer = doc.createBuffer();
  const positions = doc.createAccessor().setType('VEC3').setArray(new Float32Array([0, 0, 0, .1, 0, 0, 0, .1, 0])).setBuffer(buffer);
  const mesh = doc.createMesh().addPrimitive(doc.createPrimitive().setAttribute('POSITION', positions));
  function encode(node: Object3D): ReturnType<Document['createNode']> {
    const result = doc.createNode(node.name).setTranslation(node.position.toArray()).setRotation(node.quaternion.toArray()).setScale(node.scale.toArray()).setExtras(node.userData);
    if (node.name === 'Body') result.setMesh(mesh);
    for (const child of node.children) result.addChild(encode(child));
    return result;
  }
  tree.remove(sourcePath);
  doc.createScene().addChild(encode(tree));
  const data = await new NodeIO().writeBinary(doc);
  const loaded = await loadBakedGLB('ik-edit.glb', new Scene(), { data: data.slice().buffer });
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
  const robotNode = robot.node;
  path = registry.getAll<RVIKPath>('IKPath')[0].instance;
  expect(path.robot).toBe(robot);
  const chain = robot.getJointChain()!;
  const initial = chainFk(chain, original).tcp;
  const initialPos = new Vector3(...initial.pos).applyMatrix4(robotNode.matrixWorld);
  scene.updateMatrixWorld(true);
  const parentWorld = sourcePath.matrixWorld.clone();
  const parentInverse = parentWorld.clone().invert();
  const initialLocalPos = initialPos.clone().applyMatrix4(parentInverse);
  if (frozen) freezeStaticMatrices(scene);
  const targetNode = createRuntimeNode(init, { parentPath: registry.getPathForNode(sourcePath)!, name: 'Target',
    position: initialLocalPos.toArray(), quaternion: [...initial.quat], scale: [1, 1, 1], components: { IKTarget: { AxisPos: original } } }, 'nid-target')!;
  path.rebuildTargets(registry);
  const target = path.targets[0];
  expect(target.node).toBe(targetNode);
  expect(registry.storedComponent(sourcePath, '#nid-target', 'IKTarget')).toBe(target);
  expect(registry.docOccurrenceOf(targetNode)).toBe('');
  expect(registry.docOccurrenceOf(robotNode)).toBe('plc-robot');
  const initialOracle = fkOracleProvider(chain); initialOracle.teach(original); ikSolverRegistry.register(initialOracle);
  const snapshot = { nodes: [targetNode], primaryNode: targetNode,
    selectedPaths: [registry.getPathForNode(targetNode)!], primaryPath: registry.getPathForNode(targetNode)! };
  const events = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (type: string, payload: unknown) => { for (const cb of events.get(type) ?? []) cb(payload); };
  const camera = new PerspectiveCamera(); const point = new Vector3().setFromMatrixPosition(targetNode.matrixWorld);
  camera.position.copy(point).add(new Vector3(1, 1, 2)); camera.lookAt(point); camera.updateMatrixWorld(true);
  const viewer = { scene, registry, camera, whenSceneReady: async () => {}, signalStore: loaded.signalStore, markRenderDirty() {}, selectionManager: { getSnapshot: () => snapshot },
    renderer: { domElement: { style: {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }), setPointerCapture() {} } }, controls: { enabled: true },
    on(type: string, cb: (payload: unknown) => void) {
      if (!events.has(type)) events.set(type, new Set()); events.get(type)!.add(cb);
      return () => events.get(type)!.delete(cb);
    }, emit,
  } as unknown as RVViewer;
  state.store = new RvDocument({ id: 'ik-edit', name: 'IK edit', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
  Object.assign(viewer, { getPlugin: () => true, features: { ensure: async () => {} } });
  activateRobotTools(viewer); pointEditorDocument.refusal = () => undefined;
  plugin = new IKTargetEditPlugin(); plugin.init(viewer); plugin.onModelLoaded(); emit('selection-changed', snapshot);
  const projected = point.clone().project(camera);
  expect(() => robotTools.current!.pointMarkers.hover({ buttons: 1 } as PointerEvent)).not.toThrow();
  robotTools.current!.pointMarkers.press({ button: 0, pointerId: 0,
    clientX: (projected.x + 1) * 320, clientY: (1 - projected.y) * 240,
    preventDefault() {}, stopImmediatePropagation() {} } as unknown as PointerEvent, null);
  const oracle = fkOracleProvider(chain); const desired = oracle.teach(moved); ikSolverRegistry.register(oracle);
  const solveCobot = vi.spyOn(oracle, 'solveCobot');
  const solvePieper = vi.spyOn(oracle, 'solvePieper');
  const p = new Vector3(...desired.pos).applyMatrix4(robotNode.matrixWorld);
  const e = new Euler().setFromQuaternion(new Quaternion(...desired.quat), 'XYZ');
  const values = [p.x * 1000, p.y * 1000, p.z * 1000, ...[e.x, e.y, e.z].map(v => v * 180 / Math.PI)];
  const fields: PoseField[] = ['x', 'y', 'z', 'rx', 'ry', 'rz'];
  if (frozen) {
    // A local edit of a previously activated target can precede the next render.
    // Re-freeze it as the viewer does after integrating scene content: the
    // movable marker survives, but neither Three.js auto-update flag does.
    targetNode.matrixAutoUpdate = false;
    targetNode.matrixWorldAutoUpdate = false;
    const staleWorld = targetNode.matrixWorld.clone();
    targetNode.position.copy(p).applyMatrix4(parentInverse);
    targetNode.quaternion.fromArray(desired.quat);
    targetNode.updateMatrix();
    scene.updateMatrixWorld(true);
    expect(targetNode.matrixWorld.equals(staleWorld)).toBe(true);
    if (mode === 'frozen-numeric') {
      ikEditStore.getController()!.setPose('rz', values[5]);
      await vi.waitFor(() => expect((plugin as unknown as { _poseEditPending: boolean })._poseEditPending).toBe(false));
      await whenDocumentSettled(state.store);
      expect(target.AxisPos).toEqual(moved);
      expect(targetNode.userData.realvirtual.IKTarget.AxisPos).toEqual(moved);
    } else {
      registry.invalidateRobotKinematics();
      emit('component-reloaded', { nodePath: registry.getPathForNode(targetNode) });
      await Promise.resolve();
    }
    expect(robot.getAxisDrives().map(d => d.currentPosition)).toEqual(moved);
    expect(new Vector3().setFromMatrixPosition(targetNode.matrixWorld).distanceTo(p)).toBeLessThan(1e-9);
    expect(targetNode.matrixWorldAutoUpdate).toBe(false);
    expect(sourcePath.matrixWorldAutoUpdate).toBe(false);
    expect(sourcePath.matrixWorld.equals(parentWorld)).toBe(true);
    // Return to the starting pose and exercise the same six numeric edits.
    applyLocalPose(targetNode, initialLocalPos.toArray(), initial.quat);
  }
  for (let i = 0; i < fields.length; i++) {
    expect(ikEditStore.getController()).not.toBeNull();
    ikEditStore.getController()!.setPose(fields[i], values[i]);
    await vi.waitFor(() => expect((plugin as unknown as { _poseEditPending: boolean })._poseEditPending).toBe(false));
    await whenDocumentSettled(state.store);
    expect(state.store.inTransaction).toBe(false);
    expect(targetNode.userData.realvirtual.IKTarget.AxisPos).toEqual(target.AxisPos);
    expect(state.store.ops).toHaveLength(i + (mode === 'frozen-numeric' ? 2 : 1));
    expect(state.store.ops.at(-1)).toMatchObject({ kind: 'composite', label: 'Edit IK waypoint',
      ops: [{ kind: 'transformNode' }, { kind: 'setField', componentType: 'IKTarget', fieldName: 'AxisPos' }] });
    scene.updateMatrixWorld();
    if (i === 0) expect(target.AxisPos).toEqual([]);
  }
  expect(target.AxisPos).toEqual(moved);
  expect(path.targets[0]).toBe(target);
  expect(registry.storedComponent(sourcePath, '#nid-target', 'IKTarget')).toBe(target);
  expect(targetNode.userData.realvirtual.IKTarget.AxisPos).toEqual(moved);
  expect(solveCobot).toHaveBeenCalled();
  expect(solvePieper).not.toHaveBeenCalled();
  expect(targetNode.position.distanceTo(p.clone().applyMatrix4(parentInverse))).toBeLessThan(1e-9);
  expect(targetNode.quaternion.angleTo(new Quaternion(...desired.quat))).toBeLessThan(1e-7);
});
