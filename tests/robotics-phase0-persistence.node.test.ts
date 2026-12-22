// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor, type RvExecutor } from '../src/core/ops/rv-unified-executors';
import { sceneForwardStrict } from '../src/core/ops/rv-transform-commit-apply';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { robotDocumentWriter } from '../src/core/hmi/robot-document-writer';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import type { RVViewer } from '../src/core/rv-viewer';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import type { RvPrimitiveOp, RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
import { persistPointMove } from '../src/core/hmi/robot-point-editor-persistence';

const cleanup: (() => void)[] = [];
afterEach(() => { state.store = null; setActiveEditTarget(null); for (const fn of cleanup.splice(0).reverse()) fn(); vi.restoreAllMocks(); });

function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const scene = new Scene(), root = new Group(), node = new Object3D();
  root.name = 'Cell'; node.name = 'Point'; scene.add(root); root.add(node);
  node.scale.set(-1, 1, 1);
  node.userData.realvirtual = { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 } };
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry(); registry.registerDocument(root);
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const viewer = { scene, registry, currentModelRoot: root, documentOpenId: 1, signalStore: new SignalStore(),
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {}, rebuildIKPaths() {} } as unknown as RVViewer;
  const executor: RvUnifiedExecutor & RvExecutor = new RvUnifiedExecutor(viewer, 'scene');
  const doc = new RvDocument({ id: 'phase0', name: 'Phase0', mode: 'scene', executor });
  cleanup.push(() => doc.dispose());
  // Existing participant seam: the caller already supplies AxisPos and rail, so expand adds nothing.
  cleanup.push(registerTransformCommitParticipant('IKTarget', { expand: () => [] }));
  state.store = { document: doc, applyOp: doc.applyOp.bind(doc), withTransaction: doc.withTransaction.bind(doc) };
  const candidate = { node } as IKEditCandidate;
  const move = (allowed = () => true) => persistPointMove(candidate, 'Cell/Point', [0, 0, 0], [0, 0, 0, 1],
    [10, 20, 30, 40, 50, 60], 99, allowed, viewer);
  return { node, doc, executor, viewer, move, values: () => structuredClone(node.userData.realvirtual.IKTarget) };
}

describe('plan-2555 phase0 persistence observations', () => {
  it('stores mirrored pose, angles and rail in one step; undo and redo restore the complete edit', async () => {
    const f = fixture(); f.node.position.set(0.2, 0.3, 0.4);
    expect(await f.move()).toBe(true);
    expect(f.doc.ops).toHaveLength(1);
    expect(f.doc.ops[0]).toMatchObject({ kind: 'composite', label: 'Move path point', ops: [
      { kind: 'transformNode', transform: { position: [0.2, 0.3, 0.4] } },
      { fieldName: 'AxisPos', value: [10, 20, 30, 40, 50, 60] }, { fieldName: 'ExternalAxisPos', value: 99 },
    ] });
    await f.doc.undo(); expect(f.node.position.toArray()).toEqual([0, 0, 0]);
    expect(f.values()).toEqual({ AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 });
    await f.doc.redo(); expect(f.node.position.toArray()).toEqual([0.2, 0.3, 0.4]);
    expect(f.values()).toEqual({ AxisPos: [10, 20, 30, 40, 50, 60], ExternalAxisPos: 99 });
    expect(f.node.scale.toArray()).toEqual([-1, 1, 1]);
  });

  it('refuses a queued gesture without losing the existing redo branch', async () => {
    const f = fixture(); await f.move(); await f.doc.undo();
    expect(f.doc.canRedo()).toBe(true);
    expect(await f.move(() => false)).toBe(false);
    expect(f.doc.ops).toEqual([]); expect(f.doc.canRedo()).toBe(true);
  });

  it('rechecks a document switch during an await and compensates the first applied child', async () => {
    const f = fixture();
    f.executor.forwardStrict = async (op: RvPrimitiveOp) => {
      await sceneForwardStrict(f.viewer, op as RvScenePrimitiveOp);
      if (op.kind === 'transformNode') {
        await Promise.resolve();
        Object.assign(f.viewer, { documentOpenId: 2 });
      }
    };
    await expect(f.move(() => f.viewer.documentOpenId === 1)).rejects.toThrow('The editing document changed');
    expect(f.doc.ops).toEqual([]);
    expect(f.values()).toEqual({ AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 });
    expect(f.node.position.toArray()).toEqual([0, 0, 0]);
  });

  it('rolls back after the first sub-op and preserves redo on persistence refusal', async () => {
    const f = fixture(); await f.move(); await f.doc.undo();
    let count = 0;
    f.executor.forwardStrict = async op => {
      if (++count === 2) throw new Error('phase0 persistence refused');
      await sceneForwardStrict(f.viewer, op as RvScenePrimitiveOp);
    };
    await expect(f.move()).rejects.toThrow('phase0 persistence refused');
    expect(count).toBe(2); expect(f.doc.ops).toEqual([]); expect(f.doc.canRedo()).toBe(true);
    expect(f.values()).toEqual({ AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 });
  });

  it('captured writer rejects a switch after an awaited field and rolls the transaction back', async () => {
    const f = fixture(), writer = robotDocumentWriter(f.viewer)!;
    await expect(writer.withTransaction('Phase0', async () => {
      await writer.setField('Cell/Point', 'IKTarget', 'ExternalAxisPos', 99, 12);
      await Promise.resolve(); Object.assign(f.viewer, { documentOpenId: 2 });
      await writer.setField('Cell/Point', 'IKTarget', 'AxisPos', [], [1, 2, 3, 4, 5, 6]);
    })).rejects.toThrow('Document changed while editing robot points');
    expect(f.values()).toEqual({ AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 12 }); expect(f.doc.ops).toEqual([]);
  });

  it('refuses an invalidated no-document gesture and distinguishes a missing path in an open document', async () => {
    const f = fixture(); state.store = null;
    // LOP #639: a missing document must not bypass gesture invalidation.
    expect(await f.move(() => false)).toBe(false);
    state.store = { document: f.doc };
    expect(await persistPointMove({ node: f.node } as IKEditCandidate, null, [0, 0, 0], [0, 0, 0, 1], [], null, () => true)).toBe(false);
  });

  it('keeps a valid no-document point move live', async () => {
    const f = fixture(); state.store = null;
    expect(await f.move(() => true)).toBe(true);
    expect(f.doc.ops).toEqual([]);
  });

  it('commit live-only writes real extras and reports persistence none', async () => {
    const f = fixture(); state.store = null;
    const tools = new McpRobotTools(() => f.viewer, { registerCommands: false });
    const commit = tools as unknown as { commit(route: unknown, label: string, edits: unknown[]): Promise<unknown> };
    expect(await commit.commit({ live: true }, 'Phase0', [{ kind: 'setField', nodePath: 'Cell/Point',
      componentType: 'IKTarget', fieldName: 'ExternalAxisPos', value: 77, prev: 12 }])).toEqual({ persistence: 'none' });
    expect(f.values().ExternalAxisPos).toBe(77); expect(f.doc.ops).toEqual([]);
  });

  it('commit deletion and consumer cleanup use the captured writer transaction; failure has the public text', async () => {
    const f = fixture();
    const tools = new McpRobotTools(() => f.viewer, { registerCommands: false });
    const commit = tools as unknown as { commit(route: unknown, label: string, edits: unknown[]): Promise<unknown> };
    const writer = robotDocumentWriter(f.viewer)!;
    const transaction = vi.spyOn(writer, 'withTransaction');
    const remove = vi.spyOn(writer, 'deleteNode').mockRejectedValue(new Error('phase0 delete refused'));
    const result = await commit.commit({ writer }, 'Delete IK waypoint', [
      { kind: 'setField', nodePath: 'Cell/Point', componentType: 'IKTarget', fieldName: 'ExternalAxisPos', value: 77, prev: 12 },
      { kind: 'removeNode', nodePath: 'Cell/Point', spec: {} },
    ]);
    expect(result).toEqual({ error: 'The edit could not be applied: phase0 delete refused' });
    expect(transaction).toHaveBeenCalledTimes(1); expect(remove).toHaveBeenCalledTimes(1);
    expect(f.values().ExternalAxisPos).toBe(12); expect(f.doc.ops).toEqual([]);
  });
});
