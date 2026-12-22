// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Document, NodeIO } from '@gltf-transform/core';
import { Scene, type Object3D } from 'three';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(f => f()); releaseAllAxes(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function rig(added: boolean) {
  const r = await robotQuickDocumentRig(); cleanups.push(r.dispose);
  // The GLB encoder must preserve the same identities the registry addresses.
  for (const n of [r.a.robot.node, r.a.path.node, r.a.target.node]) {
    expect(identityIdOf(n)).toBe(r.registry.getAddressForNode(n)!.split('#')[1]);
  }
  const pathPath = r.registry.getPathForNode(r.a.path.node)!;
  const node = added ? r.create({ parentPath: pathPath, name: 'NewPoint', position: [0, .5, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
    components: { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6] } } }, 'new-point')! : r.a.target.node;
  const ref = { type: 'ComponentReference', componentType: 'IKTarget', address: r.registry.getAddressForNode(node)! };
  r.a.path.node.userData.realvirtual.IKPath.Path = [ref]; r.a.path.rebuildTargets(r.registry);
  const otherNode = r.create({ parentPath: r.registry.getPathForNode(r.scene)!, name: 'OtherPath', position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
    components: { IKPath: { RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: r.registry.getAddressForNode(r.a.robot.node)! }, Path: [ref] } } }, 'other-path')!;
  const other = r.registry.componentOn<RVIKPath>(otherNode, 'IKPath')!;
  return { ...r, node, pathPath, other, targetPath: r.registry.getPathForNode(node)! };
}

/** Encode the authored scene data, then reload through the destructive production bake. */
async function bytesOf(root: Object3D) {
  const doc = new Document(), buffer = doc.createBuffer();
  const positions = doc.createAccessor().setType('VEC3').setArray(new Float32Array([0, 0, 0, .1, 0, 0, 0, .1, 0])).setBuffer(buffer);
  const mesh = doc.createMesh().addPrimitive(doc.createPrimitive().setAttribute('POSITION', positions));
  const encode = (node: Object3D): ReturnType<Document['createNode']> => {
    const extras = structuredClone(node.userData); delete extras.__rvAdded;
    const id = identityIdOf(node);
    if (id) extras.realvirtual = { ...extras.realvirtual, NodeId: id };
    const n = doc.createNode(node.name).setTranslation(node.position.toArray()).setRotation(node.quaternion.toArray()).setScale(node.scale.toArray()).setExtras(extras);
    if (node === root) n.setMesh(mesh);
    for (const child of node.children) n.addChild(encode(child)); return n;
  };
  doc.createScene().addChild(encode(root)); return (await new NodeIO().writeBinary(doc)).slice().buffer as ArrayBuffer;
}

describe('Remove from path retains the shared scene point', () => {
  it.each([false, true])('target-form keepNode preserves an authored/op-created node (%s)', async added => {
    const r = await rig(added);
    r.other.node.userData.realvirtual.IKPath.Path = []; r.other.rebuildTargets(r.registry);
    const result = await r.commands.execute('ik.target.remove', { targetPath: r.targetPath, keepNode: true }, { viewer: r.viewer, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { nodeDeleted: false } });
    expect(r.registry.getNode(r.targetPath)).toBe(r.node); expect(r.a.path.targets).toHaveLength(0);
    await r.doc.undo(); expect(r.a.path.targets[0].node).toBe(r.node);
    await r.doc.redo(); expect(r.registry.getNode(r.targetPath)).toBe(r.node);
  });
  it.each([false, true])('preserves an authored/op-created point (%s), the other path and identity across undo/redo', async added => {
    const r = await rig(added), address = r.registry.getAddressForNode(r.node);
    const result = await r.commands.execute('ik.target.remove', { pathPath: r.pathPath, index: 0, keepNode: true }, { viewer: r.viewer, origin: 'mcp' });
    expect(result.ok, JSON.stringify(result)).toBe(true); expect(r.a.path.targets).toHaveLength(0);
    expect(r.other.targets[0].node).toBe(r.node); expect(r.registry.getNode(r.targetPath)).toBe(r.node); expect(r.doc.opCount).toBe(1);
    await r.doc.undo(); expect(r.a.path.targets[0].node).toBe(r.node);
    await r.doc.redo(); expect(r.a.path.targets).toHaveLength(0); expect(r.registry.getAddressForNode(r.node)).toBe(address);
    const loaded = await loadBakedGLB('keep-node.glb', new Scene(), { data: await bytesOf(r.scene) });
    const target = loaded.registry.getNodeByAddress(address!.split('#')[1]); expect(target).not.toBeNull();
    const paths = loaded.registry.getAll<RVIKPath>('IKPath').map(p => p.instance);
    expect(paths.find(p => p.node.name === r.a.path.node.name)!.targets).toHaveLength(0);
    expect(paths.find(p => p.node.name === 'OtherPath')!.targets[0].node).toBe(target);
  });
  it.each([false, true])('has the same removal semantics after a real GLB reload (%s)', async added => {
    const r = await rig(added);
    const loaded = await loadBakedGLB('keep-node-before.glb', new Scene(), { data: await bytesOf(r.scene) });
    const registry = loaded.registry, paths = registry.getAll<RVIKPath>('IKPath').map(p => p.instance);
    const path = paths.find(p => p.node.name === r.a.path.node.name)!, other = paths.find(p => p.node.name === 'OtherPath')!;
    expect(path.robot).not.toBeNull(); expect(path.targets).toHaveLength(1); expect(other.targets).toHaveLength(1);
    const target = path.targets[0].node;
    setSceneStore(null as unknown as SceneStore);
    const viewer = { registry, markRenderDirty() {}, rebuildIKPaths() { for (const p of paths) p.rebuildTargets(registry); } } as unknown as RVViewer;
    const result = JSON.parse(await new McpRobotTools(() => viewer).removeTarget(undefined, registry.getPathForNode(path.node)!, 0, true));
    expect(result).toMatchObject({ ok: true, nodeDeleted: false }); expect(path.targets).toHaveLength(0);
    expect(other.targets[0].node).toBe(target); expect(registry.getPathForNode(target)).not.toBeNull();
  });
  it('keeps the historical deletion default for a newly authored target', async () => {
    const r = await rig(true);
    // Historical target-form needs one membership; remove the other fixture membership first.
    r.other.node.userData.realvirtual.IKPath.Path = []; r.other.rebuildTargets(r.registry);
    const result = JSON.parse(await new McpRobotTools(() => r.viewer).removeTarget(r.targetPath));
    expect(result).toMatchObject({ ok: true, nodeDeleted: true }); expect(r.registry.getNode(r.targetPath)).toBeNull();
  });
});
