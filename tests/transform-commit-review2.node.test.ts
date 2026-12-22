// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 — Codex review round 2 (2026-11-26), the reduced design decided by
 * the orchestrator: synchronous participants, compensation bound to node
 * identity, a pending-edit fence for numeric/align, "no store" vs "no path". One test per
 * regression, red on the previous head.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Matrix4, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor, type RvExecutor } from '../src/core/ops/rv-unified-executors';
import type { RvPrimitiveOp, RvScenePrimitiveOp, RvTransformNodeOp } from '../src/core/ops/rv-unified-ops';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { sceneForwardStrict } from '../src/core/ops/rv-transform-commit-apply';
import { setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import type { RVViewer } from '../src/core/rv-viewer';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
import { persistPointMove } from '../src/core/hmi/robot-point-editor-persistence';
import { persistMovedPose } from '../src/core/hmi/rv-ik-target-edit-external';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); state.store = null; setExternalAxisHooks(null); vi.restoreAllMocks(); });

let seq = 0;
const h = () => ({ id: `op_r2_${++seq}`, ts: Date.now(), schemaV: 1 as const });
const move = (nodePath: string, x: number): RvTransformNodeOp => ({ ...h(), kind: 'transformNode', nodePath,
  transform: { position: [x, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] } });

function world() {
  const scene = new Scene(); const root = new Group(); root.name = 'Cell'; scene.add(root);
  const mk = (name: string, extras?: Record<string, unknown>) => { const n = new Object3D(); n.name = name; if (extras) n.userData.realvirtual = extras; root.add(n); return n; };
  const p = mk('P', { TestPoint: { Value: 1 } }), q = mk('Q', { TestPoint: { Value: 1 } }), other = mk('Other', { Note: { Value: 1 } });
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry(); root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const viewer = { scene, registry, currentModelRoot: root, signalStore: new SignalStore(), documentOpenId: 'doc-1', _loadGeneration: 0,
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {} } as unknown as RVViewer;
  const executor = new RvUnifiedExecutor(viewer, 'scene');
  const doc = new RvDocument({ id: 'd', name: 'D', mode: 'scene', executor }); cleanup.push(() => doc.dispose());
  const val = (n: Object3D, t = 'TestPoint') => (n.userData.realvirtual[t] as { Value: unknown }).Value;
  return { p, q, other, registry, viewer, executor, doc, val };
}
function participate(valueOf: (path: string) => unknown = () => 42, extra?: (path: string) => RvPrimitiveOp[]) {
  const calls: string[] = [];
  cleanup.push(registerTransformCommitParticipant('TestPoint', { expand(ctx) {
    calls.push(ctx.path);
    return [{ ...h(), kind: 'setField', nodePath: ctx.path, componentType: 'TestPoint', fieldName: 'Value', value: valueOf(ctx.path),
      prev: (ctx.node.userData.realvirtual.TestPoint as { Value: unknown }).Value }, ...(extra?.(ctx.path) ?? [])];
  } }));
  return calls;
}

describe('regression 1: compensation is bound to the captured node, never re-resolved by path', () => {
  it('a model replaced after the transform child is not touched; the original node goes back', async () => {
    const w = world(); participate();
    const replacement = new Object3D(); replacement.position.x = 9; replacement.userData.realvirtual = { TestPoint: { Value: 7 } };
    (w.executor as RvExecutor).forwardStrict = async (op: RvPrimitiveOp) => {
      await sceneForwardStrict(w.viewer, op as RvScenePrimitiveOp);
      if (op.kind === 'transformNode') {
        w.registry.registerNode('Cell/P', replacement);
        (w.viewer as unknown as { documentOpenId: string }).documentOpenId = 'doc-2';
      }
    };
    await expect(w.doc.applyOp(move('Cell/P', 0.5))).rejects.toThrow('The editing document changed');
    expect(replacement.position.x).toBe(9); expect(w.val(replacement)).toBe(7);
    expect(w.p.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });
});

describe('regressions 3/7: numeric pose edits are fenced like gestures', () => {
  it('a second edit while the first is pending is refused; the first failing restores the original pose', async () => {
    state.store = { applyOp: vi.fn() }; // a document-backed session (a live-only one is never fenced)
    const node = new Object3D(); new Scene().add(node);
    const c = { node } as unknown as IKEditCandidate;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let fail!: () => void;
    const self = Object.assign(Object.create(IKTargetEditPlugin.prototype), {
      active: null, _wtmp: new Vector3(), _mat: new Matrix4(), _q2: new Quaternion(), gizmo: null,
      mayEdit: () => true, worldQuat: (_n: Object3D, out: unknown) => out,
      commitMovedPose: vi.fn(() => new Promise<boolean>((_, rj) => { fail = () => rj(new Error('refused')); })),
    }) as { applyWorldPose(...a: unknown[]): void; commitMovedPose: ReturnType<typeof vi.fn> };
    self.applyWorldPose(c, new Vector3(1, 0, 0), new Quaternion(), [0, 0, 0], [0, 0, 0, 1]);
    self.applyWorldPose(c, new Vector3(2, 0, 0), new Quaternion(), [1, 0, 0], [0, 0, 0, 1]);
    expect(node.position.x).toBeCloseTo(1, 9); expect(self.commitMovedPose).toHaveBeenCalledTimes(1);
    fail(); await new Promise(r => setTimeout(r, 0));
    expect(node.position.x).toBe(0);
  });
});

describe('regressions 9/10: "no document" and "no path" are different', () => {
  it('9: an open document but no path resolves false (the pose goes back)', async () => {
    state.store = { applyOp: vi.fn() };
    await expect(persistPointMove({ node: new Object3D() } as unknown as IKEditCandidate, null, [0, 0, 0], [0, 0, 0, 1], null, null, () => true)).resolves.toBe(false);
  });

  it('10: a live-only rail session keeps the solved rail value live', async () => {
    const robot = {};
    setExternalAxisHooks({ linkOf: (r: unknown) => (r === robot ? {} : null) } as never);
    const target = { ExternalAxisPos: 10 };
    const c = { node: new Object3D(), robot, target, drives: [], externalSolved: { reachable: true, externalAxisMm: 200 } } as unknown as IKEditCandidate;
    await expect(persistMovedPose(c, 'Cell/P', [0, 0, 0], [0, 0, 0, 1], null) as Promise<boolean>).resolves.toBe(true);
    expect(target.ExternalAxisPos).toBe(200);
  });
});
