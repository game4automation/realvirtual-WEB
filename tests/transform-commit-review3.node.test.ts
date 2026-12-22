// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 — Codex review round 3 (2026-11-26): the two open findings and the
 * four new ones, each with a test that is red on the previous head.
 *  N2 participants see the world matrix after parent moves of the same step.
 *  N3 participant unsetField writes stay in the document undo/redo history.
 *  The removed 1b replay-isolation tests are replaced by macro-point-pose.
 * (R2-3 is in transform-commit-review-fixes, N4 in the Private editor test.)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Matrix4, Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import type { RvOp, RvPrimitiveOp, RvTransformNodeOp } from '../src/core/ops/rv-unified-ops';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import type { TransformCommitContext } from '../src/core/engine/rv-transform-commit-types';
import type { RVViewer } from '../src/core/rv-viewer';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); vi.restoreAllMocks(); });

let seq = 0;
const h = () => ({ id: `op_r3_${++seq}`, ts: Date.now(), schemaV: 1 as const });
const move = (nodePath: string, x: number): RvTransformNodeOp => ({ ...h(), kind: 'transformNode', nodePath,
  transform: { position: [x, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] } });

function world() {
  const scene = new Scene(); const root = new Group(); root.name = 'Cell'; scene.add(root);
  const frame = new Group(); frame.name = 'Frame'; root.add(frame);
  const p = new Object3D(); p.name = 'P'; p.userData.realvirtual = { TestPoint: { Value: 1, Extra: 'x' } }; frame.add(p);
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry(); root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const viewer = { scene, registry, currentModelRoot: root, signalStore: new SignalStore(), documentOpenId: 'doc-1', _loadGeneration: 0,
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {} } as unknown as RVViewer;
  const doc = new RvDocument({ id: 'd', name: 'D', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
  cleanup.push(() => doc.dispose());
  const block = () => p.userData.realvirtual.TestPoint as Record<string, unknown>;
  return { p, frame, doc, block, path: 'Cell/Frame/P' };
}
function participate(extra?: (ctx: TransformCommitContext) => RvPrimitiveOp[], valueOf: () => unknown = () => 42) {
  const calls: TransformCommitContext[] = [];
  cleanup.push(registerTransformCommitParticipant('TestPoint', { expand(ctx) {
    calls.push(ctx);
    return [{ ...h(), kind: 'setField', nodePath: ctx.path, componentType: 'TestPoint', fieldName: 'Value', value: valueOf(),
      prev: (ctx.node.userData.realvirtual.TestPoint as { Value: unknown }).Value }, ...(extra?.(ctx) ?? [])];
  } }));
  return calls;
}
describe('N2: participants compute from the world after the parent moves of the same step', () => {
  it('a composite moving the parent to X=10 and the point locally to X=2 gives the participant world X=12', async () => {
    const w = world(); const calls = participate();
    const step: RvOp = { ...h(), kind: 'composite', label: 'Move both', ops: [move('Cell/Frame', 10), move(w.path, 2)] };
    await w.doc.applyOp(step);
    const predicted = calls[0].targetWorld as Matrix4;
    expect(predicted.elements[12]).toBeCloseTo(12, 9);
    expect(w.p.matrixWorld.elements[12]).toBeCloseTo(12, 9);
  });
});

describe('N3: participant unsetField writes remain atomic and undoable', () => {
  it('undo restores the field and redo removes it without solving again', async () => {
    const w = world();
    const calls = participate((ctx) => [{ ...h(), kind: 'unsetField', nodePath: ctx.path, componentType: 'TestPoint', fieldName: 'Extra', prev: 'x' }]);
    await w.doc.applyOp(move(w.path, 0.3));
    expect('Extra' in w.block()).toBe(false);
    await w.doc.undo(); expect(w.block().Extra).toBe('x');
    await w.doc.redo(); expect('Extra' in w.block()).toBe(false);
    expect(w.block().Value).toBe(42); expect(calls).toHaveLength(1);
  });
});
