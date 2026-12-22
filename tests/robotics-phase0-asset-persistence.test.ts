// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Browser integration: real AssetDocument and its executor/draft lifecycle require IndexedDB. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { persistPointMove } from '../src/core/hmi/robot-point-editor-persistence';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import type { RVViewer } from '../src/core/rv-viewer';

const cleanup: (() => void)[] = [];
afterEach(() => { setActiveEditTarget(null); setActiveAssetContext(null); cleanup.splice(0).reverse().forEach(fn => fn()); vi.restoreAllMocks(); });
function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const scene = new Scene(), root = new Group(), node = new Object3D();
  root.name = 'Cell'; node.name = 'Point'; scene.add(root); root.add(node); node.scale.set(-1, 1, 1);
  node.userData.realvirtual = { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 } };
  const registry = new NodeRegistry(); registry.registerDocument(root);
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const live = new RVIKTarget(node); live.AxisPos = [1, 2, 3, 4, 5, 6]; registry.register('IKTarget', 'Cell/Point', live);
  scene.updateMatrixWorld(true);
  const viewer = { scene, registry, currentModelRoot: root, documentOpenId: 'phase0-asset', signalStore: null, transportManager: null,
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, rebuildGroupedBvh() {}, rebuildIKPaths() {} } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer, 'Phase0'); cleanup.push(() => doc.dispose());
  cleanup.push(registerTransformCommitParticipant('IKTarget', { expand: () => [] }));
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, withTransaction: doc.withTransaction.bind(doc) });
  setActiveAssetContext({ viewer, doc });
  const move = (allowed = () => true) => persistPointMove({ node } as IKEditCandidate, 'Cell/Point',
    [0, 0, 0], [0, 0, 0, 1], [10, 20, 30, 40, 50, 60], 99, allowed, viewer);
  const values = () => structuredClone(node.userData.realvirtual.IKTarget);
  return { doc, viewer, node, live, move, values };
}

describe('plan-2555 phase0 asset point persistence', () => {
  it('one undo/redo step keeps pose, AxisPos, rail and the authored mirror together', async () => {
    const f = fixture(); f.node.position.set(0.2, 0.3, 0.4);
    expect(await f.move()).toBe(true); expect(f.doc.document.ops).toHaveLength(1);
    expect(f.values()).toEqual({ AxisPos: [10, 20, 30, 40, 50, 60], ExternalAxisPos: 99 });
    await f.doc.undo(); expect(f.values()).toEqual({ AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 });
    expect(f.node.position.toArray()).toEqual([0, 0, 0]);
    await f.doc.redo(); expect(f.node.position.toArray()).toEqual([0.2, 0.3, 0.4]);
    expect(f.values()).toEqual({ AxisPos: [10, 20, 30, 40, 50, 60], ExternalAxisPos: 99 });
    expect(f.node.scale.toArray()).toEqual([-1, 1, 1]);
  });
  it('document switch inside awaited transform rolls the transaction back', async () => {
    const f = fixture(), idle = f.doc.whenIdle.bind(f.doc);
    vi.spyOn(f.doc, 'whenIdle').mockImplementationOnce(async () => {
      await idle(); Object.assign(f.viewer, { documentOpenId: 'another-document' });
    });
    await expect(f.move()).rejects.toThrow('Document changed while editing robot points');
    expect(f.doc.document.ops).toEqual([]);
    expect(f.values()).toEqual({ AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 });
    expect(f.node.position.toArray()).toEqual([0, 0, 0]);
  });
  it('field refusal after transform compensates the transform and retains redo', async () => {
    const f = fixture(); await f.move(); await f.doc.undo();
    vi.spyOn(f.doc, 'setFieldAwaited').mockRejectedValueOnce(new Error('phase0 asset field refused'));
    await expect(f.move()).rejects.toThrow('phase0 asset field refused');
    expect(f.doc.document.ops).toEqual([]); expect(f.doc.document.canRedo()).toBe(true);
    expect(f.values()).toEqual({ AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 });
  });
  it('refused gesture writes no op', async () => {
    const f = fixture(); expect(await f.move(() => false)).toBe(false); expect(f.doc.document.ops).toEqual([]);
  });
});
