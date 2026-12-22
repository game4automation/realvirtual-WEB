// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Exercise rail edits through the development point editor gizmo and commit participant.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { Matrix4, Quaternion, Vector3 } from 'three';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { externalAxisHooks, externalAxisOf, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import type { RVExternalAxis } from '../src/core/engine/rv-external-axis';
import { computeExternalAxisFrame } from '../src/core/engine/rv-external-axis-frame';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { authoringRailFixture, INITIAL, MOVED } from './helpers/external-axis-authoring-fixture';

const state = vi.hoisted(() => ({ store: null as RvDocument | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store && Object.assign(state.store, { document: state.store, isTransient: () => false }) }));
vi.mock('../src/core/hmi/info-overlay-store', { spy: true });
// LOP #838: the IK path visualizer's reach probe would add its own solve requests; this file measures the edit path only.
const NO_VISUALIZER = { ikPathVisualizer: false } as const;
let rig: Awaited<ReturnType<typeof authoringRailFixture>> | null = null;
let plugin: IKTargetEditPlugin | null = null;
// The point editor edits only through the lazy robot tools (plan-2459 1a); load them like the other point-editor tests.
const refusalBefore = pointEditorDocument.refusal;
function editPlugin(viewer: Parameters<IKTargetEditPlugin['init']>[0]): IKTargetEditPlugin {
  Object.assign(viewer, { getPlugin: () => true });
  activateRobotTools(viewer); pointEditorDocument.refusal = () => undefined;
  const p = new IKTargetEditPlugin(); p.init(viewer);
  return p;
}
afterEach(() => {
  plugin?.dispose(); plugin = null;
  state.store?.dispose(); state.store = null;
  rig?.boot.h.dispose(); rig = null;
  robotTools.current = undefined; pointEditorDocument.refusal = refusalBefore;
  releaseAllAxes(); resetExternalAxisLinks(); resetProblemsForTests();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});

type Gesture = {
  beginDrag(e: PointerEvent, handle: 'center'): void;
  _onPointerMove(e: PointerEvent): void;
  _onPointerUp(e: PointerEvent): void;
  refreshStepperSolutions(c: unknown): void;
  active: unknown;
};

it.each(['Auto', 'Fixed', 'no-axis'] as const)('one translate gesture stores matching values and one undo restores them (%s)', async mode => {
  rig = await authoringRailFixture(mode !== 'no-axis', mode === 'Fixed' ? 'Fixed' : 'Auto', NO_VISUALIZER);
  const e = rig;
  state.store = new RvDocument({ id: 'rail-gizmo', name: 'Rail gizmo', mode: 'scene', executor: new RvUnifiedExecutor(e.viewer, 'scene') });
  const initial = new Vector3().setFromMatrixPosition(e.initialWorld);
  e.viewer.camera.position.copy(initial).add(new Vector3(0, 0, 3));
  e.viewer.camera.lookAt(initial); e.viewer.camera.updateMatrixWorld(true);
  plugin = editPlugin(e.viewer);
  e.viewer.selectionManager.select(e.nodePath);
  expect(ikEditStore.getSnapshot()?.path).toBe(e.nodePath);
  // plan-2516 Phase 3: the gesture runs on the shared TransformGizmo behind the point-editor port.
  const gesture = (plugin as unknown as { gizmo: { gizmo: Gesture } }).gizmo.gizmo;
  const rect = e.viewer.renderer.domElement.getBoundingClientRect();
  const pointer = (world: Vector3) => {
    const p = world.clone().project(e.viewer.camera);
    return new PointerEvent('pointermove', { pointerId: 42, button: 0,
      clientX: rect.left + (p.x + 1) * rect.width / 2, clientY: rect.top + (1 - p.y) * rect.height / 2 });
  };
  const expected = solveRobotToWorldPose(e.robot, e.movedWorld, INITIAL, undefined,
    mode === 'no-axis' ? undefined : { external: { mode, valueMm: 500 } });
  expect(expected.reachable).toBe(true);
  e.requests.length = 0;
  gesture.beginDrag(pointer(initial), 'center');
  // Several pointer updates must still produce just one document transaction.
  const moved = new Vector3().setFromMatrixPosition(e.movedWorld);
  gesture._onPointerMove(pointer(initial.clone().lerp(moved, 0.5)));
  gesture._onPointerMove(pointer(moved));
  expect(state.store.ops).toHaveLength(0);
  // Isolate release solving from preview requests and later document notifications.
  e.requests.length = 0;
  gesture._onPointerUp(pointer(moved));
  const releaseRequests = e.requests.slice();
  await whenDocumentSettled(state.store);
  expect(state.store.ops).toHaveLength(1);
  const op = state.store.ops[0];
  expect(op.kind).toBe('composite');
  if (op.kind !== 'composite') throw new Error('Gesture was not a transaction');
  expect(op.ops.map(o => o.kind === 'setField' ? o.fieldName : o.kind))
    .toEqual(mode === 'no-axis' ? ['transformNode', 'AxisPos'] : ['transformNode', 'AxisPos', 'ExternalAxisPos']);
  expect(e.target.AxisPos).toEqual(expected.angles);
  expect(e.target.AxisPos).toEqual(MOVED);
  expect(e.target.node.userData.realvirtual.IKTarget.AxisPos).toEqual(MOVED);
  expect(e.target.ExternalAxisMode).toBe(mode === 'Fixed' ? 'Fixed' : 'Auto');
  if (mode !== 'no-axis') {
    // The commit solve precedes the cold Fixed query for the configuration list.
    expect(releaseRequests[0]).toMatchObject({ mode, valueMm: 500, previousMm: 500 });
    if (mode === 'Auto') expect(releaseRequests.filter(r => r.mode === 'Auto')).toHaveLength(1);
    expect(e.target.ExternalAxisPos).toBe(expected.externalAxisMm);
    expect(e.target.node.userData.realvirtual.IKTarget.ExternalAxisPos).toBe(expected.externalAxisMm);
    expect(e.rail.currentPosition).toBe(expected.externalAxisMm);
  } else expect(e.solveExternal).not.toHaveBeenCalled();
  await state.store.undo();
  expect(state.store.canUndo()).toBe(false);
  expect(e.target.node.position.distanceTo(initial)).toBeLessThan(1e-7);
  expect(e.target.node.userData.realvirtual.IKTarget.AxisPos).toEqual(INITIAL);
  expect(e.target.AxisPos).toEqual(INITIAL);
  expect(e.target.ExternalAxisPos).toBe(500);
  expect(e.target.node.userData.realvirtual.IKTarget.ExternalAxisPos).toBe(500);
  await state.store.redo();
  expect(e.target.AxisPos).toEqual(MOVED);
  expect(e.target.ExternalAxisPos).toBe(mode === 'Auto' ? 900 : 500);
});

it('filters stepper candidates at the stored rail value of an Auto target while the live rail stands elsewhere', async () => {
  rig = await authoringRailFixture(true, 'Auto', NO_VISUALIZER);
  plugin = editPlugin(rig.viewer);
  rig.viewer.selectionManager.select(rig.nodePath);
  rig.poseRail(1700);
  rig.requests.length = 0;
  const gesture = plugin as unknown as Gesture;
  gesture.refreshStepperSolutions(gesture.active);
  expect(rig.requests).toHaveLength(1);
  expect(rig.requests[0]).toMatchObject({ mode: 'Fixed', valueMm: 500 });
  expect(ikEditStore.getSnapshot()?.solutionCount).toBe(1);
  expect(rig.target.ExternalAxisMode).toBe('Auto');
  expect(rig.rail.currentPosition).toBe(1700);
});

it.each([
  ['before', 'Fixed'], ['after', 'Fixed'], ['before', 'Auto'], ['after', 'Auto'],
] as const)('inserts %s with matching stored pose, joints and rail in one undo step (%s)', async (where, mode) => {
  // Mutations: Neighbor creation omits NodeId; solveExternalEdit ignores targetWorld;
  // targetEdit.insert drops the solved ExternalAxisPos;
  // addNode / Path leave their common transaction. Each breaks the FK or undo assertions below.
  rig = await authoringRailFixture(true, mode, NO_VISUALIZER);
  const e = rig;
  const parentPath = e.registry.getPathForNode(e.path.node)!;
  // The insertion midpoint is the independently taught FK sample MOVED. The neighbor
  // need not be reachable: it only supplies the other endpoint of that midpoint.
  const neighborWorld = e.movedWorld.clone();
  const initial = new Vector3().setFromMatrixPosition(e.initialWorld);
  neighborWorld.setPosition(new Vector3().setFromMatrixPosition(e.movedWorld).multiplyScalar(2).sub(initial));
  const local = e.path.node.matrixWorld.clone().invert().multiply(neighborWorld);
  const p = new Vector3(), q = new Quaternion(), s = new Vector3();
  local.decompose(p, q, s);
  expect(e.viewer.createComponentNode({ parentPath, name: 'Neighbor', position: p.toArray(),
    quaternion: q.toArray(), scale: s.toArray(), components: { IKTarget: { AxisPos: [] } } }, 'nid-neighbor-target')).toBe(true);
  // Runtime nodes need an explicit op identity before an address can be stored in Path[].
  const neighbor = e.registry.getNode(`${parentPath}/Neighbor`)!;
  expect(e.registry.getAddressForNode(neighbor)).toBe('#nid-neighbor-target');
  expect(e.registry.componentOn(neighbor, 'IKTarget')).toBeTruthy();
  const ref = (node: typeof neighbor) => ({ type: 'ComponentReference', componentType: 'IKTarget',
    address: e.registry.getAddressForNode(node)! });
  const targetRef = ref(e.target.node), neighborRef = ref(neighbor);
  e.path.node.userData.realvirtual.IKPath.Path = where === 'before' ? [neighborRef, targetRef] : [targetRef, neighborRef];
  e.path.rebuildTargets(e.registry);
  expect(e.path.targets).toHaveLength(2);
  state.store = new RvDocument({ id: 'rail-insert', name: 'Rail insert', mode: 'scene', executor: new RvUnifiedExecutor(e.viewer, 'scene') });
  plugin = editPlugin(e.viewer);
  e.viewer.selectionManager.select(e.nodePath);
  const sourceFields = structuredClone(e.target.node.userData.realvirtual.IKTarget);
  e.requests.length = 0;
  ikEditStore.getController()!.addPoint(where);
  await expect.poll(() => state.store!.opCount).toBe(1);
  await whenDocumentSettled(state.store);
  expect(state.store.ops).toHaveLength(1);
  expect(state.store.ops[0].kind).toBe('composite');
  expect(e.path.targets).toHaveLength(3);
  const inserted = e.path.targets[1];
  expect(inserted).not.toBe(e.target);
  expect(inserted.node).not.toBe(neighbor);
  const raw = inserted.node.userData.realvirtual.IKTarget;
  expect(raw.AxisPos).toEqual(MOVED);
  expect(raw.ExternalAxisMode).toBe(mode);
  expect(raw.ExternalAxisPos).toBe(mode === 'Auto' ? 900 : 500);
  expect(e.requests[0]).toMatchObject({ mode, valueMm: 500 });
  const frame = computeExternalAxisFrame(externalAxisOf(e.robot)!)!;
  const fk = chainFk(e.chain, raw.AxisPos).tcp;
  const railOffset = raw.ExternalAxisPos * frame.unitsPerMm;
  const fkWorld = frame.f0World.clone().multiply(new Matrix4().makeTranslation(
    frame.direction[0] * railOffset, frame.direction[1] * railOffset, frame.direction[2] * railOffset,
  )).multiply(new Matrix4().compose(new Vector3(...fk.pos), new Quaternion(...fk.quat), new Vector3(1, 1, 1)));
  const storedWorld = inserted.node.matrixWorld;
  expect(new Vector3().setFromMatrixPosition(fkWorld).distanceTo(new Vector3().setFromMatrixPosition(storedWorld)))
    .toBeLessThanOrEqual(0.0001); // 0.1 mm in glTF metres
  expect(new Quaternion().setFromRotationMatrix(fkWorld).angleTo(new Quaternion().setFromRotationMatrix(storedWorld)))
    .toBeLessThan(1e-6);
  expect(new Vector3().setFromMatrixPosition(storedWorld).distanceTo(new Vector3().setFromMatrixPosition(e.movedWorld)))
    .toBeLessThan(1e-7);
  expect(e.target.node.userData.realvirtual.IKTarget).toEqual(sourceFields);
  const insertedPath = e.registry.getPathForNode(inserted.node)!;
  await state.store.undo();
  expect(state.store.canUndo()).toBe(false);
  expect(e.registry.getNode(insertedPath)).toBeNull();
  expect(e.path.targets.map(t => t.node)).toEqual(where === 'before' ? [neighbor, e.target.node] : [e.target.node, neighbor]);
});

it.each(['before', 'after'] as const)('inserts %s without a rail when a nearby raw candidate violates the limit (F15)', async where => {
  // Mutation in targetEdit.insert: restore solveExternalEdit(...) ?? solveRobotToWorldPose(...)
  // and remove the insertWithoutExternalAxis early return. Its 0.05-degree deduplication
  // drops the valid 10.00 slot behind 10.02, so insertion and the history assertions fail.
  rig = await authoringRailFixture(false, 'Auto', NO_VISUALIZER);
  const e = rig;
  expect(externalAxisOf(e.robot)).toBeNull();
  expect(e.robot.externalAxisDeclared()).toBe(false);
  state.store = new RvDocument({ id: 'no-rail-insert', name: 'No rail insert', mode: 'scene', executor: new RvUnifiedExecutor(e.viewer, 'scene') });
  plugin = editPlugin(e.viewer);
  e.viewer.selectionManager.select(e.nodePath);
  const drives = e.robot.getAxisDrives();
  Object.assign(drives[0], { UseLimits: true, LowerLimit: 0, UpperLimit: 10 });
  const valid = [10, ...INITIAL.slice(1)];
  const candidates = [
    { angles: [10.02, ...INITIAL.slice(1)], reachable: true },
    { angles: [...valid], reachable: true },
  ];
  const solve = vi.spyOn(ikSolverRegistry, 'solveCobot').mockReturnValue(candidates);
  const sourceFields = structuredClone(e.target.node.userData.realvirtual.IKTarget);
  ikEditStore.getController()!.addPoint(where);
  await expect.poll(() => state.store!.opCount).toBe(1);
  await whenDocumentSettled(state.store);
  expect(solve).toHaveBeenCalled();
  expect(e.solveExternal).not.toHaveBeenCalled();
  expect(state.store.ops).toHaveLength(1);
  expect(state.store.ops[0].kind).toBe('composite');
  expect(state.store.canUndo()).toBe(true);
  expect(e.path.targets).toHaveLength(2);
  const inserted = e.path.targets[where === 'before' ? 0 : 1];
  expect(inserted).not.toBe(e.target);
  expect(inserted.AxisPos).toEqual(valid);
  expect(inserted.node.userData.realvirtual.IKTarget.AxisPos).toEqual(valid);
  expect(e.target.node.userData.realvirtual.IKTarget).toEqual(sourceFields);
  const insertedPath = e.registry.getPathForNode(inserted.node)!;
  await state.store.undo();
  expect(state.store.canUndo()).toBe(false);
  expect(e.registry.getNode(insertedPath)).toBeNull();
  expect(e.path.targets).toEqual([e.target]);
});

it.each(['unusable', 'not-loaded'] as const)('refuses a gizmo pose edit without writes or history when the declared rail is %s', async status => {
  // Mutations: targetEdit.solve gates only on externalAxisOf; solveFor falls back
  // before checking externalAxisDeclared; commitMovedPose persists a refused solve.
  rig = await authoringRailFixture(true, 'Auto', NO_VISUALIZER);
  const e = rig;
  const hooks = externalAxisHooks();
  const overlay = await import('../src/core/hmi/info-overlay-store');
  const show = vi.mocked(overlay.showInfoOverlay);
  show.mockClear();
  try {
    if (status === 'unusable') {
      e.rail.Direction = DriveDirection.RotationX;
      e.registry.componentOn<RVExternalAxis>(e.rail.node, 'ExternalAxis')!.refresh();
    } else {
      setExternalAxisHooks(null);
    }
    expect(externalAxisOf(e.robot)).toBeNull();
    expect(e.robot.externalAxisDeclared()).toBe(true);
    state.store = new RvDocument({ id: 'rail-refused', name: 'Rail refused', mode: 'scene', executor: new RvUnifiedExecutor(e.viewer, 'scene') });
    plugin = editPlugin(e.viewer);
    e.viewer.selectionManager.select(e.nodePath);
    const before = { position: e.target.node.position.toArray(), quaternion: e.target.node.quaternion.toArray(),
      fields: structuredClone(e.target.node.userData.realvirtual.IKTarget), angles: [...e.target.AxisPos], rail: e.target.ExternalAxisPos };
    const expected = solveRobotToWorldPose(e.robot, e.movedWorld, INITIAL);
    expect(expected.reachable).toBe(false);
    if (status === 'unusable') expect(expected.refusal).toContain('drive-not-linear');
    const legacy = vi.spyOn(ikSolverRegistry, 'solveCobot');
    ikEditStore.getController()!.setPose('x', e.movedWorld.elements[12] * 1000);
    await whenDocumentSettled(state.store);
    // plan-2459 2.8 A: an unresolved external axis refuses through the editor's motion authority BEFORE solving,
    // so the reason lands in the editor's blockedReason and the solver's info overlay never opens.
    const reason = e.robot.externalAxisRefusal() ?? 'External axis is unresolved';
    if (status === 'unusable') expect(reason).toContain('drive-not-linear');
    await vi.waitFor(() => expect(ikEditStore.getSnapshot()?.blockedReason).toContain(reason));
    expect(show).not.toHaveBeenCalledWith(expected.refusal, expect.anything());
    expect({ position: e.target.node.position.toArray(), quaternion: e.target.node.quaternion.toArray(),
      fields: e.target.node.userData.realvirtual.IKTarget, angles: e.target.AxisPos, rail: e.target.ExternalAxisPos }).toEqual(before);
    expect(state.store.ops).toHaveLength(0);
    expect(state.store.canUndo()).toBe(false);
    expect(state.store.canRedo()).toBe(false);
    expect(legacy).not.toHaveBeenCalled();
  } finally { setExternalAxisHooks(hooks); }
});
