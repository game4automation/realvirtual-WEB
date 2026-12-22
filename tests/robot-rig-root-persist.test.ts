// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2305 B3: document containers never carry authored components. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial } from 'three';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { readGlbJson } from '../src/core/engine/rv-binary-resources';
import { DOCUMENT_ROOT_COMPONENT_REFUSAL } from '../src/core/engine/rv-placed-content';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { deriveSerialAxisChain } from '../src/core/engine/rv-robot-rig';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { freshOpId } from '../src/core/ops/rv-op-utils';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { McpRobotTools, ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { addressedRobotTree, TCP_ID } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';
import { executeValue } from './helpers/execute-value';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const rigRootRefusal = 'Rig needs a robot root node: group the robot under one node first (editor.reparent)';
let booted: Booted | null = null;
let store: SceneStore | null = null;
let assetDoc: AssetDocument | null = null;

afterEach(() => {
  setActiveEditTarget(null);
  setActiveAssetContext(null);
  assetDoc?.dispose();
  assetDoc = null;
  store?.dispose();
  store = null;
  booted?.h.dispose();
  booted = null;
  vi.restoreAllMocks();
});

async function load(options: { multipleTop?: boolean; asset?: boolean; scaledRobot?: boolean } = {}) {
  const tree = addressedRobotTree();
  delete tree.children[0].userData.realvirtual.RobotIK;
  if (options.scaledRobot) {
    // plan-2566: S(2,1,1) on the robot root above a rotated A1 is sheared only
    // relative to the document container; relative to the robot root it is rigid.
    tree.children[0].scale.set(2, 1, 1);
    tree.getObjectByName('A1')!.rotation.z = Math.PI / 4;
  }
  // This unrigged fixture keeps the TCP through real geometry until the rig
  // supplies its address claim; addressedRobotBytes itself tests that claim alone.
  tree.getObjectByName('TCP')!.add(new Mesh(new BoxGeometry(0.01, 0.01, 0.01), new MeshStandardMaterial()));
  if (options.multipleTop) {
    const base = new Mesh(new BoxGeometry(0.2, 0.2, 0.2), new MeshStandardMaterial());
    base.name = 'Base';
    base.userData.realvirtual = { Drive: { Direction: 'LinearX' } };
    tree.add(base);
  }
  const source = await exportAssetGlb(tree, tree.name);
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  await viewer.loadModel('root-rig.glb', { data: source, preserveHierarchy: options.asset });
  await viewer.whenSceneReady();
  const sceneStore = store = new SceneStore(viewer);
  let target: EditTarget;
  if (options.asset) {
    const doc = assetDoc = scratchAssetDocument(viewer, 'Root rig');
    setActiveAssetContext({ viewer, doc });
    target = {
      available: true, persistsTo: 'asset', documentKey: doc,
      setField: (...args) => doc.setField(...args),
      setFieldAsync: (...args) => doc.setField(...args),
      unsetField: (...args) => { void doc.unsetField(...args); },
      withTransaction: (label, fn) => doc.withTransaction(label, fn),
    };
  } else {
    target = {
      available: true, persistsTo: 'scene', documentKey: sceneStore,
      setField() { throw new Error('Rig writes must be acknowledged'); },
      setFieldAsync: (nodePath, componentType, fieldName, value, prev) => sceneStore.applyOp({
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setField', nodePath, componentType, fieldName, value, prev,
      }),
      unsetField() { throw new Error('Unexpected unsetField'); },
      withTransaction: (label, fn) => sceneStore.withTransaction(label, fn),
    };
  }
  setActiveEditTarget(target);
  ensureIkCommandsRegistered();
  const root = viewer.currentModelRoot!;
  return { viewer, root, path: viewer.registry!.getPathForNode(root)!, source, target, sceneStore };
}

type SavedJson = {
  scenes: Array<{ extras?: { realvirtual?: { RobotIK?: unknown } } }>;
  nodes: Array<{ name?: string; extras?: { realvirtual?: { RobotIK?: { TCP?: unknown } } } }>;
};

describe('plan-2305 B3 — rigs persist on real nodes', () => {
  it.each(['setField', 'unsetField', 'addComponent'] as const)(
    'refuses root %s before execution or recording, leaving the document bakeable', async kind => {
      const { viewer, root, path, source, sceneStore } = await load();
      const before = structuredClone(root.userData.realvirtual);
      const header = { id: freshOpId(), ts: 1, schemaV: 1 as const, nodePath: path, componentType: 'RobotIK' };
      const op: RvOp = kind === 'addComponent'
        ? { ...header, kind, fields: {} }
        : kind === 'setField'
          ? { ...header, kind, fieldName: 'WristType', value: 'Spherical', prev: undefined }
          : { ...header, kind, fieldName: 'WristType', prev: undefined };
      await expect(sceneStore.document.applyOp(op)).rejects.toThrow(DOCUMENT_ROOT_COMPONENT_REFUSAL);
      expect(sceneStore.document.ops).toEqual([]);
      expect(sceneStore.document.canUndo()).toBe(false);
      expect(root.userData.realvirtual).toEqual(before);
      const registry = viewer.registry!;
      const resolver = makeRegistryBakeResolver(registry, viewer.lastLoadResult?.composition?.frames ?? []);
      expect(resolver.locate(path)).toBeNull();
      await expect(bakeIntoGlb(source, materialise(sceneStore.document.ops), resolver, {
        expectedNames: registry.getGltfNodeNames(),
      })).resolves.toBeDefined();
    },
  );

  it.each([false, true])('rigs the single top node (asset editor: %s), saves node extras and reloads it', async asset => {
    const { viewer, root, path, source, sceneStore } = await load({ asset });
    const robotNode = root.children.find(node => node.name === 'Robot')!;
    const robotPath = viewer.registry!.getPathForNode(robotNode)!;
    expect(JSON.parse(await executeValue(viewer, 'ik.robot.rig', { path }))).toMatchObject({
      ok: true, path: robotPath, name: 'Robot', verified: true,
    });
    expect(root.userData.realvirtual?.RobotIK).toBeUndefined();
    // Asset editor (unbaked): the rig knows the authored TCP id; address form is
    // intentional before AND after save. Scene (destructively baked): the TCP of
    // this UNRIGGED fixture has no claim before the rig, so its geometry merged
    // into an ancestor chunk and the node no longer exists (bake-picking rule 5) -
    // the rig correctly writes no TCP and the robot uses its flange.
    const expectedTcp = asset ? { address: `#${TCP_ID}` } : undefined;
    expect(robotNode.userData.realvirtual.RobotIK.TCP).toEqual(expectedTcp);
    expect(robotNode.userData.realvirtual.RobotIK.TcpOrientationSource).toBe('TcpNode');
    const doc = asset ? assetDoc!.document : sceneStore.document;
    expect(doc.ops).toHaveLength(1);
    expect(doc.ops[0].kind).toBe('composite');
    const registry = viewer.registry!;
    const bytes = asset
      ? await exportAssetGlb(root, root.name)
      : (await bakeIntoGlb(source, materialise(doc.ops), makeRegistryBakeResolver(
        registry, viewer.lastLoadResult?.composition?.frames ?? [],
      ), { expectedNames: registry.getGltfNodeNames() })).glb.slice().buffer as ArrayBuffer;
    const json = readGlbJson(bytes)! as SavedJson;
    expect(json.scenes[0].extras?.realvirtual?.RobotIK).toBeUndefined();
    expect(json.nodes.find(node => node.name === 'Robot')?.extras?.realvirtual?.RobotIK?.TCP).toEqual(expectedTcp);
    await viewer.loadModel('root-rig-reloaded.glb', { data: bytes });
    await viewer.whenSceneReady();
    const reloaded = viewer.registry!.getAll<RVRobotIK>('RobotIK');
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].instance.node.name).toBe('Robot');
    expect(reloaded[0].instance.node).not.toBe(viewer.currentModelRoot);
    if (asset) expect(reloaded[0].instance.getTcpNode()).toBe(viewer.registry!.getNodeByAddress(TCP_ID));
    else expect(reloaded[0].instance.getTcpNode()).toBeNull();
    expect(reloaded[0].instance.TcpOrientationSource).toBe('TcpNode');
  });

  it.each(['container', 'robot'] as const)(
    'plan-2566: a robot scaled above a rotated A1 rigs the same from the %s request', async request => {
      const { viewer, root, path } = await load({ scaledRobot: true });
      const registry = viewer.registry!;
      const robotNode = root.children.find(node => node.name === 'Robot')!;
      const robotPath = registry.getPathForNode(robotNode)!;
      const drives = registry.getAll<RVDrive>('Drive').map(entry => entry.instance);
      // Not vacuous: against the container the robot's own scale is a named sheared frame.
      expect(deriveSerialAxisChain(root, drives).failure).toBe('Robot chain frame at "Robot" is not rigid: sheared.');
      expect(deriveSerialAxisChain(robotNode, drives).failure).toBeNull();
      const requested = request === 'container' ? path : robotPath;
      const diagnose = JSON.parse(await new McpRobotTools(() => viewer).queryRigDiagnose(requested));
      expect(diagnose).toMatchObject({ path: robotPath, chainDerivable: true });
      expect(diagnose.derivation.failure).toBeNull();
      const result = JSON.parse(await executeValue(viewer, 'ik.robot.rig', { path: requested }));
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ ok: true, path: robotPath, name: 'Robot', verified: true });
      expect(root.userData.realvirtual?.RobotIK).toBeUndefined();
    },
  );

  it('refuses multiple top nodes in a scene before opening a transaction', async () => {
    const { viewer, root, path, sceneStore } = await load({ multipleTop: true });
    const children = [...root.children];
    const apply = vi.spyOn(sceneStore, 'applyOp');
    const transaction = vi.spyOn(sceneStore, 'withTransaction');
    expect(JSON.parse(await executeValue(viewer, 'ik.robot.rig', { path }))).toMatchObject({ error: rigRootRefusal });
    expect(root.children).toEqual(children);
    expect(root.userData.realvirtual?.RobotIK).toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(sceneStore.document.ops).toEqual([]);
  });

  it('groups editor top nodes through existing ops and rigs them in one undo step with stable ids', async () => {
    const { viewer, root, path } = await load({ multipleTop: true, asset: true });
    const children = [...root.children];
    const childIds = children.map(identityIdOf);
    const result = JSON.parse(await executeValue(viewer, 'ik.robot.rig', { path }));
    expect(result).toMatchObject({ ok: true, verified: true });
    const robot = viewer.registry!.getNode(result.path)!;
    expect(robot.parent).toBe(root);
    expect(root.children).toEqual([robot]);
    expect(robot.children).toEqual(children);
    expect(robot.children.map(identityIdOf)).toEqual(childIds);
    const robotId = identityIdOf(robot)!;
    expect(robotId).toBeTruthy();
    expect(childIds).not.toContain(robotId);
    const doc = assetDoc!.document;
    expect(doc.ops).toHaveLength(1);
    const flatten = (op: RvOp): RvOp[] => op.kind === 'composite' ? op.ops.flatMap(flatten) : [op];
    expect(flatten(doc.ops[0]).map(op => op.kind)).toEqual(expect.arrayContaining(['createNode', 'reparentNode', 'setField']));
    expect(viewer.registry!.getNodeByAddress(robotId)).toBe(robot);
    await assetDoc!.undo();
    expect(root.children).toEqual(children);
    expect(viewer.registry!.getNodeByAddress(robotId)).toBeNull();
    await assetDoc!.redo();
    expect(identityIdOf(viewer.registry!.getNode(result.path)!)).toBe(robotId);
    expect(viewer.registry!.getNodeByAddress(robotId)).toBe(viewer.registry!.getNode(result.path));
    const saved = readGlbJson(await exportAssetGlb(root, root.name))! as SavedJson;
    expect(saved.scenes[0].extras?.realvirtual?.RobotIK).toBeUndefined();
    expect(saved.nodes.filter(node => node.extras?.realvirtual?.RobotIK)).toHaveLength(1);
  });

  it('refuses editor grouping when the target exposes no matching structural document', async () => {
    const { viewer, root, path, target } = await load({ multipleTop: true, asset: true });
    setActiveEditTarget({ ...target, documentKey: {} });
    const before = [...root.children];
    expect(JSON.parse(await new McpRobotTools(() => viewer).rigRobot(path))).toMatchObject({ error: rigRootRefusal });
    expect(root.children).toEqual(before);
    expect(assetDoc!.document.ops).toEqual([]);
  });

  it('rolls back editor grouping and field writes when a rig field is refused', async () => {
    const { viewer, root, path, target } = await load({ multipleTop: true, asset: true });
    const children = [...root.children];
    const addresses = children.map(node => viewer.registry!.getAddressForNode(node));
    let fields = 0;
    setActiveEditTarget({
      ...target,
      async setFieldAsync(...args) {
        if (++fields === 3) throw new Error('third rig field refused');
        await target.setFieldAsync!(...args);
      },
    });
    expect(JSON.parse(await executeValue(viewer, 'ik.robot.rig', { path }))).toMatchObject({
      error: expect.stringContaining('third rig field refused'),
    });
    expect(root.children).toEqual(children);
    expect(children.map(node => viewer.registry!.getAddressForNode(node))).toEqual(addresses);
    expect(viewer.registry!.getAll('RobotIK')).toEqual([]);
    expect(assetDoc!.document.ops).toEqual([]);
    expect(assetDoc!.document.canUndo()).toBe(false);
  });
});
