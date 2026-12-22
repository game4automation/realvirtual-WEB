// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import { expect } from 'vitest';
import { addressedRobotTree } from './addressed-robot-fixture';
import { bootRealLoaderViewer } from './nested-placement-fixture';
import { group, withComponent } from '../fixtures/bake-fixture';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { exportAssetGlb } from '../../src/core/editor/rv-asset-glb-export';
import { refreshWorldMatricesDeep } from '../../src/core/engine/rv-node-transform';
import type { RVRobotIK } from '../../src/core/engine/rv-robot-ik';

export const SAVE_ROUTES = ['save', 'save-as', 'glb-download', 'test-run start', 'projection-save', 'projection-return'] as const;
export const PRE_EXPORT_SOURCE = {
  save: 'save-document', 'save-as': 'save-document', 'glb-download': 'glb-download',
  'test-run start': 'test-session', 'projection-save': 'projection-save', 'projection-return': 'projection-return',
} as const;
export function localMatrix(node: Object3D): number[] {
  return new Matrix4().compose(node.position, node.quaternion, node.scale).toArray();
}
export function closeMatrix(actual: ArrayLike<number>, expected: ArrayLike<number>): void {
  expect(actual.length).toBe(16);
  for (let i = 0; i < 16; i++) expect(actual[i]).toBeCloseTo(expected[i], 6);
}
export function glbNodes(bytes: ArrayBuffer): Array<{ name: string; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }> {
  const view = new DataView(bytes), length = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length))).nodes;
}
export function glbMatrix(node: ReturnType<typeof glbNodes>[number]): number[] {
  return node.matrix ?? new Matrix4().compose(new Vector3().fromArray(node.translation ?? [0, 0, 0]),
    new Quaternion().fromArray(node.rotation ?? [0, 0, 0, 1]), new Vector3().fromArray(node.scale ?? [1, 1, 1])).toArray();
}

/** Independent authored transforms captured BEFORE loading/prepare or any motion. */
export async function editorRobotHomeFixture() {
  const tree = addressedRobotTree(), robotNode = tree.children[0];
  Object.assign(tree.getObjectByName('A1')!.userData.realvirtual.Drive, { StartPosition: 27 });
  Object.assign(tree.getObjectByName('A2')!.userData.realvirtual.Drive, { StartPosition: -13, Offset: 19 });
  const rail = withComponent(group('Rail'), 'Drive', { Direction: 'LinearX', StartPosition: 350, Offset: 120 });
  setNodeId(rail, 'home-rail'); tree.add(rail); rail.add(robotNode);
  withComponent(rail, 'ExternalAxis', {
    Robot: { type: 'ComponentReference', componentType: 'RobotIK', address: '#nid-addressed-robot' }, Role: 'RobotBase',
  });
  const point = withComponent(group('TaughtPoint'), 'IKTarget', { AxisPos: [3, 7, 11, 13, 17, 19], ExternalAxisPos: 450 });
  setNodeId(point, 'home-target');
  const path = tree.getObjectByName('ExistingPath')!;
  point.position.set(.25, .55, -.15); path.add(point);
  path.userData.realvirtual.IKPath.Path = [{ type: 'ComponentReference', componentType: 'IKTarget', address: '#home-target' }];
  const names = ['TaughtPoint', 'Rail', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'TCP', 'ExistingPath'];
  const authored = new Map(names.map(name => [name, localMatrix(tree.getObjectByName(name)!)]));
  const boot = await bootRealLoaderViewer(), viewer = boot.h.viewer;
  await viewer.loadModel('home.glb', { data: await exportAssetGlb(tree, tree.name), preserveHierarchy: true });
  await viewer.whenSceneReady();
  const root = viewer.currentModelRoot!, robot = viewer.registry!.getAll<RVRobotIK>('RobotIK')[0].instance;
  refreshWorldMatricesDeep(root);
  const home = new Map(names.map(name => [name, root.getObjectByName(name)!.matrixWorld.toArray()]));
  // Distinguish authored bases from the live home reference: these MUST differ.
  expect(localMatrix(root.getObjectByName('A1')!)).not.toEqual(authored.get('A1'));
  expect(localMatrix(root.getObjectByName('A2')!)).not.toEqual(authored.get('A2'));
  expect(localMatrix(root.getObjectByName('Rail')!)).not.toEqual(authored.get('Rail'));
  async function verify(bytes: ArrayBuffer) {
    const nodes = glbNodes(bytes);
    for (const [name, matrix] of authored) closeMatrix(glbMatrix(nodes.find(n => n.name === name)!), matrix);
    await viewer.loadModel('home-reload.glb', { data: bytes, preserveHierarchy: true });
    await viewer.whenSceneReady(); refreshWorldMatricesDeep(viewer.currentModelRoot!);
    for (const [name, matrix] of home) closeMatrix(viewer.currentModelRoot!.getObjectByName(name)!.matrixWorld.toArray(), matrix);
  }
  return { ...boot, viewer, root, robot, authored, home, verify };
}
