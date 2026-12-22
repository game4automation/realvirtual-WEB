// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 Phase 1 (9.3) — the IKTarget transform-commit participant: what a
 * moved path point stores, with the solver behind a counting seam. The same
 * participant inside a real document (one step, undo restores the taught
 * state, no solve on undo/redo) is the second half.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { Group, Matrix4, Object3D, Scene } from 'three';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import type { TransformCommitContext } from '../src/core/engine/rv-transform-commit-types';
import { ikTargetTransformParticipant, pointRobotProblemId, type PointMoveSolve } from '../src/core/hmi/robot-point-transform-participant';
import { getProblem, clearAllProblems } from '../src/core/hmi/problems-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import type { RvPrimitiveOp, RvTransformNodeOp } from '../src/core/ops/rv-unified-ops';
import type { IkSolveOutcome } from '../src/core/engine/rv-ik-authoring';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVViewer } from '../src/core/rv-viewer';
import { registerIKPointBindingProvider } from '../src/core/engine/rv-ik-point-binding';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); setExternalAxisHooks(null); clearAllProblems(); vi.restoreAllMocks(); });

const TAUGHT = [1, 2, 3, 4, 5, 6];
const SOLVED = [11, 12, 13, 14, 15, 16];

function outcome(o: Partial<IkSolveOutcome>): IkSolveOutcome {
  return { reachable: false, solveFrame: 'base', tier: 'full', solver: 'chain', solutions: [], selectedIndex: -1, angles: null,
    refusal: null, refusalCode: null, limitRejected: 0, ...o } as IkSolveOutcome;
}

function drives(limit?: number) {
  return Array.from({ length: 6 }, (_, i) => ({ Direction: 'RotationZ', UseLimits: limit !== undefined, LowerLimit: -(limit ?? 180),
    UpperLimit: limit ?? 180, currentPosition: 100 + i }));
}

function point(opts: { robots?: number; declaredRail?: boolean; limit?: number } = {}) {
  const scene = new Scene(); const root = new Group(); root.name = 'Cell'; scene.add(root);
  const node = new Object3D(); node.name = 'P'; root.add(node);
  node.userData.realvirtual = { IKTarget: { AxisPos: [...TAUGHT], ExternalAxisPos: 25, ExternalAxisMode: 'Auto' } };
  const live = new RVIKTarget(node); live.AxisPos = [...TAUGHT]; live.ExternalAxisPos = 25;
  const d = drives(opts.limit);
  const robot = { getAxisDrives: () => d, externalAxisDeclared: () => !!opts.declaredRail } as unknown as RVRobotIK;
  const robots = Array.from({ length: opts.robots ?? 1 }, (_, i) => (i === 0 ? robot : { ...robot } as RVRobotIK));
  const registry = {
    componentOn: (n: Object3D, t: string) => (n === node && t === 'IKTarget' ? live : null),
    getAll: (t: string) => (t === 'IKPath' ? robots.map(r => ({ instance: { targets: [live], robot: r } })) : []),
  } as unknown as NodeRegistry;
  const solve = vi.fn<PointMoveSolve>(() => outcome({ reachable: true, angles: [...SOLVED], externalAxisMm: 125 }));
  const participant = ikTargetTransformParticipant(() => registry, solve);
  const op: RvTransformNodeOp = { id: 't', ts: 0, schemaV: 1, kind: 'transformNode', nodePath: 'Cell/P',
    transform: { position: [0.1, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] } };
  const ctx = (o: RvTransformNodeOp = op, composite: RvPrimitiveOp[] = [o]): TransformCommitContext =>
    ({ node, path: 'Cell/P', op: o, composite, lineage: 'scene', targetWorld: new Matrix4() });
  const expand = (c = ctx()) => participant.expand(c) as RvPrimitiveOp[];
  return { node, live, robot, drives: d, solve, expand, ctx, op };
}

describe('IKTarget participant: what a moved point stores', () => {
  it('reachable: the re-solved angles, seeded with the stored ones; Auto rail inputs passed on', () => {
    const p = point();
    expect(p.expand()).toEqual([expect.objectContaining({ kind: 'setField', componentType: 'IKTarget', fieldName: 'AxisPos', value: SOLVED, prev: TAUGHT })]);
    expect(p.solve).toHaveBeenCalledTimes(1);
    expect(p.solve.mock.calls[0][2]).toEqual(TAUGHT);
    expect(p.solve.mock.calls[0][3]).toEqual({ mode: 'Auto', valueMm: 25, previousMm: 25 });
  });

  it('unreachable: AxisPos [] ("not taught") in the same step, never the old angles', () => {
    const p = point(); p.solve.mockReturnValue(outcome({ reachable: false }));
    expect(p.expand()).toEqual([expect.objectContaining({ fieldName: 'AxisPos', value: [], prev: TAUGHT })]);
  });

  it('joint limits refuse the move (reachable outside the limits, or limit-rejected)', () => {
    const p = point({ limit: 10 });
    expect(() => p.expand()).toThrow(/joint limits/);
    const q = point(); q.solve.mockReturnValue(outcome({ reachable: false, limitRejected: 2, refusal: 'Limits refuse it.' }));
    expect(() => q.expand()).toThrow('Limits refuse it.');
  });

  it('the caller solved already (AxisPos in the step): nothing added, no solve', () => {
    const p = point();
    const axis: RvPrimitiveOp = { id: 'a', ts: 0, schemaV: 1, kind: 'setField', nodePath: 'Cell/P', componentType: 'IKTarget', fieldName: 'AxisPos', value: [9], prev: TAUGHT };
    expect(p.expand(p.ctx(p.op, [p.op, axis]))).toEqual([]);
    expect(p.solve).not.toHaveBeenCalled();
  });

  it('J1c/S4: a pre-solved composite still empties AxisPos when two robots share the moved point', () => {
    const p = point({ robots: 2 });
    const axis: RvPrimitiveOp = { id: 'shared-axis', ts: 0, schemaV: 1, kind: 'setField',
      nodePath: 'Cell/P', componentType: 'IKTarget', fieldName: 'AxisPos', value: SOLVED, prev: TAUGHT };
    const input = structuredClone(axis);
    expect(p.expand(p.ctx(p.op, [p.op, axis]))).toEqual([
      expect.objectContaining({ fieldName: 'AxisPos', value: [], prev: TAUGHT }),
    ]);
    expect(axis).toEqual(input); expect(p.solve).not.toHaveBeenCalled();
    expect(getProblem(pointRobotProblemId('Cell/P'))?.title).toContain('several robots');
  });

  it.each(['MotionTarget with its work object', 'pathConflict'])(
    '%s: an exempt shared-point move preserves taught angles unless the caller writes AxisPos', reason => {
      vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo', 'robot.pointBinding']);
      const p = point({ robots: 2 });
      // The binding provider owns both exemption reasons; the participant must
      // respect its decision before applying shared-point authoring policy.
      const retarget = vi.fn(() => false);
      cleanup.push(registerIKPointBindingProvider({ robot: () => null, retarget }));
      expect(p.expand(), reason).toEqual([]);
      expect(retarget).toHaveBeenCalledWith(expect.anything(), p.ctx());
      expect(p.live.AxisPos).toEqual(TAUGHT); expect(p.node.userData.realvirtual.IKTarget.AxisPos).toEqual(TAUGHT);
      expect(p.solve).not.toHaveBeenCalled(); expect(getProblem(pointRobotProblemId('Cell/P'))).toBeUndefined();
      const axis: RvPrimitiveOp = { id: 'explicit-teach', ts: 0, schemaV: 1, kind: 'setField',
        nodePath: 'Cell/P', componentType: 'IKTarget', fieldName: 'AxisPos', value: SOLVED, prev: TAUGHT };
      expect(p.expand(p.ctx(p.op, [p.op, axis]))).toEqual([
        expect.objectContaining({ fieldName: 'AxisPos', value: [], prev: TAUGHT }),
      ]);
    },
  );

  it('a point carries no scale: a scale change is refused, the unchanged Unity mirror is not', () => {
    const p = point(); p.node.scale.set(-1, 1, 1);
    const scaled = (s: [number, number, number]): RvTransformNodeOp => ({ ...p.op, transform: { ...p.op.transform, scale: s }, prev: { ...p.op.prev, scale: [-1, 1, 1] } });
    expect(() => p.expand(p.ctx(scaled([-2, 1, 1])))).toThrow(/no scale/);
    expect(p.expand(p.ctx(scaled([-1, 1, 1])))).toHaveLength(1);
  });

  it.each([0, 2])('%i robots: no guess — AxisPos [] and a Problems entry naming the point', robots => {
    const p = point({ robots });
    expect(p.expand()).toEqual([expect.objectContaining({ fieldName: 'AxisPos', value: [] })]);
    expect(p.solve).not.toHaveBeenCalled();
    expect(getProblem(pointRobotProblemId('Cell/P'))?.detail).toContain('"P"');
  });

  it('an untaught first point ignores volatile angles and uses the preferred reference', () => {
    const p = point();
    p.node.userData.realvirtual.IKTarget.AxisPos = [];
    p.live.AxisPos = [];
    p.live.lastTaughtAxisPos = [7, 7, 7, 7, 7, 7];
    p.expand(); expect(p.solve.mock.calls[0][2]).toEqual([0, 0, 0, 0, 0, 0]);
    p.live.lastTaughtAxisPos = null;
    p.expand(); expect(p.solve.mock.calls[1][2]).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('R7: the live component keeps the last taught angles only while not taught (reapplyConfig)', () => {
    const p = point();
    p.node.userData.realvirtual.IKTarget.AxisPos = [];
    p.live.reapplyConfig(); expect(p.live.lastTaughtAxisPos).toEqual(TAUGHT); expect(p.live.AxisPos).toEqual([]);
    p.node.userData.realvirtual.IKTarget.AxisPos = [...SOLVED];
    p.live.reapplyConfig(); expect(p.live.lastTaughtAxisPos).toBeNull();
  });

  it('rail robot: the solved rail value with the angles; unreachable keeps the stored rail value', () => {
    const p = point();
    setExternalAxisHooks({ linkOf: (r: RVRobotIK) => (r === p.robot ? {} : null) } as never);
    expect(p.expand()).toEqual([
      expect.objectContaining({ fieldName: 'AxisPos', value: SOLVED }),
      expect.objectContaining({ fieldName: 'ExternalAxisPos', value: 125, prev: 25 }),
    ]);
    p.solve.mockReturnValue(outcome({ reachable: false }));
    expect(p.expand()[1]).toMatchObject({ fieldName: 'ExternalAxisPos', value: 25 });
  });

  it('a declared but unavailable rail refuses the move', () => {
    const p = point({ declaredRail: true }); p.solve.mockReturnValue(outcome({ reachable: false, refusal: 'The rail is missing.' }));
    expect(() => p.expand()).toThrow('The rail is missing.');
  });
});

describe('S3/R9: the participant is required and loads with its component', () => {
  it('IKTarget declares the transform commit eagerly; robot tools activate on component:IKTarget', async () => {
    const { transformCommitMatchesOn } = await import('../src/core/engine/rv-transform-commit-participants');
    const n = new Object3D(); n.userData.realvirtual = { IKTarget: {} };
    expect(transformCommitMatchesOn(n)?.[0]?.declaration).toEqual({ loadingReason: 'Robot tools are loading', feature: 'robot-quick-program' });
    const { defineRobotQuickProgramFeature } = await import('../src/features/robot-quick-program.register');
    let activation: readonly string[] = [];
    defineRobotQuickProgramFeature({ define: (d: { activation: readonly string[] }) => { activation = d.activation; } } as never);
    expect(activation).toContain('component:IKTarget');
    expect(activation).toContain('component:RobotIK');
  });
});

describe('IKTarget participant inside a document: one step, undo without solving', () => {
  function doc() {
    const p = point();
    const scene = p.node.parent!.parent as Scene;
    const registry = new NodeRegistry();
    p.node.parent!.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    registry.register('IKTarget', 'Cell/P', p.live);
    vi.spyOn(registry, 'getAll').mockImplementation(((t: string) => (t === 'IKPath' ? [{ instance: { targets: [p.live], robot: p.robot } }] : [])) as never);
    const viewer = { scene, registry, currentModelRoot: p.node.parent, signalStore: new SignalStore(), documentOpenId: 'd', _loadGeneration: 0,
      markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {} } as unknown as RVViewer;
    cleanup.push(registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => registry, p.solve)));
    const d = new RvDocument({ id: 'd', name: 'D', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
    cleanup.push(() => d.dispose());
    return { ...p, d };
  }
  const raw = (n: Object3D) => n.userData.realvirtual.IKTarget;

  it('move -> one composite with the angles; undo restores the taught state; redo the moved one; no further solve', async () => {
    const w = doc();
    await w.d.applyOp({ ...w.op, id: 'm1' });
    expect(w.d.ops).toHaveLength(1);
    expect(w.d.ops[0]).toMatchObject({ kind: 'composite', ops: [{ kind: 'transformNode' }, { fieldName: 'AxisPos', value: SOLVED }] });
    expect(raw(w.node).AxisPos).toEqual(SOLVED); expect(w.live.AxisPos).toEqual(SOLVED);
    await w.d.undo();
    expect(w.node.position.x).toBe(0); expect(raw(w.node).AxisPos).toEqual(TAUGHT); expect(w.live.AxisPos).toEqual(TAUGHT);
    await w.d.redo();
    expect(raw(w.node).AxisPos).toEqual(SOLVED); expect(w.live.AxisPos).toEqual(SOLVED);
    expect(w.solve).toHaveBeenCalledTimes(1);
  });

  it('an untaught first point uses the same preferred reference before and after reload', async () => {
    const w = doc();
    await w.d.applyOp({ ...w.op, id: 'm1' });
    w.solve.mockReturnValueOnce(outcome({ reachable: false }));
    await w.d.applyOp({ ...w.op, id: 'm2', transform: { ...w.op.transform, position: [5, 0, 0] } });
    expect(raw(w.node).AxisPos).toEqual([]); expect(w.live.lastTaughtAxisPos).toEqual(SOLVED);
    await w.d.applyOp({ ...w.op, id: 'm3', transform: { ...w.op.transform, position: [0.2, 0, 0] } });
    expect(w.solve.mock.calls[2][2]).toEqual([0, 0, 0, 0, 0, 0]);
    // "Reload": a rebuilt component has no volatile seed.
    raw(w.node).AxisPos = [];
    w.live.lastTaughtAxisPos = null;
    await w.d.applyOp({ ...w.op, id: 'm5', transform: { ...w.op.transform, position: [0.4, 0, 0] } });
    expect(w.solve.mock.calls.at(-1)![2]).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('a refused move leaves pose, angles and history as they were', async () => {
    const w = doc(); w.solve.mockReturnValue(outcome({ reachable: false, limitRejected: 1, refusal: 'Limits.' }));
    await expect(w.d.applyOp({ ...w.op, id: 'm1' })).rejects.toThrow('Limits.');
    expect(w.node.position.x).toBe(0); expect(raw(w.node).AxisPos).toEqual(TAUGHT); expect(w.d.ops).toHaveLength(0);
  });
});
