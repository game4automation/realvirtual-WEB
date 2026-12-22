// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 — the nine findings of the Codex review (2026-11-26), one test each
 * that is red without its fix (findings 4 and 9 live in the Private editor test).
 *  1 abort/identity reach every atomic child   2 gesture validity inside the queue
 *  3 failed store gives live values back        5 async reentrancy cannot block the queue
 *  6 macro replay solves normally without serialising participant values
 *  7 a failed numeric pose edit puts the point back   8 strict missing targets in every routing
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor, type RvExecutor } from '../src/core/ops/rv-unified-executors';
import type { RvOp, RvPrimitiveOp, RvScenePrimitiveOp, RvTransformNodeOp } from '../src/core/ops/rv-unified-ops';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { sceneForwardStrict, strictForward, type TransformCommitHost } from '../src/core/ops/rv-transform-commit-apply';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import { CommandRegistry, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { ERR_EDITOR_UNAVAILABLE } from '../src/core/editor/rv-editor-guard-core';
import { macroBookOf, MacroRecorder, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import type { RVViewer } from '../src/core/rv-viewer';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
import { persistPointMove } from '../src/core/hmi/robot-point-editor-persistence';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); state.store = null; vi.restoreAllMocks(); });

let seq = 0;
const h = () => ({ id: `op_r_${++seq}`, ts: Date.now(), schemaV: 1 as const });
const move = (nodePath: string, x: number): RvTransformNodeOp => ({ ...h(), kind: 'transformNode', nodePath,
  transform: { position: [x, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] } });

function world() {
  const scene = new Scene(); const root = new Group(); root.name = 'Cell'; scene.add(root);
  const p = new Object3D(); p.name = 'P'; p.userData.realvirtual = { TestPoint: { Value: 1 } }; root.add(p);
  const plain = new Object3D(); plain.name = 'Plain'; root.add(plain);
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry(); root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const viewer = { scene, registry, currentModelRoot: root, signalStore: new SignalStore(), documentOpenId: 'doc-1', _loadGeneration: 0,
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {} } as unknown as RVViewer;
  const executor = new RvUnifiedExecutor(viewer, 'scene');
  const doc = new RvDocument({ id: 'd', name: 'D', mode: 'scene', executor }); cleanup.push(() => doc.dispose());
  const value = () => (p.userData.realvirtual.TestPoint as { Value: unknown }).Value;
  return { scene, root, p, plain, registry, viewer, executor, doc, value };
}

function participate(valueOf: () => unknown = () => 42) {
  const calls = { n: 0 };
  cleanup.push(registerTransformCommitParticipant('TestPoint', { expand(ctx) {
    calls.n++;
    return [{ ...h(), kind: 'setField', nodePath: ctx.path, componentType: 'TestPoint', fieldName: 'Value', value: valueOf(),
      prev: (ctx.node.userData.realvirtual.TestPoint as { Value: unknown }).Value }];
  } }));
  return calls;
}

describe('finding 1: abort and identity reach every atomic child', () => {
  it('an abort after the transform child compensates it; the field write never lands', async () => {
    const w = world(); participate();
    const ac = new AbortController();
    (w.executor as RvExecutor).forwardStrict = async (op: RvPrimitiveOp) => {
      await sceneForwardStrict(w.viewer, op as RvScenePrimitiveOp);
      if (op.kind === 'transformNode') ac.abort(new Error('aborted mid-step'));
    };
    await expect(w.doc.applyOp(move('Cell/P', 0.5), { signal: ac.signal })).rejects.toThrow('aborted mid-step');
    expect(w.value()).toBe(1); expect(w.p.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });

  it('a document switch between two children compensates as well', async () => {
    const w = world(); participate();
    (w.executor as RvExecutor).forwardStrict = async (op: RvPrimitiveOp) => {
      await sceneForwardStrict(w.viewer, op as RvScenePrimitiveOp);
      if (op.kind === 'transformNode') (w.viewer as unknown as { documentOpenId: string }).documentOpenId = 'doc-2';
    };
    await expect(w.doc.applyOp(move('Cell/P', 0.5))).rejects.toThrow('The editing document changed');
    expect(w.value()).toBe(1); expect(w.p.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });
});

describe('finding 2: the gesture stays checked inside the document queue', () => {
  it('a gesture cancelled while the step waits in beforeEdit is not recorded', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const applied: RvOp[] = [];
    let entered = false;
    const executor: RvExecutor = {
      beforeEdit: () => { entered = true; return gate; },
      async applyForward(op) { applied.push(op); }, async applyInverse() {},
    };
    const doc = new RvDocument({ id: 'q', name: 'Q', mode: 'scene', executor }); cleanup.push(() => doc.dispose());
    state.store = doc;
    const node = new Object3D(); node.userData.realvirtual = { IKTarget: { AxisPos: [1] } };
    let valid = true;
    const stored = persistPointMove({ node } as unknown as IKEditCandidate, 'Cell/P', [0, 0, 0], [0, 0, 0, 1], null, null, () => valid);
    await vi.waitFor(() => expect(entered).toBe(true));
    valid = false; release();
    await expect(stored).rejects.toThrow('The editing document changed');
    expect(doc.ops).toHaveLength(0); expect(applied).toHaveLength(0);
  });
});

type PluginInternals = {
  commitMovedPose(c: IKEditCandidate, p: [number, number, number], q: [number, number, number, number], sourceAngles: readonly number[] | null): Promise<boolean>;
  applyWorldPose(c: IKEditCandidate, wp: unknown, wq: unknown, p: [number, number, number], q: [number, number, number, number]): void;
};

describe('finding 3: a move that is not stored gives the live replay values back', () => {
  it.each(['false', 'reject'] as const)('persist %s -> live AxisPos and ExternalAxisPos as before', async how => {
    const node = new Object3D();
    const target = new RVIKTarget(node); target.AxisPos = [1, 2, 3, 4, 5, 6]; target.ExternalAxisPos = 25;
    const c = { node, target, ikPath: { node }, drives: Array.from({ length: 6 }, (_, i) => ({ currentPosition: 10 + i, Direction: 'RotationZ', UseLimits: false, LowerLimit: -180, UpperLimit: 180 })) } as unknown as IKEditCandidate;
    const self = Object.assign(Object.create(IKTargetEditPlugin.prototype), {
      candidates: [c], viewer: { registry: { getPathForNode: () => null } }, _limitRefused: false,
      mayEdit: () => true, resolve: () => true, refuseUnavailableExternalEdit: () => false, pushEditState: () => {},
      // The rail adapter writes the rail value ahead, like rv-ik-target-edit-external.
      persistPose: () => { target.ExternalAxisPos = 125; return how === 'false' ? Promise.resolve(false) : Promise.reject(new Error('refused')); },
    }) as PluginInternals;
    // J1c/R2 makes the solved angles an explicit input; the optimistic write
    // and both failure rollback assertions remain the existing contract.
    const stored = self.commitMovedPose(c, [0, 0, 0], [0, 0, 0, 1], [10, 11, 12, 13, 14, 15]);
    expect(target.AxisPos).toEqual([10, 11, 12, 13, 14, 15]); // optimistic
    if (how === 'false') await expect(stored).resolves.toBe(false); else await expect(stored).rejects.toThrow('refused');
    expect(target.AxisPos).toEqual([1, 2, 3, 4, 5, 6]); expect(target.ExternalAxisPos).toBe(25);
  });
});

describe('finding 5 (round 2: participants are synchronous): no participant can hold the queue', () => {
  it('review 3 (R2-3): an async participant is refused at REGISTRATION — it never runs, so nothing can resume and write', async () => {
    const w = world();
    let ran = false;
    expect(() => registerTransformCommitParticipant('TestPoint', { expand: (async () => {
      ran = true; await Promise.resolve(); await w.doc.applyOp(move('Cell/Plain', 8)); return [];
    }) as never })).toThrow(/must be synchronous/);
    await w.doc.applyOp(move('Cell/P', 0.5));
    await new Promise(r => setTimeout(r, 0));
    expect(ran).toBe(false); expect(w.plain.position.x).toBe(0);
    expect(w.doc.ops.map(o => o.kind)).toEqual(['transformNode']);
  });
});

describe('macro variant (a): a command replay is a new edit with its own participant values', () => {
  it('a command records no participant values and replay solves again', async () => {
    const w = world(); let solved = 42; const calls = participate(() => solved);
    const registry = new CommandRegistry();
    const viewer = { modes: { activeMode: 'editor' }, selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } } as unknown as RVViewer;
    registry.attachViewer(viewer);
    const impl: CommandImpl<{ path: string }, unknown> = {
      enabled: () => true, async run(_c, a) { await w.doc.applyOp(move(a.path, 0.25)); return { ok: true }; },
      resolveArgs: (_c, a) => ({ path: a.path }),
    };
    registry.register({ id: 'editor.zeroPositionLike', label: 'z', readOnly: false, scope: 'none', available: true, macro: true,
      unavailableReason: ERR_EDITOR_UNAVAILABLE, argsSchema: { path: 'string' }, impl: async () => impl, eagerImpl: impl });
    const recorder = new MacroRecorder(); cleanup.push(() => recorder._resetForTest());
    recorder.start(w.doc, macroBookOf(w.doc), 'm', { name: 'D' });
    await runCommandStep({ command: 'editor.zeroPositionLike', args: { path: 'Cell/P' }, registry, recorder, doc: w.doc, viewer });
    const line = macroBookOf(w.doc).macros.get('m')!.steps[0] as RvMacroCommandStep;
    expect(line).not.toHaveProperty('participants');
    await w.doc.undo(); expect(w.value()).toBe(1);
    solved = 99; const before = calls.n;
    await runCommandStep({ command: line.command, args: line.args, registry, recorder, doc: w.doc, viewer, record: false });
    expect(calls.n).toBe(before + 1); expect(w.value()).toBe(99); expect(w.p.position.x).toBe(0.25);
  });
});

describe('finding 7: a numeric pose edit that is not stored puts the point back', () => {
  it('a rejected store restores the pose and handles the rejection', async () => {
    const node = new Object3D(); new Scene().add(node);
    const c = { node } as unknown as IKEditCandidate;
    const unhandled = vi.fn(); process.on('unhandledRejection', unhandled); cleanup.push(() => process.off('unhandledRejection', unhandled));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const self = Object.assign(Object.create(IKTargetEditPlugin.prototype), {
      active: null, _wtmp: new (await import('three')).Vector3(), _mat: new (await import('three')).Matrix4(), _q2: new (await import('three')).Quaternion(),
      mayEdit: () => true, worldQuat: (_n: Object3D, out: unknown) => out,
      commitMovedPose: () => Promise.reject(new Error('guard refused')),
    }) as PluginInternals;
    const { Vector3, Quaternion } = await import('three');
    self.applyWorldPose(c, new Vector3(0.7, 0, 0), new Quaternion(), [0, 0, 0], [0, 0, 0, 1]);
    expect(node.position.x).toBeCloseTo(0.7, 9);
    await new Promise(r => setTimeout(r, 0));
    expect(node.position.x).toBe(0); expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('finding 8: a missing target is a failure in the asset routing too', () => {
  it('strictForward refuses a field write to a missing node before the (tolerant) asset executor runs', async () => {
    const applyForward = vi.fn(async () => {});
    const host = { mode: 'asset', executor: { resolveNode: () => null, applyForward, applyInverse: async () => {} } } as unknown as TransformCommitHost;
    await expect(strictForward(host, { ...h(), kind: 'setField', nodePath: 'Cell/Gone', componentType: 'TestPoint', fieldName: 'Value', value: 1, prev: 0 }))
      .rejects.toThrow('node not found: Cell/Gone');
    expect(applyForward).not.toHaveBeenCalled();
  });
});
