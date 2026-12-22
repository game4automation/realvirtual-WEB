// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2592 Phase 1 — robot programs (IKPath) follow their placement.
 *
 * A REAL `RvDocument` over the production scene executors and a REAL
 * `LayoutPlannerPlugin` (`helpers/planner-program-rig`). Every writer of a
 * placement transform goes through `buildPlacementTransformOp`; the programs
 * bound to the placement move in the SAME op / undo step (K3), shared waypoints
 * stay (K2), excluded nodes under a carried program stay world-fixed (K10), carried
 * IK points keep their joint values byte for byte (K11). The edit is built inside
 * the document queue, so rapid edits never lose a step (gate finding 1).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Vector3 } from 'three';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvOp, RvSceneOp } from '../src/core/ops/rv-unified-ops';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import type { RVViewer } from '../src/core/rv-viewer';
import { MultiSelectPivot } from '../src/plugins/layout-planner/multi-select-pivot';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { isPlacementCarried } from '../src/core/engine/rv-placement-carried';
import { ikTargetTransformParticipant, pointRobotProblemId, type PointMoveSolve } from '../src/core/hmi/robot-point-transform-participant';
import { buildPlacementTransformOp } from '../src/core/hmi/placement-transform-op';
import { getProblems } from '../src/core/hmi/problems-store';
import { flipPlacedComponent } from '../src/plugins/snap-point/snap-flip-service';
import { bootProgramRig, expectMatrix, moved, world, type ProgramRig } from './helpers/planner-program-rig';
import { GLB_ENTRY } from './_layout-planner-async-harness';

const h = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => h.store }));

const boot = (opts: { nested?: boolean } = {}): Promise<ProgramRig> => bootProgramRig(s => { h.store = s; }, opts);
const ops = (rig: ProgramRig): RvOp[] => (rig.doc as unknown as { _ops: RvOp[] })._ops;
type Gizmo = { onDragEnd: (() => void) | null; onDraggingChanged: ((d: boolean) => void) | null; target: Object3D | null };
const tc = (rig: ProgramRig): Gizmo => (rig.harness.plugin as unknown as { _transformControls: Gizmo })._transformControls;
const carriedNodes = (rig: ProgramRig): Object3D[] => [rig.program, rig.child, rig.loose, rig.twin];
const bytes = (n: Object3D): string => JSON.stringify(n.userData.realvirtual.IKTarget);
const solveStub = () => vi.fn<PointMoveSolve>(() => ({ reachable: false, limitRejected: 0, solveFrame: 'base', tier: 'none' } as never));
const refusedProblem = (): boolean => getProblems().some(p => p.id === 'placement-move-refused');
function scaleParent(rig: ProgramRig, n: Object3D, scale: [number, number, number]): Group {
  const frame = new Group(); frame.name = 'ScaledFrame'; frame.scale.set(...scale);
  rig.harness.viewer.scene.add(frame); frame.updateMatrixWorld(true); frame.attach(n); frame.updateMatrixWorld(true);
  return frame;
}
const runOk = async (rig: ProgramRig, id: string, args: unknown) => {
  const r = await rig.run(id, args); await rig.settle();
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r;
};

describe('plan-2592 Phase 1 - IKPath programs follow the placement', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  const cleanup: Array<() => void> = [];
  beforeEach(() => { localStorage.removeItem('rv-layout-autosave'); warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { for (const c of cleanup.splice(0)) c(); warn.mockRestore(); h.store = null; localStorage.removeItem('rv-layout-autosave'); });

  it('layout.move (MCP): move + rotate + raise carry the program and its addressed points rigidly, in ONE undo step', async () => {
    const rig = await boot();
    const ops0 = rig.doc.opCount;
    let result: Awaited<ReturnType<ProgramRig['run']>> | null = null;
    const { before, D } = await moved(rig, [...carriedNodes(rig), rig.shared],
      async () => { result = await rig.run('layout.move', { id: rig.id, x: 2, y: 0.7, z: -1, ry: 90 }); });
    expect(result!.ok, JSON.stringify(result)).toBe(true);
    expect(rig.doc.opCount).toBe(ops0 + 1);
    for (const n of carriedNodes(rig)) expectMatrix(world(n), D.clone().multiply(before.get(n)!));
    expectMatrix(world(rig.shared), before.get(rig.shared)!);
    const value = (result as unknown as { value: { carried: string[]; skipped: Array<{ nodePath: string; reason: string }> } }).value;
    expect(value.carried).toEqual(expect.arrayContaining([rig.registry.getPathForNode(rig.program), rig.registry.getPathForNode(rig.loose)]));
    expect(value.carried).not.toContain(rig.registry.getPathForNode(rig.child)); // follows its program
    expect(value.skipped).toEqual([{ nodePath: rig.registry.getPathForNode(rig.shared), reason: 'shared-waypoint' }]);
    await rig.doc.undo(); await rig.settle();
    for (const n of before.keys()) expectMatrix(world(n), before.get(n)!);
    expect(rig.root.position.x).toBeCloseTo(0, 6);
    await rig.doc.redo(); await rig.settle();
    for (const n of carriedNodes(rig)) expectMatrix(world(n), D.clone().multiply(before.get(n)!));
  });

  it('finding 1: rapid Inspector updates WITHOUT settle and a delayed first apply - the program follows the full motion, ONE undo step', async () => {
    const rig = await boot();
    rig.liveEvents();
    const path = rig.registry.getPathForNode(rig.root)!;
    const ops0 = rig.doc.opCount, before = world(rig.program), rootBefore = world(rig.root);
    const release = rig.gate.hold();
    for (let i = 1; i <= 3; i++) {
      const x = 0.5 * i, ry = 0.2 * i;
      rig.root.position.set(x, 0.1 * i, 0); rig.root.rotation.set(0, ry, 0); rig.root.updateMatrixWorld(true);
      rig.harness.viewer.emit('layout-transform-update' as never, { path, position: [x, 0.1 * i, 0], rotation: [0, ry * 180 / Math.PI, 0] } as never);
    }
    release();
    await rig.settle();
    expect(rig.doc.opCount).toBe(ops0 + 1);
    const D = world(rig.root).multiply(rootBefore.invert());
    expectMatrix(world(rig.program), D.clone().multiply(before));
    await rig.doc.undo(); await rig.settle();
    expectMatrix(world(rig.program), before);
    expect(rig.root.position.x).toBeCloseTo(0, 6);
  });

  it('a waypoint shared by two programs bound to the SAME placement moves (K2)', async () => {
    const rig = await boot();
    const { before, D } = await moved(rig, [rig.twin, rig.program], () => runOk(rig, 'layout.move', { id: rig.id, x: 1, y: 0, z: 0 }));
    expectMatrix(world(rig.twin), D.clone().multiply(before.get(rig.twin)!));
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
  });

  it('K10: a shared waypoint UNDER a carried program stays fixed in world space; undo/redo restore both', async () => {
    const rig = await boot();
    (rig.other as unknown as { _path: RVIKTarget[] })._path.push(rig.tChild);
    const localBefore = rig.child.position.clone();
    const { before, D } = await moved(rig, [rig.program, rig.child], () => runOk(rig, 'layout.move', { id: rig.id, x: 3, y: 0.2, z: 1, ry: 45 }));
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
    expectMatrix(world(rig.child), before.get(rig.child)!);
    expect(rig.child.position.distanceTo(localBefore)).toBeGreaterThan(1e-3);
    await rig.doc.undo(); await rig.settle();
    expectMatrix(world(rig.child), before.get(rig.child)!);
    expect(rig.child.position.distanceTo(localBefore)).toBeLessThan(1e-9);
    await rig.doc.redo(); await rig.settle();
    expectMatrix(world(rig.child), before.get(rig.child)!);
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
  });

  it('finding 3: an UNBOUND program under a carried program, and the points only it addresses, stay world-fixed; undo/redo', async () => {
    const rig = await boot();
    // Q is a child of the carried Program1 (explicit program parents exist); its robot does not move.
    const q = rig.node('ProgramQ', rig.program, [0, 0.5, 0.5]);
    const qChild = rig.node('QPoint', q, [0.1, 0, 0], true);
    const qSibling = rig.node('QSibling', rig.program, [0, -0.2, 0.3], true); // addressed only by Q, under Program1
    rig.ikPath(q, rig.outsideRobot, [rig.target(qChild), rig.target(qSibling)]);
    rig.harness.viewer.scene.updateMatrixWorld(true);
    const { before, D } = await moved(rig, [rig.program, q, qChild, qSibling],
      () => runOk(rig, 'layout.move', { id: rig.id, x: -2, y: 0.3, z: 1, ry: 60 }));
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
    for (const n of [q, qChild, qSibling]) expectMatrix(world(n), before.get(n)!);
    await rig.doc.undo(); await rig.settle();
    for (const n of [rig.program, q, qChild, qSibling]) expectMatrix(world(n), before.get(n)!);
    await rig.doc.redo(); await rig.settle();
    for (const n of [q, qChild, qSibling]) expectMatrix(world(n), before.get(n)!);
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
  });

  it('K11: co-moved points keep AxisPos/ExternalAxisPos byte-identical; a point moved alone still re-solves', async () => {
    const rig = await boot();
    const solve = solveStub();
    cleanup.push(registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => rig.registry, solve)));
    const loose0 = bytes(rig.loose), twin0 = bytes(rig.twin);
    await runOk(rig, 'layout.move', { id: rig.id, x: 2, y: 0.5, z: 2, ry: 30 });
    expect(solve).not.toHaveBeenCalled();
    expect(bytes(rig.loose)).toBe(loose0); expect(bytes(rig.twin)).toBe(twin0);
    await rig.doc.undo(); await rig.settle(); expect(bytes(rig.loose)).toBe(loose0);
    await rig.doc.redo(); await rig.settle(); expect(bytes(rig.loose)).toBe(loose0);
    expect(solve).not.toHaveBeenCalled();
    const path = rig.registry.getPathForNode(rig.loose)!;
    await rig.doc.applyOp({ id: 'move-alone', ts: Date.now(), schemaV: 1, kind: 'transformNode', nodePath: path,
      transform: { position: [9, 9, 9], quaternion: [0, 0, 0, 1] },
      prev: { position: rig.loose.position.toArray() as [number, number, number], quaternion: rig.loose.quaternion.toArray() as [number, number, number, number] } });
    expect(solve).toHaveBeenCalled();
    expect(rig.loose.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
  });

  it('finding 2: a point shared by a MOVING and a STATIONARY robot is compensated, NOT bypassed - the multi-robot rule applies', async () => {
    const rig = await boot();
    const solve = solveStub();
    cleanup.push(registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => rig.registry, solve)));
    (rig.other as unknown as { _path: RVIKTarget[] })._path.push(rig.tChild); // Point1: Program1 (moves) + Program2 (stays)
    const before = world(rig.child), loose0 = bytes(rig.loose);
    await runOk(rig, 'layout.move', { id: rig.id, x: 1, y: 0, z: 1, ry: 20 });
    const entry = ops(rig).at(-1)!;
    const childPath = rig.registry.getPathForNode(rig.child)!;
    const childEdit = entry.kind === 'composite' ? entry.ops.find(o => o.kind === 'transformNode' && o.nodePath === childPath) : undefined;
    expect(childEdit).toBeDefined();
    expect(isPlacementCarried(childEdit!)).toBe(false);
    expectMatrix(world(rig.child), before);
    // Two robots address it: not taught, named in Problems (the existing participant rule).
    expect(rig.child.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
    expect(getProblems().some(p => p.id === pointRobotProblemId(childPath))).toBe(true);
    expect(bytes(rig.loose)).toBe(loose0); // the co-moved point stays taught
    await rig.doc.undo(); await rig.settle();
    expect(rig.child.userData.realvirtual.IKTarget.AxisPos).toEqual([10, 20, 30, 40, 50, 60]);
  });

  it('finding 4: a program under a NON-UNIFORMLY scaled parent is refused before the commit (MCP + gizmo preview back)', async () => {
    const rig = await boot();
    // x and z scale differ: a rotation about Y shears the program's local frame.
    scaleParent(rig, rig.program, [2, 1, 1]);
    const ops0 = rig.doc.opCount, before = world(rig.program);
    const r = await rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0, ry: 45 }); await rig.settle();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toMatch(/non-uniformly scaled parent/);
    expect(rig.doc.opCount).toBe(ops0);
    expectMatrix(world(rig.program), before);
    rig.harness.store.selectComponent(rig.id);
    rig.root.position.set(2, 0, 0); rig.root.rotation.set(0, 0.7, 0); rig.root.updateMatrixWorld(true);
    tc(rig).onDragEnd!(); await rig.settle();
    expect(rig.doc.opCount).toBe(ops0);
    expect(rig.root.position.x).toBeCloseTo(0, 6); expect(rig.root.rotation.y).toBeCloseTo(0, 6);
    expect(refusedProblem()).toBe(true);
    // A pure translation is representable: it follows.
    await runOk(rig, 'layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
    expect(rig.doc.opCount).toBe(ops0 + 1);
  });

  it('drag end (gizmo) writes ONE op with the carried program; refused (scaled placement) puts the preview back', async () => {
    const rig = await boot();
    rig.harness.store.selectComponent(rig.id);
    const ops0 = rig.doc.opCount;
    const { before, D } = await moved(rig, [rig.program], () => {
      rig.root.position.set(1.5, 0, 0.5); rig.root.rotation.set(0, Math.PI / 3, 0); rig.root.updateMatrixWorld(true); tc(rig).onDragEnd!();
    });
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
    await rig.doc.undo(); await rig.settle();
    expectMatrix(world(rig.program), before.get(rig.program)!);
    expect(rig.root.position.x).toBeCloseTo(0, 6);
    rig.harness.store.updateScale(rig.id, [2, 2, 2]); rig.root.scale.set(2, 2, 2);
    rig.root.position.set(3, 0, 0); rig.root.updateMatrixWorld(true);
    tc(rig).onDragEnd!(); await rig.settle();
    expect(rig.doc.opCount).toBe(ops0);
    expect(rig.root.position.x).toBeCloseTo(0, 6);
  });

  it('multi-select drag (real gizmo path): two placements with programs are ONE op; undo/redo', async () => {
    const rig = await boot();
    const second = await rig.place(4);
    const robot2 = new Object3D(); robot2.name = 'Robot2'; second.root.add(robot2);
    const program2 = rig.node('ProgramB', rig.harness.viewer.scene, [4, 0, 2]);
    const point2 = rig.node('PointB', rig.harness.viewer.scene, [4.5, 0.2, 2], true);
    rig.ikPath(program2, robot2, [rig.target(point2)]);
    rig.harness.viewer.scene.updateMatrixWorld(true);
    const plugin = rig.harness.plugin as unknown as { _syncTransformControlsToSelection(s: { selectedPaths: string[]; primaryPath: string | null }): void };
    const paths = [rig.root, second.root].map(r => rig.registry.getPathForNode(r)!);
    plugin._syncTransformControlsToSelection({ selectedPaths: paths, primaryPath: paths[0] });
    const ops0 = rig.doc.opCount;
    const nodes = [rig.program, rig.loose, program2, point2];
    const before = new Map(nodes.map(n => [n, world(n)]));
    const r1 = world(rig.root), r2 = world(second.root);
    const gizmo = tc(rig);
    gizmo.onDraggingChanged!(true);
    const pivot = gizmo.target!;
    expect(pivot).not.toBe(rig.root);
    pivot.position.x += 1; pivot.position.z -= 0.5; pivot.rotation.y += 0.4; pivot.updateMatrixWorld(true);
    gizmo.onDraggingChanged!(false); gizmo.onDragEnd?.();
    await rig.settle();
    expect(rig.doc.opCount).toBe(ops0 + 1);
    const D1 = world(rig.root).multiply(r1.invert()), D2 = world(second.root).multiply(r2.invert());
    expectMatrix(world(rig.program), D1.clone().multiply(before.get(rig.program)!));
    expectMatrix(world(program2), D2.clone().multiply(before.get(program2)!));
    expectMatrix(world(point2), D2.clone().multiply(before.get(point2)!));
    await rig.doc.undo(); await rig.settle();
    for (const n of nodes) expectMatrix(world(n), before.get(n)!);
    await rig.doc.redo(); await rig.settle();
    expectMatrix(world(program2), D2.clone().multiply(before.get(program2)!));
  });

  it('multi-select pivot hands all members to ONE commit', async () => {
    const rig = await boot();
    const commit = vi.fn((_entries: unknown) => true);
    const pivot = new MultiSelectPivot({ scene: rig.harness.viewer.scene as never, store: rig.harness.store,
      transformControls: {} as never, viewer: rig.harness.viewer as never,
      idByObject: new WeakMap([[rig.root, rig.id]]), commitTransforms: commit });
    const group = new Group(); rig.harness.viewer.scene.add(group);
    (pivot as unknown as { _pivot: Group })._pivot = group;
    (pivot as unknown as { _members: unknown[] })._members = [{ obj: rig.root, originalParent: rig.root.parent! }];
    rig.root.position.set(2, 0, 0);
    pivot.writeTransformsOnDragEnd();
    expect(commit).toHaveBeenCalledTimes(1);
    expect((commit.mock.calls[0][0] as Array<{ id: string }>).map(e => e.id)).toEqual([rig.id]);
  });

  it('reverse 180° (Inspector "Reverse direction"): programs follow in one op; refused -> pose back to the committed one', async () => {
    const rig = await boot();
    const snap = new Object3D(); snap.name = 'Snap-ZP-belt'; snap.position.set(0, 0, 0.6); rig.root.add(snap);
    const reg = { getAll: () => [{ ownerRoot: rig.root, pairedSnapId: 'partner', object3D: snap, dir: { axis: 'Z' } }] };
    const lookup = rig.harness.viewer.getPlugin.getMockImplementation();
    rig.harness.viewer.getPlugin.mockImplementation(((id?: string) => (id === 'snap-point'
      ? { getRegistry: () => reg } : lookup?.(id))) as never);
    const ops0 = rig.doc.opCount;
    const { before, D } = await moved(rig, [rig.program], () => expect(rig.harness.plugin.reversePlacement(rig.id)).toBe(true));
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
    await rig.doc.undo(); await rig.settle();
    rig.harness.store.updateScale(rig.id, [2, 2, 2]); rig.root.scale.set(2, 2, 2); rig.root.updateMatrixWorld(true);
    const p0 = rig.root.position.clone(), q0 = rig.root.quaternion.clone();
    rig.harness.plugin.reversePlacement(rig.id);
    await rig.settle();
    expect(rig.doc.opCount).toBe(ops0);
    expect(rig.root.position.distanceTo(p0)).toBeLessThan(1e-9);
    expect(rig.root.quaternion.angleTo(q0)).toBeLessThan(1e-6);
    expect(refusedProblem()).toBe(true);
  });

  function flipRig(rig: ProgramRig) {
    const occupiedNode = new Object3D(); occupiedNode.name = 'Snap-XN-belt'; occupiedNode.position.set(-0.6, 0, 0); rig.root.add(occupiedNode);
    const siblingNode = new Object3D(); siblingNode.name = 'Snap-XP-belt'; siblingNode.position.set(0.6, 0, 0); rig.root.add(siblingNode);
    const partnerNode = new Object3D(); partnerNode.name = 'Snap-XP-belt'; partnerNode.position.set(-0.6, 0, 0); rig.harness.viewer.scene.add(partnerNode);
    rig.harness.viewer.scene.updateMatrixWorld(true);
    const occupied = { id: 'occ', typeId: 'belt', occupied: true, pairedSnapId: 'partner', occupiedBy: rig.id, object3D: occupiedNode };
    const sibling = { id: 'sib', typeId: 'belt', occupied: false, object3D: siblingNode };
    const partner = { id: 'partner', typeId: 'belt', occupied: true, object3D: partnerNode };
    const reg = {
      getByOwnerRoot: () => [occupied, sibling], getById: (id: string) => (id === 'partner' ? partner : null),
      markFree: vi.fn(), markOccupied: vi.fn(), pair: vi.fn(),
    };
    const lookup = rig.harness.viewer.getPlugin.getMockImplementation();
    rig.harness.viewer.getPlugin.mockImplementation(((id?: string) => (id === 'snap-point'
      ? { getRegistry: () => reg, getMarkerRenderer: () => null } : lookup?.(id))) as never);
    const untouched = () => {
      expect(reg.markFree).not.toHaveBeenCalled(); expect(reg.markOccupied).not.toHaveBeenCalled(); expect(reg.pair).not.toHaveBeenCalled();
    };
    return { reg, untouched, flip: () => flipPlacedComponent(rig.root, rig.harness.viewer as unknown as RVViewer) };
  }

  it('snap flip (c): the move is a channel job; refused by the BUILDER -> metadata unchanged, ok:false after the job', async () => {
    const rig = await boot();
    rig.liveEvents();
    const f = flipRig(rig);
    rig.harness.store.updateScale(rig.id, [2, 2, 2]); rig.root.scale.set(2, 2, 2); rig.root.updateMatrixWorld(true);
    const q0 = rig.root.quaternion.clone(), ops0 = rig.doc.opCount;
    const refused = await f.flip();
    expect(refused).toMatchObject({ ok: false, reason: 'placement-move-refused' });
    expect(refused.detail).toMatch(/scaled/);
    f.untouched();
    await rig.settle();
    expect(rig.root.quaternion.angleTo(q0)).toBeLessThan(1e-9);
    expect(rig.doc.opCount).toBe(ops0);
    expect(refusedProblem()).toBe(true);
    // Accepted: the program follows in one op, THEN the metadata changes.
    rig.harness.store.updateScale(rig.id, [1, 1, 1]); rig.root.scale.set(1, 1, 1); rig.root.updateMatrixWorld(true);
    const { before, D } = await moved(rig, [rig.program], async () => expect((await f.flip()).ok).toBe(true));
    expect(f.reg.pair).toHaveBeenCalledWith('sib', 'partner');
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
  });

  it('snap flip (c): the builder accepts, the DOCUMENT refuses later -> metadata unchanged, ok:false, pose back', async () => {
    const rig = await boot();
    rig.liveEvents();
    const f = flipRig(rig);
    const off = rig.doc.addOpGuard(op => (op.kind === 'composite' || op.kind === 'transformPlacement' ? new Error('refused by the test guard') : null));
    const q0 = rig.root.quaternion.clone(), ops0 = rig.doc.opCount, before = world(rig.program);
    const result = await f.flip();
    expect(result).toMatchObject({ ok: false, reason: 'placement-move-refused' });
    expect(result.detail).toMatch(/test guard/);
    f.untouched();
    await rig.settle();
    expect(rig.doc.opCount).toBe(ops0);
    expect(rig.root.quaternion.angleTo(q0)).toBeLessThan(1e-9);
    expectMatrix(world(rig.program), before);
    off();
  });

  it('(a) two and three NON-awaited layout.move calls with a delayed first apply: before poses come from the committed state', async () => {
    const rig = await boot();
    const ops0 = rig.doc.opCount, before = world(rig.program), rootBefore = world(rig.root);
    const release = rig.gate.hold();
    const runs = [
      rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 }),
      rig.run('layout.move', { id: rig.id, x: 2, y: 0.2, z: 0, ry: 30 }),
      rig.run('layout.move', { id: rig.id, x: 3, y: 0.4, z: 1, ry: 60 }),
    ];
    release();
    for (const r of await Promise.all(runs)) expect(r.ok, JSON.stringify(r)).toBe(true);
    await rig.settle();
    expect(rig.root.position.x).toBeCloseTo(3, 6);
    const D = world(rig.root).multiply(rootBefore.clone().invert());
    expectMatrix(world(rig.program), D.clone().multiply(before));
    // Every booked placement move names the pose committed before it as its prev.
    const moves = ops(rig).slice(ops0).flatMap(o => (o.kind === 'composite' ? o.ops : [o])).filter(o => o.kind === 'transformPlacement');
    expect(moves.map(m => (m as { prev: { position: number[] } }).prev.position[0])).toEqual([0, 1, 2]);
    while (rig.doc.opCount > ops0) { await rig.doc.undo(); await rig.settle(); }
    expectMatrix(world(rig.program), before); expect(rig.root.position.x).toBeCloseTo(0, 6);
    while (rig.doc.canRedo()) { await rig.doc.redo(); await rig.settle(); }
    expectMatrix(world(rig.program), D.clone().multiply(before));
  });

  it('(b) a late refusal IN THE MIDDLE of queued jobs: the following job is rebuilt from the committed state', async () => {
    const rig = await boot();
    let seen = 0;
    const off = rig.doc.addOpGuard(op => {
      if (op.kind !== 'composite' && op.kind !== 'transformPlacement') return null;
      seen++; return seen === 2 ? new Error('refused by the test guard') : null;
    });
    const before = world(rig.program), rootBefore = world(rig.root);
    const release = rig.gate.hold();
    const runs = [
      rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 }),
      rig.run('layout.move', { id: rig.id, x: 2, y: 0, z: 0, ry: 45 }),
      rig.run('layout.move', { id: rig.id, x: 3, y: 0.5, z: -1, ry: 90 }),
    ];
    release();
    const [r1, r2, r3] = await Promise.all(runs);
    await rig.settle();
    expect(r1.ok, JSON.stringify(r1)).toBe(true);
    expect(r2.ok).toBe(false); expect(JSON.stringify(r2)).toMatch(/test guard/);
    expect(r3.ok, JSON.stringify(r3)).toBe(true);
    // Committed: 0 -> 1 -> 3. The program travels exactly that, no step lost or doubled.
    expect(rig.harness.store.getSnapshot().placed.find(p => p.id === rig.id)!.position).toEqual([3, 0.5, -1]);
    expect(rig.root.position.x).toBeCloseTo(3, 6);
    const D = world(rig.root).multiply(rootBefore.clone().invert());
    expectMatrix(world(rig.program), D.clone().multiply(before));
    const moves = ops(rig).flatMap(o => (o.kind === 'composite' ? o.ops : [o])).filter(o => o.kind === 'transformPlacement')
      .map(m => (m as { prev: { position: number[] } }).prev.position[0]);
    expect(moves.slice(-2)).toEqual([0, 1]);
    off();
  });

  // plan-2592 1b (Codex round 3): overlapping layout.move calls used to nest into ONE
  // shared transaction; a refusal of the LAST one rolled back the moves that had
  // already answered ok. Each move is now its own entry, answered after its commit.
  it.each([2, 3])('(1b) %i overlapping layout.move calls, the LAST refused: the earlier moves and their points stay; undo/redo', async (n) => {
    const rig = await boot();
    const targets = [{ x: 1, y: 0, z: 0 }, { x: 2, y: 0.2, z: 0, ry: 30 }, { x: 3, y: 0.4, z: 1, ry: 60 }].slice(0, n);
    let seen = 0;
    const off = rig.doc.addOpGuard(op => {
      if (op.kind !== 'composite' && op.kind !== 'transformPlacement') return null;
      seen++; return seen === n ? new Error('refused by the test guard') : null;
    });
    const ops0 = rig.doc.opCount, before = world(rig.program), rootBefore = world(rig.root);
    const release = rig.gate.hold();
    const runs = targets.map(t => rig.run('layout.move', { id: rig.id, ...t }));
    release();
    const results = await Promise.all(runs);
    await rig.settle();
    for (const r of results.slice(0, -1)) expect(r.ok, JSON.stringify(r)).toBe(true);
    const last = results.at(-1)!;
    expect(last.ok).toBe(false); expect(JSON.stringify(last)).toMatch(/test guard/);
    // The last successful move is committed, with its points, as its own entries.
    const kept = targets[n - 2];
    expect(rig.harness.store.getSnapshot().placed.find(p => p.id === rig.id)!.position).toEqual([kept.x, kept.y, kept.z]);
    expect(rig.root.position.x).toBeCloseTo(kept.x, 6);
    const D = world(rig.root).multiply(rootBefore.clone().invert());
    expectMatrix(world(rig.program), D.clone().multiply(before));
    const keptProgram = world(rig.program);
    expect(rig.doc.opCount).toBe(ops0 + n - 1);
    expect(ops(rig).slice(ops0).every(o => o.kind === 'composite' && o.label.startsWith('Move '))).toBe(true);
    expect(rig.doc.inTransaction).toBe(false); expect(rig.doc.transactionOpen).toBe(false);
    off();
    for (let i = 0; i < n - 1; i++) { await rig.doc.undo(); await rig.settle(); }
    expect(rig.doc.opCount).toBe(ops0);
    expect(rig.root.position.x).toBeCloseTo(0, 6); expectMatrix(world(rig.program), before);
    while (rig.doc.canRedo()) { await rig.doc.redo(); await rig.settle(); }
    expect(rig.root.position.x).toBeCloseTo(kept.x, 6); expectMatrix(world(rig.program), keptProgram);
  });

  it('(1b) a transaction that opens while a move is queued neither swallows it nor rolls it back', async () => {
    const rig = await boot();
    const ops0 = rig.doc.opCount, rootBefore = world(rig.root), before = world(rig.program);
    const tick = (ms = 20) => new Promise<void>(r => setTimeout(r, ms));
    const release = rig.gate.hold();
    const entered = rig.gate.entered();
    // Job 1 is planned and held in its apply; job 2 waits in the queue behind it.
    const first = rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
    await entered;
    const second = rig.run('layout.move', { id: rig.id, x: 2, y: 0.3, z: 0, ry: 45 });
    await tick();
    // A foreign caller opens a transaction now and later rolls it back.
    const token = rig.doc.beginTransaction('foreign edit');
    release();
    const r1 = await first;
    expect(r1.ok, JSON.stringify(r1)).toBe(true);
    // Job 1 is already its own entry although the foreign transaction is open.
    expect(rig.doc.opCount).toBe(ops0 + 1);
    let secondDone = false; void second.then(() => { secondDone = true; });
    await tick(50);
    expect(secondDone, 'job 2 waits for the open transaction').toBe(false);
    expect(rig.root.position.x).toBeCloseTo(1, 6);
    await rig.doc.abortTransaction(token);
    const r2 = await second; await rig.settle();
    expect(r2.ok, JSON.stringify(r2)).toBe(true);
    expect(rig.doc.opCount).toBe(ops0 + 2);
    expect(rig.root.position.x).toBeCloseTo(2, 6);
    const D = world(rig.root).multiply(rootBefore.clone().invert());
    expectMatrix(world(rig.program), D.clone().multiply(before));
    await rig.doc.undo(); await rig.settle();
    expect(rig.root.position.x).toBeCloseTo(1, 6);
    await rig.doc.undo(); await rig.settle();
    expect(rig.root.position.x).toBeCloseTo(0, 6); expectMatrix(world(rig.program), before);
  });

  it('(1b) a layout.move dispatched INSIDE a caller\'s transaction folds into that one step (align, path network)', async () => {
    const rig = await boot();
    const ops0 = rig.doc.opCount;
    await rig.doc.withTransaction('Align', async () => {
      const a = await rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
      expect(a.ok, JSON.stringify(a)).toBe(true);
      const b = await rig.run('layout.move', { id: rig.id, x: 2, y: 0, z: 0 });
      expect(b.ok, JSON.stringify(b)).toBe(true);
    });
    await rig.settle();
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expect(rig.root.position.x).toBeCloseTo(2, 6);
    await rig.doc.undo(); await rig.settle();
    expect(rig.root.position.x).toBeCloseTo(0, 6);
  });

  it('(1b) overlapping layout.place and layout.move never share a transaction; a refused place takes back nothing of the move', async () => {
    const rig = await boot();
    const ops0 = rig.doc.opCount;
    const placedBefore = rig.harness.store.getSnapshot().placed.length;
    // The place's height move (add + move = one step) is refused: its own transaction rolls back.
    const off = rig.doc.addOpGuard(op => (op.kind === 'transformPlacement' && op.placementId !== rig.id
      ? new Error('place refused by the test guard') : null));
    const placing = rig.run('layout.place', { catalogId: GLB_ENTRY.id, x: 5, y: 0.5, z: 5, onto: null });
    const moving = rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
    const [p, m] = await Promise.all([placing, moving]);
    await rig.settle();
    expect(m.ok, JSON.stringify(m)).toBe(true);
    expect(p.ok, JSON.stringify(p)).toBe(false);
    expect(rig.harness.store.getSnapshot().placed.length).toBe(placedBefore);
    expect(rig.root.position.x).toBeCloseTo(1, 6);
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expect(rig.doc.transactionOpen).toBe(false);
    off();
    await rig.doc.undo(); await rig.settle();
    expect(rig.root.position.x).toBeCloseTo(0, 6);
  });

  // plan-2592 1b fix round (Codex review p1b2, finding 1): an isolated move booked as its
  // own entry while a foreign transaction is open must still get its commit notification
  // when that transaction closes — also when it ends EMPTY or ABORTS. ONE move, nothing after.
  it.each(['empty', 'abort'] as const)('(1b fix 1) ONE isolated move, a foreign transaction begins during its apply and ends %s: the commit hook fires', async (end) => {
    const rig = await boot();
    await rig.settle();
    const hook = vi.fn();
    const detach = rig.doc.attachCommitHook(hook);
    const ops0 = rig.doc.opCount;
    const release = rig.gate.hold();
    const entered = rig.gate.entered();
    const moving = rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
    await entered;
    // The foreign transaction begins WHILE the move's op is applying.
    const token = rig.doc.beginTransaction('foreign edit');
    release();
    const r = await moving;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(rig.doc.opCount).toBe(ops0 + 1);
    // Suppressed while the foreign transaction is open ...
    expect(hook).not.toHaveBeenCalled();
    if (end === 'empty') await rig.doc.endTransaction(token); else await rig.doc.abortTransaction(token);
    await rig.settle();
    // ... and delivered when it closes, although it booked nothing itself.
    expect(hook).toHaveBeenCalledTimes(1);
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expect(rig.doc.transactionOpen).toBe(false);
    expect(rig.root.position.x).toBeCloseTo(1, 6);
    detach();
  });

  // Finding 3: an Inspector scrub used to nest unconditionally into whatever transaction was
  // open — a waiting layout.place whose refused height move then rolled the scrub back too.
  it('(1b fix 3) delayed place + Inspector scrub of the robot + refused place height move: the scrub, its points and its undo step survive', async () => {
    const rig = await boot();
    await rig.settle();
    const path = rig.registry.getPathForNode(rig.root)!;
    const ops0 = rig.doc.opCount, before = world(rig.program), rootBefore = world(rig.root);
    const placedBefore = rig.harness.store.getSnapshot().placed.length;
    // The place's height move (inside the place's own transaction) is held, then refused.
    const release = rig.gate.hold();
    const entered = rig.gate.entered();
    const placing = rig.run('layout.place', { catalogId: GLB_ENTRY.id, x: 5, y: 0.5, z: 5, onto: null });
    await entered;
    // Live Inspector events only from here on (the place's own creation events stay out of it).
    rig.liveEvents();
    // Inspector scrub of the robot placement (it carries programs -> the coalescing job).
    for (let i = 1; i <= 2; i++) {
      const x = 0.5 * i;
      rig.root.position.set(x, 0, 0); rig.root.updateMatrixWorld(true);
      rig.harness.viewer.emit('layout-transform-update' as never, { path, position: [x, 0, 0], rotation: [0, 0, 0] } as never);
    }
    await new Promise<void>(r => setTimeout(r, 20));
    release(new Error('place height move refused by the test'));
    const p = await placing;
    await rig.settle();
    await new Promise<void>(r => setTimeout(r, 20));
    await rig.settle();
    expect(p.ok, JSON.stringify(p)).toBe(false);
    expect(rig.harness.store.getSnapshot().placed.length).toBe(placedBefore);
    // The scrub stands: committed pose, points carried, ONE undo step of its own.
    expect(rig.harness.store.getSnapshot().placed.find(c => c.id === rig.id)!.position).toEqual([1, 0, 0]);
    expect(rig.root.position.x).toBeCloseTo(1, 6);
    const D = world(rig.root).multiply(rootBefore.clone().invert());
    expectMatrix(world(rig.program), D.clone().multiply(before));
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expect(rig.doc.transactionOpen).toBe(false);
    await rig.doc.undo(); await rig.settle();
    expect(rig.root.position.x).toBeCloseTo(0, 6);
    expectMatrix(world(rig.program), before);
    expect(rig.doc.opCount).toBe(ops0);
  });

  // Finding 4: an abort used to report "no transaction" while its rollback was still
  // running, and its final cleanup cleared whatever transaction had begun meanwhile.
  it('(1b fix 4) abort with a delayed inverse: a place started during the rollback keeps its own transaction and history entry', async () => {
    const rig = await boot();
    await rig.settle();
    const ops0 = rig.doc.opCount;
    const placedBefore = rig.harness.store.getSnapshot().placed.length;
    // A foreign transaction with a placement move in it (it folds in: the documented limit).
    const token = rig.doc.beginTransaction('foreign edit');
    const folded = await rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
    expect(folded.ok, JSON.stringify(folded)).toBe(true);
    const inverse = rig.gate.holdInverse();
    const aborting = rig.doc.abortTransaction(token);
    await inverse.entered;
    // The rollback is running: the document is still busy.
    expect(rig.doc.transactionOpen).toBe(true);
    let placeDone = false;
    const placing = rig.run('layout.place', { catalogId: GLB_ENTRY.id, x: 5, y: 0.5, z: 5, onto: null });
    void placing.then(() => { placeDone = true; });
    await new Promise<void>(r => setTimeout(r, 30));
    expect(placeDone, 'the place waits for the rollback').toBe(false);
    inverse.release();
    await aborting;
    const p = await placing;
    await rig.settle();
    expect(p.ok, JSON.stringify(p)).toBe(true);
    // The rollback took the folded move back; the place is ONE entry of its own.
    expect(rig.root.position.x).toBeCloseTo(0, 6);
    expect(rig.harness.store.getSnapshot().placed.length).toBe(placedBefore + 1);
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expect(rig.doc.describeUndo()).toMatch(/Place/);
    expect(rig.doc.transactionOpen).toBe(false);
    await rig.doc.undo(); await rig.settle();
    expect(rig.harness.store.getSnapshot().placed.length).toBe(placedBefore);
    expect(rig.doc.opCount).toBe(ops0);
  });

  // plan-2596 A6: an isolated job used to wait for a FREE document (whenNoTransaction);
  // transactions started from commit publications kept it open, so the job starved behind
  // them. It is an admission ticket now and runs in FIFO order.
  it('(2596 A6) a layout.move waiting while A settles runs BEFORE the transactions A\'s publications start (FIFO, no starvation)', async () => {
    const rig = await boot();
    await rig.settle();
    const order: string[] = [];
    const off = rig.doc.addOpGuard(op => {
      if (op.kind === 'composite' || op.kind === 'transformPlacement') order.push('move');
      return null;
    });
    const chain = (n: number): void => {
      if (n === 0) return;
      void rig.doc.withTransaction(`T${n}`, async () => {
        order.push(`T${n}`);
        rig.doc.afterTransactionCommit(() => chain(n - 1));
      });
    };
    const release = rig.gate.hold();
    const entered = rig.gate.entered();
    const tA = rig.doc.beginTransaction('A');
    rig.doc.afterTransactionCommit(() => chain(3));
    const folded = rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
    await entered;
    const endingA = rig.doc.endTransaction(tA);
    const moving = rig.run('layout.move', { id: rig.id, x: 2, y: 0, z: 0 });
    await new Promise<void>(r => setTimeout(r, 30));
    release();
    await Promise.all([folded, endingA]);
    const r = await moving;
    await rig.settle();
    await new Promise<void>(res => setTimeout(res, 50));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(order.filter(o => o.startsWith('T'))).toEqual(['T3', 'T2', 'T1']);
    expect(order.lastIndexOf('move'), JSON.stringify(order)).toBeLessThan(order.indexOf('T3'));
    expect(rig.root.position.x).toBeCloseTo(2, 6);
    off();
  });

  // plan-2596 S3 / 9.1 l: the old waiter had no rejection path — a disposed document left
  // the job waiting until its 30 s deadline (and an unhandled rejection behind it).
  it('(2596 S3) dispose while a layout.move waits for admission: refused at once by name, wait timer cleared, never applied', async () => {
    const rig = await boot();
    await rig.settle();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      // A foreign transaction with a folded move, aborted with a held rollback: A SETTLES.
      const tA = rig.doc.beginTransaction('A');
      const folded = await rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
      expect(folded.ok, JSON.stringify(folded)).toBe(true);
      const inverse = rig.gate.holdInverse();
      const endingA = rig.doc.abortTransaction(tA).catch(() => undefined);
      await inverse.entered;
      const t0 = Date.now();
      const moving = rig.run('layout.move', { id: rig.id, x: 2, y: 0, z: 0 });
      await new Promise<void>(r => setTimeout(r, 20));
      rig.doc.dispose();
      const r = await moving;
      expect(Date.now() - t0, 'refused at once, not after the 30 s deadline').toBeLessThan(5_000);
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).toMatch(/was closed/);
      const at = setSpy.mock.calls.findIndex(c => c[1] === 30_000);
      expect(at, 'the job armed its admission deadline').toBeGreaterThanOrEqual(0);
      const waitTimer = setSpy.mock.results[at].value;
      expect(clearSpy.mock.calls.some(c => c[0] === waitTimer), 'deadline timer cleared').toBe(true);
      inverse.release();
      await endingA;
      await new Promise<void>(res => setTimeout(res, 50));
      expect(rig.root.position.x, 'the refused move never started').not.toBeCloseTo(2, 3);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('(d) a SHARED point at the document root (a moving and a stationary robot) is invalidated in the same op; undo restores', async () => {
    const rig = await boot();
    const solve = solveStub();
    cleanup.push(registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => rig.registry, solve)));
    const before = world(rig.shared);
    const r = await runOk(rig, 'layout.move', { id: rig.id, x: 1.5, y: 0, z: 0.5, ry: 25 });
    expect((r as unknown as { value: { skipped: unknown[] } }).value.skipped)
      .toEqual([{ nodePath: rig.registry.getPathForNode(rig.shared), reason: 'shared-waypoint' }]);
    expectMatrix(world(rig.shared), before); // the point stays ...
    expect(rig.shared.userData.realvirtual.IKTarget.AxisPos).toEqual([]); // ... but its angles no longer fit one robot
    expect(getProblems().some(p => p.id === pointRobotProblemId(rig.registry.getPathForNode(rig.shared)!))).toBe(true);
    await rig.doc.undo(); await rig.settle();
    expect(rig.shared.userData.realvirtual.IKTarget.AxisPos).toEqual([10, 20, 30, 40, 50, 60]);
    await rig.doc.redo(); await rig.settle();
    expect(rig.shared.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
  });

  it('(d) a point INSIDE the moved placement addressed by a stationary robot is set "not taught" (a component value); undo restores', async () => {
    const rig = await boot();
    const inside = rig.node('InsidePoint', rig.root, [0.3, 0.2, 0], true);
    rig.ikPath(rig.node('ProgramOut', rig.harness.viewer.scene, [7, 0, 0]), rig.outsideRobot, [rig.target(inside)]);
    rig.harness.viewer.scene.updateMatrixWorld(true);
    await runOk(rig, 'layout.move', { id: rig.id, x: 1, y: 0, z: 0 });
    expect(inside.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
    await rig.doc.undo(); await rig.settle();
    expect(inside.userData.realvirtual.IKTarget.AxisPos).toEqual([10, 20, 30, 40, 50, 60]);
  });
  it('a refusal by the DOCUMENT after a successful build records nothing (MCP fails, gizmo preview and store back)', async () => {
    const rig = await boot();
    const off = rig.doc.addOpGuard(op => (op.kind === 'composite' ? new Error('refused by the test guard') : null));
    const ops0 = rig.doc.opCount, before = world(rig.program);
    const r = await rig.run('layout.move', { id: rig.id, x: 2, y: 0, z: 0 }); await rig.settle();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toMatch(/test guard/);
    expect(rig.doc.opCount).toBe(ops0);
    expect(rig.root.position.x).toBeCloseTo(0, 6); expectMatrix(world(rig.program), before);
    rig.harness.store.selectComponent(rig.id);
    rig.root.position.set(2, 0, 0); rig.root.updateMatrixWorld(true);
    tc(rig).onDragEnd!(); await rig.settle();
    expect(rig.doc.opCount).toBe(ops0);
    expect(rig.root.position.x).toBeCloseTo(0, 6);
    expect(rig.harness.store.getSnapshot().placed.find(p => p.id === rig.id)!.position[0]).toBeCloseTo(0, 6);
    expectMatrix(world(rig.program), before);
    expect(refusedProblem()).toBe(true);
    off();
  });

  it('nested placement (R2): a program follows when an OUTER placement of its robot moves', async () => {
    const rig = await boot({ nested: true });
    const { before, D } = await moved(rig, [rig.program, rig.loose], () => runOk(rig, 'layout.move', { id: rig.id, x: -1, y: 0.3, z: 4, ry: 120 }));
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
    expectMatrix(world(rig.loose), D.clone().multiply(before.get(rig.loose)!));
  });

  it('a program bound to NO moved placement, and a placement without programs: untouched, plain op', async () => {
    const rig = await boot();
    (rig.path as unknown as { _robot: unknown })._robot = { node: rig.outsideRobot };
    (rig.sibling as unknown as { _robot: unknown })._robot = null;
    const before = world(rig.program);
    const r = await runOk(rig, 'layout.move', { id: rig.id, x: 4, y: 0, z: 0 });
    expectMatrix(world(rig.program), before);
    expect((r as unknown as { value: Record<string, unknown> }).value.carried).toBeUndefined();
    // layout.move books through a transaction (one composite entry): nothing but the placement move in it.
    const top = ops(rig).at(-1)!;
    expect(top.kind === 'composite' ? top.ops.map(o => o.kind) : [top.kind]).toEqual(['transformPlacement']);
  });

  it('refusal: a bound program outside the project document (ownership) records nothing', async () => {
    const rig = await boot();
    const foreign = new Group(); foreign.name = 'NotADocument';
    const stray = new Object3D(); stray.name = 'StrayProgram'; foreign.add(stray);
    rig.registry.register('IKPath', 'NotADocument/StrayProgram',
      Object.assign(Object.create(Object.getPrototypeOf(rig.path) as object) as object, { node: stray, _robot: { node: rig.robot }, _path: [] }));
    const ops0 = rig.doc.opCount;
    const r = await rig.run('layout.move', { id: rig.id, x: 1, y: 0, z: 0 }); await rig.settle();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toMatch(/placed content/);
    expect(rig.doc.opCount).toBe(ops0);
  });

  it('carried edits are stored absolute: a replay after the binding changed does not re-derive', async () => {
    const rig = await boot();
    await runOk(rig, 'layout.move', { id: rig.id, x: 2, y: 0, z: 0, ry: 90 });
    const entry = ops(rig).at(-1)!;
    expect(entry.kind).toBe('composite');
    const after = world(rig.program);
    await rig.doc.undo(); await rig.settle();
    (rig.path as unknown as { _robot: unknown })._robot = null;
    const replayDoc = new RvDocument({ id: 'replay', name: 'replay', mode: 'scene', executor: {
      applyForward: (op: RvOp) => applyForward(op as RvSceneOp, { viewer: rig.harness.viewer as unknown as RVViewer }),
      applyInverse: (op: RvOp) => applyInverse(op as RvSceneOp, { viewer: rig.harness.viewer as unknown as RVViewer }),
    } });
    await replayDoc.replayOps([entry]); await rig.settle();
    expectMatrix(world(rig.program), after);
  });

  it('old document: nothing is rewritten on load; the materialised edits carry the moved pose', async () => {
    const rig = await boot();
    const t0 = rig.program.position.toArray();
    expect(materialise(ops(rig)).nodeTransforms).toEqual([]);
    expect(rig.program.position.toArray()).toEqual(t0);
    await runOk(rig, 'layout.move', { id: rig.id, x: 2, y: 0.4, z: 0 });
    const m = materialise(ops(rig));
    const entry = m.nodeTransforms.find(t => t.nodePath === rig.registry.getPathForNode(rig.program));
    expect(entry, JSON.stringify(m.nodeTransforms)).toBeDefined();
    expect(new Vector3().fromArray(entry!.position).distanceTo(rig.program.position)).toBeLessThan(1e-9);
    expect(m.placements.find(p => p.id === rig.id)!.position).toEqual([2, 0.4, 0]);
  });

  it('the builder alone: identical poses give exactly the plain transformPlacement op', async () => {
    const rig = await boot();
    const pose = { position: [0, 0, 0] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], scale: [1, 1, 1] as [number, number, number] };
    const b = buildPlacementTransformOp([{ placementId: rig.id, node: rig.root, frame: rig.root.parent, before: pose, after: pose }], rig.registry);
    expect(b.op.kind).toBe('transformPlacement');
    expect(b.carried).toEqual([]); expect(b.refusal).toBeNull();
  });
});
