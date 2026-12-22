// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import type { RuntimeNodeSpec } from '../src/core/engine/rv-scene-loader';
import { reserveNodeId } from '../src/core/hmi/node-identity-reserve';
import { robotDocumentWriter } from '../src/core/hmi/robot-document-writer';
import { enqueueDocumentEdit } from '../src/core/hmi/rv-bind-queue';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const cleanups: Array<() => void> = [];
const occupiedCode = 'mechanism-replay-identity-taken';
afterEach(() => {
  setActiveEditTarget(null);
  cleanups.splice(0).reverse().forEach(off => off());
  releaseAllAxes(); resetSlotAuthority(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
async function rig(asset = false, rootName = 'Model') {
  const r = await robotQuickDocumentRig(false); cleanups.push(r.dispose);
  // Loaded document roots sit below the rendering scene, including unnamed roots.
  r.registry.unregisterNode(r.registry.getPathForNode(r.scene)!, r.scene);
  const scene = new Scene(); r.scene.name = rootName; scene.add(r.scene);
  r.registry.registerNode(NodeRegistry.computeNodePath(r.scene), r.scene);
  r.registry.recomputePathsForSubtrees([r.scene]);
  Object.assign(r.viewer, { scene });
  const assetDoc = asset ? scratchAssetDocument(r.viewer, 'Identity') : null;
  if (assetDoc) {
    cleanups.push(() => assetDoc.dispose());
    Object.assign(r.viewer, { markShadowsDirty() {}, rebuildGroupedBvh() {} });
    setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: assetDoc,
      setField() {}, unsetField() {}, withTransaction: assetDoc.withTransaction.bind(assetDoc) });
  }
  const writer = robotDocumentWriter(r.viewer)!;
  const spec = (name: string): RuntimeNodeSpec => ({ parentPath: r.registry.getPathForNode(r.scene)!, name,
    position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: {} });
  return { ...r, robotPath: r.registry.getPathForNode(r.a.robot.node)!, writer, spec, document: writer.document };
}

describe('node identity reservation', () => {
  it('reserves a value without mutating the index or history', async () => {
    const r = await rig(), before = r.doc.changeSeq, addresses = r.registry.getRegisteredAddresses();
    const nodeId = reserveNodeId(r.registry, r.scene);
    expect(nodeId).toBeTruthy();
    expect(reserveNodeId(r.registry, r.scene, nodeId)).toBe(nodeId);
    expect(r.registry.getRegisteredAddresses()).toEqual(addresses);
    expect(r.doc.changeSeq).toBe(before);
  });
  it('checks the supplied document occurrence, allowing the same id in another occurrence', () => {
    const registry = new NodeRegistry(), root = new Object3D(), otherRoot = new Object3D(), node = new Object3D();
    setNodeId(root, 'root'); setNodeId(otherRoot, 'other-root'); setNodeId(node, 'shared');
    root.add(node); registry.registerNodeId(root); registry.registerNodeId(node);
    registry.registerNodeId(otherRoot, 'placement');
    expect(reserveNodeId(registry, otherRoot, 'shared', occupiedCode)).toBe('shared');
    expect(() => reserveNodeId(registry, root, 'shared', occupiedCode)).toThrow(occupiedCode);
    expect(() => reserveNodeId(registry, root, 'shared')).toThrow('node-identity-taken');
    expect(() => reserveNodeId(registry, null, 'unused')).toThrow('document identity is unavailable');
  });
  it.each(['', 'a/b', '#id', 'a\u0000b', null, 17])('refuses invalid identity %j before editing', async nodeId => {
    const r = await rig();
    expect(() => reserveNodeId(r.registry, r.scene, nodeId as string)).toThrow('Invalid nodeId');
    expect(r.doc.opCount).toBe(0);
  });
});

describe.each([false, true].flatMap(asset => ['Model', ''].map(rootName => ({ asset, rootName }))))(
  'document writer identity (asset: $asset, root: "$rootName")', ({ asset, rootName }) => {
  it('honours a supplied identity and preserves it through undo/redo', async () => {
    const r = await rig(asset, rootName), spec = r.spec('Recorded'), nodeId = 'recorded-node';
    spec.components = { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6] } };
    await r.writer.withTransaction('Create recorded node', () => r.writer.createNode(spec, { nodeId, occupiedCode }));
    const node = r.registry.getNodeByAddress(nodeId)!;
    expect(spec.parentPath).toBe(rootName);
    expect(r.scene.parent).toBe(r.viewer.scene);
    expect(node.parent).toBe(r.scene);
    expect(r.registry.getPathForNode(node)).toBe(`${rootName}/Recorded`);
    expect(node).toBe(r.registry.getNode(`${spec.parentPath}/${spec.name}`));
    expect(r.document.opCount).toBe(1);
    expect(r.document.ops[0]).toMatchObject({ kind: 'composite', ops: expect.arrayContaining([
      expect.objectContaining({ kind: asset ? 'createNode' : 'addNode', idMap: { node: nodeId } }),
    ]) });
    await r.document.undo(); expect(r.registry.getNodeByAddress(nodeId)).toBeNull();
    await r.document.redo(); expect(identityIdOf(r.registry.getNodeByAddress(nodeId)!)).toBe(nodeId);
    expect(r.registry.componentOn(r.registry.getNodeByAddress(nodeId)!, 'IKTarget')).toBeTruthy();
    expect(r.registry.getNodeByAddress(nodeId)!.userData.realvirtual.IKTarget.AxisPos).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });
  it('keeps the existing creation API without an identity argument', async () => {
    const r = await rig(asset, rootName), spec = r.spec('Automatic');
    await r.writer.withTransaction('Create automatic node', () => r.writer.createNode(spec));
    const node = r.registry.getNode(`${spec.parentPath}/${spec.name}`)!;
    const nodeId = identityIdOf(node); expect(nodeId).toBeTruthy();
    await r.document.undo(); await r.document.redo();
    expect(identityIdOf(r.registry.getNode(`${spec.parentPath}/${spec.name}`)!)).toBe(nodeId);
  });
  it('refuses an id occupied after reservation inside the queue, applying nothing in the losing transaction', async () => {
    const r = await rig(asset, rootName), nodeId = reserveNodeId(r.registry, r.scene);
    let entered!: () => void, unblock!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { unblock = resolve; });
    const first = r.writer.withTransaction('Occupy reserved id', async () => {
      entered(); await hold;
      await r.writer.createNode(r.spec('Winner'), { nodeId, occupiedCode });
    });
    await started;
    const second = r.writer.withTransaction('Replay occupied id', () => r.writer.createNode(r.spec('Loser'), { nodeId, occupiedCode }));
    const refusal = expect(second).rejects.toMatchObject({ kind: 'refused', details: { code: occupiedCode, nodeId } });
    unblock(); await first;
    const before = r.document.changeSeq;
    await refusal;
    expect(r.document.opCount).toBe(1); expect(r.document.changeSeq).toBe(before);
    expect(r.registry.getNode(`${r.spec('Loser').parentPath}/Loser`)).toBeNull();
    expect(r.registry.getNodeByAddress(nodeId)?.name).toBe('Winner');
  });
  it('rolls back a failed creation and permits retry with the same identity', async () => {
    const r = await rig(asset, rootName), nodeId = 'retry-node', spec = r.spec('Retry');
    await expect(r.writer.withTransaction('Fail after creation', async () => {
      await r.writer.createNode(spec, { nodeId, occupiedCode });
      throw new Error('after-create');
    })).rejects.toThrow('after-create');
    expect(r.registry.getNodeByAddress(nodeId)).toBeNull(); expect(r.document.opCount).toBe(0);
    await r.writer.withTransaction('Retry creation', () => r.writer.createNode(spec, { nodeId, occupiedCode }));
    expect(identityIdOf(r.registry.getNodeByAddress(nodeId)!)).toBe(nodeId);
  });
  it('refuses a captured identity edit when the document changes before its queued transaction', async () => {
    const r = await rig(asset, rootName), nodeId = reserveNodeId(r.registry, r.scene);
    let unblock!: () => void;
    const hold = new Promise<void>(resolve => { unblock = resolve; });
    const first = enqueueDocumentEdit(r.document, () => hold);
    const edit = r.writer.withTransaction('Obsolete identity edit', () => r.writer.createNode(r.spec('Obsolete'), { nodeId, occupiedCode }));
    const refusal = expect(edit).rejects.toThrow('Document changed while editing robot points');
    Object.assign(r.viewer, { documentOpenId: (r.viewer.documentOpenId ?? 0) + 1 });
    unblock(); await first; await refusal;
    expect(r.registry.getNodeByAddress(nodeId)).toBeNull(); expect(r.document.opCount).toBe(0);
    expect(r.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });
});
