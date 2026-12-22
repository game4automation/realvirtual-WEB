// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 Phase 0 — characterization of how a moved path point is stored.
 *
 * Measured before the transform-commit participant existed, kept as a guard
 * afterwards: the answers below are what Phase 1 had to preserve.
 *
 *  (a) HMI point editor: `persistPointPose` writes into `getSceneStore()` — the
 *      scene lineage — as ONE history entry `Move path point` holding the
 *      transform and the AxisPos write. One undo takes both back.
 *  (b) Asset editor: the point editor still writes into `getSceneStore()`. A
 *      bound editor shares that SAME `RvDocument` in the `asset` projection
 *      (`rv-asset-document.ts`, plan-711), so the entry lands in the editor's
 *      history too, and its children route to TWO targets: the scale-less
 *      transform to the frozen-safe scene path, the AxisPos write to the asset
 *      executor (`resolveOpTarget`). A participant therefore belongs in the
 *      document core, not in one facade.
 *  (c) MCP waypoint edits: a list of ops inside one `withTransaction` is ONE
 *      composite step.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { RvDocument } from '../src/core/ops/rv-document';
import { resolveOpTarget, type RvExecutor } from '../src/core/ops/rv-unified-executors';
import type { RvOp, RvPrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';

const state = vi.hoisted(() => ({ store: null as RvDocument | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));

import { persistPointPose } from '../src/core/hmi/robot-point-editor-persistence';

/** Records what was applied, per op id, with composites fanned out like the real executor. */
class Recorder implements RvExecutor {
  readonly applied: RvPrimitiveOp[] = [];
  async applyForward(op: RvOp): Promise<void> {
    if (op.kind === 'composite') { for (const c of op.ops) await this.applyForward(c); return; }
    this.applied.push(op);
  }
  async applyInverse(op: RvOp): Promise<void> {
    if (op.kind === 'composite') { for (let i = op.ops.length - 1; i >= 0; i--) await this.applyInverse(op.ops[i]); return; }
    const at = this.applied.findIndex(a => a.id === op.id);
    if (at >= 0) this.applied.splice(at, 1);
  }
}

function candidate(): IKEditCandidate {
  const node = new Object3D(); node.name = 'P1';
  node.position.set(0.1, 0.2, 0.3);
  node.userData.realvirtual = { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6] } };
  const drives = Array.from({ length: 6 }, () => ({ Direction: 'RotationZ', UseLimits: false, LowerLimit: -180, UpperLimit: 180, currentPosition: 0 }));
  return { node, robot: {}, target: {}, ikPath: {}, drives, params: null } as unknown as IKEditCandidate;
}

afterEach(() => { state.store?.dispose(); state.store = null; });

describe('plan-2516 Phase 0: where a moved path point is stored today', () => {
  it.each(['scene', 'asset'] as const)('(a/b) one history entry "Move path point" in the %s projection', async mode => {
    const executor = new Recorder();
    state.store = new RvDocument({ id: 'd', name: 'D', mode, executor });
    const c = candidate();
    persistPointPose(c, 'Cell/P1', [0, 0, 0], [0, 0, 0, 1], [10, 20, 30, 40, 50, 60], () => [c], () => true, () => {});
    await whenDocumentSettled(state.store);
    expect(state.store.ops).toHaveLength(1);
    const entry = state.store.ops[0];
    expect(entry).toMatchObject({ kind: 'composite', label: 'Move path point',
      ops: [{ kind: 'transformNode', nodePath: 'Cell/P1' }, { kind: 'setField', componentType: 'IKTarget', fieldName: 'AxisPos', value: [10, 20, 30, 40, 50, 60] }] });
    const [transform, field] = (entry as Extract<RvOp, { kind: 'composite' }>).ops;
    // No scale: the transform takes the frozen-safe scene path in BOTH projections.
    expect(transform.kind === 'transformNode' && transform.transform.scale).toBeUndefined();
    expect(resolveOpTarget(transform, mode)).toBe('scene');
    expect(resolveOpTarget(field, mode)).toBe(mode);
    await state.store.undo();
    expect(executor.applied).toEqual([]);
    expect(state.store.ops).toHaveLength(0);
  });

  it('(a) an unreachable pose stores an EMPTY AxisPos in the same entry', async () => {
    state.store = new RvDocument({ id: 'd', name: 'D', mode: 'scene', executor: new Recorder() });
    const c = candidate();
    persistPointPose(c, 'Cell/P1', [0, 0, 0], [0, 0, 0, 1], null, () => [c], () => true, () => {});
    await whenDocumentSettled(state.store);
    expect(state.store.ops).toHaveLength(1);
    expect((state.store.ops[0] as Extract<RvOp, { kind: 'composite' }>).ops[1]).toMatchObject({ value: [], prev: [1, 2, 3, 4, 5, 6] });
  });

  it('(c) a list of ops inside one transaction is ONE composite step (the MCP waypoint route)', async () => {
    const doc = new RvDocument({ id: 'd', name: 'D', mode: 'scene', executor: new Recorder() });
    const h = (id: string) => ({ id, ts: Date.now(), schemaV: 1 as const });
    await doc.withTransaction('Edit IK waypoint', async () => {
      await doc.applyOp({ ...h('t'), kind: 'transformNode', nodePath: 'Cell/P1',
        transform: { position: [1, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] } });
      await doc.applyOp({ ...h('f'), kind: 'setField', nodePath: 'Cell/P1', componentType: 'IKTarget', fieldName: 'AxisPos', value: [], prev: [1] });
    });
    expect(doc.ops).toHaveLength(1);
    expect(doc.ops[0]).toMatchObject({ kind: 'composite', label: 'Edit IK waypoint', ops: [{ id: 't' }, { id: 'f' }] });
    doc.dispose();
  });
});
