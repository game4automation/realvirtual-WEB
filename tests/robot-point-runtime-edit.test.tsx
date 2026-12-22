// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** J1c/R2/S4/S6. Written before implementation; deliberately not executed. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Mesh, type MeshBasicMaterial, Object3D } from 'three';
import { POINT_UNREACHABLE_TINT } from '../src/core/engine/rv-path-colors';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { pointKindRig } from './helpers/point-kind-rig';
import { pointEditorDocument, setRobotManualActive } from '../src/core/engine/rv-robot-point-editor';
import { axisOwner, claimAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { popoverContentRegistry, popoverStore } from '../src/core/hmi/popover-store';
import '../src/core/hmi/IKTargetQuickEdit';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { externalAxisHooks, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { targetEdit } from '../src/core/hmi/rv-ik-target-edit-external';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { makeSceneComposite } from '../src/core/ops/rv-unified-ops';
import { getProblem, clearAllProblems } from '../src/core/hmi/problems-store';
import { pointRobotProblemId } from '../src/core/hmi/robot-point-transform-participant';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { executeDelegateValue } from './helpers/execute-value';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { MOTION_GROUP_POINT_EDIT_HINT } from '../src/core/engine/rv-robot-tools-types';

vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
vi.mock('../src/hooks/use-viewer', () => ({ useViewer: () => ({}), useOptionalViewer: () => null }));
const state = vi.hoisted(() => ({ doc: null as RvDocument | null, store: null as {
  document: RvDocument; applyOp: RvDocument['applyOp']; withTransaction: RvDocument['withTransaction'];
  whenIdle: RvDocument['whenIdle']; isTransient(): boolean;
} | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup(); disposers.splice(0).reverse().forEach(off => off());
  state.doc?.dispose(); state.doc = null; state.store = null; releaseAllAxes();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  ikEditStore.clear(); popoverStore.hide(); clearAllProblems(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const settle = async () => {
  // Browser imports inside atomic apply can outlive any fixed number of ticks.
  // Drain the bind queue AND its underlying document before inspecting history.
  if (state.store) await whenDocumentSettled(state.store);
  await new Promise(resolve => setTimeout(resolve, 0));
};
function rig(busy: 'path' | 'jog' | 'foreign' | 'group' | 'idle' = 'path', rail = false) {
  const previousTools = robotTools.current;
  disposers.push(() => { robotTools.current = previousTools; });
  const r = robotEditorRig(2); disposers.push(r.dispose);
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  const a = r.robots[0], point = r.registry.getPathForNode(a.target.node)!;
  // A pose-dependent solver proves every live input and the final commit are fresh.
  const solved: number[][] = [];
  const solve = vi.fn((_chain: unknown, pos: readonly number[]) => {
    const angles = [pos[0] * 10, 12, 13, 14, 15, 16]; solved.push(angles);
    return [{ angles, reachable: true }];
  });
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot: solve });
  if (busy === 'path') { a.path.startPath(); a.path.fixedUpdate(.01); a.drives.forEach(d => d.update(.01)); }
  if (busy === 'jog') setRobotManualActive(a.robot, 'Jog');
  if (busy === 'foreign') claimAxes(a.drives, { name: 'Other controller' });
  if (busy === 'group') {
    const previous = robotTools.group;
    robotTools.group = { ownerOf: robot => robot === a.robot ? { runtimeKey: 'PointEditGroup' } : null };
    disposers.push(() => { robotTools.group = previous; });
  }
  let railDrive: RVDrive | undefined;
  if (rail) {
    const node = new Object3D(); r.scene.add(node); node.add(a.robot.node);
    railDrive = new RVDrive(node); railDrive.Direction = DriveDirection.LinearX; railDrive.initDrive();
    railDrive.currentPosition = 750; railDrive.applyToNode();
    const previous = externalAxisHooks(); disposers.push(() => setExternalAxisHooks(previous));
    setExternalAxisHooks({ targetEdit, linkOf: robot => robot === a.robot ? { robot, drive: railDrive!, unusable: null } : null,
      solve: () => null, reach: () => null, createPathDriver: () => { throw new Error('No new motion'); },
      authoringSolve: (_robot, _link, world, _seed, _ext, base) => {
        const angles = [world.elements[12] * 10, 12, 13, 14, 15, 16]; solved.push(angles);
        return { ...base, reachable: true, solver: 'cobot', angles, solutions: [angles], selectedIndex: 0,
          externalAxisMm: 500 + world.elements[12], refusal: null, refusalCode: null };
      } });
  }
  state.doc = new RvDocument({ id: 'runtime-edit', name: 'Runtime edit', mode: 'scene', executor: new RvUnifiedExecutor(r.viewer, 'scene') });
  // Production returns a SceneStore facade, whose document is the same history
  // used by the UI writer and MCP. Durability is a facade fact, not RvDocument.
  state.store = { document: state.doc, applyOp: vi.fn(state.doc.applyOp.bind(state.doc)),
    withTransaction: state.doc.withTransaction.bind(state.doc), whenIdle: state.doc.whenIdle.bind(state.doc),
    isTransient: () => false };
  installCanvas(r.viewer.renderer);
  r.scene.updateMatrixWorld(true); r.select(point);
  const drives = [...a.drives, ...(railDrive ? [railDrive] : [])];
  const snapshot = () => ({ drives: drives.map(d => [d.currentPosition, d.positionOverwrite, d.targetPosition, d.isRunning, axisOwner(d)]),
    active: a.path.PathIsActive, seq: a.path.runSeq, index: a.path.NumTarget });
  return { ...r, a, point, drives, snapshot, solved, solve, doc: state.doc };
}
type DragProbe = { beginDrag(e: PointerEvent, h: 'center'): void; _onPointerMove(e: PointerEvent): void; _onPointerUp(e: PointerEvent): void };
const pointer = (type: string, x: number) => new PointerEvent(type, { pointerId: 3, button: 0, clientX: x, clientY: 200, bubbles: true });

function installCanvas(renderer: object) {
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 400, 400) });
  Object.assign(renderer, { domElement: canvas });
}

function redHandles(scene: Object3D) {
  let count = 0;
  scene.getObjectByName('__rvTransformGizmo')!.traverse(o => {
    if (o instanceof Mesh && (o.material as MeshBasicMaterial).color?.getHex() === POINT_UNREACHABLE_TINT) count++;
  });
  return count;
}

it.each((['path', 'jog', 'foreign', 'group'] as const).flatMap(busy => [false, true].map(rail => [busy, rail] as const)))(
  '%s rail=%s: numeric commit previews only, storing the fresh ghost solution in one undo step', async (busy, rail) => {
  const r = rig(busy, rail), before = r.snapshot();
  const writes = r.drives.map(d => vi.spyOn(d, 'applyToNode'));
  const claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
  const Content = popoverContentRegistry.get('ik-target')!; render(<Content />);
  expect(screen.getByRole('status').textContent).toContain('Preview - the robot keeps running');
  if (busy === 'group') expect(screen.getByText(MOTION_GROUP_POINT_EDIT_HINT)).not.toBeNull();
  const input = screen.getByLabelText('Pos (mm) X') as HTMLInputElement;
  expect(input.disabled).toBe(false);
  fireEvent.change(input, { target: { value: '650' } }); fireEvent.keyDown(input, { key: 'Enter' });
  await settle(); await settle();
  expect(r.a.target.node.position.x).toBeCloseTo(.65);
  expect(r.a.target.AxisPos).toEqual(r.solved.at(-1));
  if (rail) expect(r.a.target.ExternalAxisPos).toBeCloseTo(500.65);
  expect(r.doc.opCount).toBe(1); expect(r.snapshot()).toEqual(before);
  writes.forEach(write => expect(write).not.toHaveBeenCalled()); expect(claim).toHaveBeenCalled(); // via the command: licence slot, never axis ownership
  expect(r.scene.getObjectByName('__rvRobotGhost')!.visible).toBe(true);
  if (busy === 'group') expect(ikEditStore.getSnapshot()?.previewReason).toBe(MOTION_GROUP_POINT_EDIT_HINT);
});

it('clears the adapter tint immediately for a pending solve and follows reach updates during the drag', () => {
  const previousTools = robotTools.current, refusal = pointEditorDocument.refusal;
  disposers.push(() => { robotTools.current = previousTools; pointEditorDocument.refusal = refusal; });
  const r = pointKindRig(); disposers.push(r.dispose);
  installCanvas(r.viewer.renderer);
  let reach: 'unreachable' | 'unknown' = 'unreachable';
  r.adapter.reach = () => reach;
  r.setReachable(false);
  r.selectPoint(); r.frame();
  expect(redHandles(r.scene)).toBeGreaterThan(0);

  const pg = r.plugin.gizmo!, g = pg.gizmo as unknown as DragProbe;
  vi.mocked(r.adapter.solve).mockReturnValue({ reachable: false, pending: true, angles: null });
  reach = 'unknown';
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', 260));
  expect(pg.isDragging).toBe(true);
  expect(redHandles(r.scene)).toBe(0);
  reach = 'unreachable'; r.frame();
  expect(redHandles(r.scene)).toBeGreaterThan(0);
  reach = 'unknown'; r.frame();
  expect(redHandles(r.scene)).toBe(0);
  pg.abort('cancel');
});

it('paints no red tint for a native drag and drop when another robot holds the free solve slot', async () => {
  const r = rig('idle'), pg = r.plugin.gizmo!;
  const g = pg.gizmo as unknown as DragProbe;
  ikSolverRegistry.resetLiveSolveClaims();
  ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false, solvePieper: () => [] });
  expect(ikSolverRegistry.claimLiveSolve('other')).toBe(true);
  pg.update();
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', 260));
  expect(pg.isDragging).toBe(true);
  expect(redHandles(r.scene)).toBe(0);
  g._onPointerUp(pointer('pointerup', 260)); await settle(); await settle();
  r.frame();
  expect(redHandles(r.scene)).toBe(0);

  ikSolverRegistry.releaseLiveSolve('other');
  // The fixture uses a non-spherical robot, so restore its Cobot solver for a real verdict.
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot: r.solve });
  r.solve.mockReturnValue([]);
  g.beginDrag(pointer('pointerdown', 260), 'center');
  g._onPointerMove(pointer('pointermove', 300));
  expect(ikEditStore.getSnapshot()?.reachable).toBe(false);
  expect(redHandles(r.scene)).toBeGreaterThan(0);
  pg.abort('cancel');
});

it('restores the native IKTarget gizmo tint after an unreachable drop until the point is reachable again', async () => {
  const r = rig('idle'), pg = r.plugin.gizmo!;
  const g = pg.gizmo as unknown as DragProbe;
  r.solve.mockReturnValue([]);
  pg.update();
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', 260));
  expect(redHandles(r.scene)).toBeGreaterThan(0);
  g._onPointerUp(pointer('pointerup', 260)); await settle(); await settle();
  expect(r.doc.opCount).toBe(1);
  expect(ikEditStore.getSnapshot()).toMatchObject({ kind: 'ik-target', reachable: false });
  r.frame();
  expect(redHandles(r.scene)).toBeGreaterThan(0);
  r.solve.mockReturnValue([{ angles: [1, 2, 3, 4, 5, 6], reachable: true }]);
  await ikEditStore.getController()!.setPose('x', 700); await settle(); await settle();
  r.frame();
  expect(ikEditStore.getSnapshot()?.reachable).toBe(true);
  expect(redHandles(r.scene)).toBe(0);
});

it.each((['path', 'group'] as const).flatMap(busy => [false, true].map(rail => [busy, rail] as const)))(
  '%s gizmo follows live and release stores joints + rail in one transaction (rail=%s)', async (busy, rail) => {
  const r = rig(busy, rail), before = r.snapshot(), prev = r.a.target.node.position.toArray();
  const pg = (r.plugin as unknown as { gizmo: import('../src/core/engine/rv-robot-tools-types').RobotPointGizmo }).gizmo;
  const g = pg.gizmo as unknown as DragProbe;
  const claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
  const writes = r.drives.map(d => vi.spyOn(d, 'applyToNode'));
  const ghost = vi.spyOn(r.plugin, 'solveDisplay');
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', 240)); pg.update();
  const first = [...r.solved.at(-1)!];
  const arm = r.scene.getObjectByName('__rvRobotGhost')!.getObjectByName('J0')!;
  const firstGhostPose = arm.matrixWorld.clone();
  g._onPointerMove(pointer('pointermove', 280)); pg.update();
  expect(r.solved.at(-1)).not.toEqual(first); expect(ghost).toHaveBeenCalled();
  expect(arm.matrixWorld.equals(firstGhostPose)).toBe(false);
  expect(r.snapshot()).toEqual(before); expect(r.doc.opCount).toBe(0);
  if (busy === 'group') expect(ikEditStore.getSnapshot()?.previewReason).toBe(MOTION_GROUP_POINT_EDIT_HINT);
  g._onPointerUp(pointer('pointerup', 280)); await settle(); await settle();
  expect(r.a.target.AxisPos).toEqual(r.solved.at(-1)); expect(r.doc.opCount).toBe(1);
  if (rail) expect(r.a.target.ExternalAxisPos).toBeCloseTo(500 + r.a.target.node.matrixWorld.elements[12]);
  expect(r.snapshot()).toEqual(before); writes.forEach(write => expect(write).not.toHaveBeenCalled());
  expect(claim).not.toHaveBeenCalled();
  if (busy === 'group') expect(ikEditStore.getSnapshot()?.previewReason).toBe(MOTION_GROUP_POINT_EDIT_HINT);
  const next = r.a.target.node.position.toArray(), angles = [...r.a.target.AxisPos];
  await r.doc.undo(); expect(r.a.target.node.position.toArray()).toEqual(prev); expect(r.snapshot()).toEqual(before);
  await r.doc.redo(); expect(r.a.target.node.position.toArray()).toEqual(next); expect(r.a.target.AxisPos).toEqual(angles);
  expect(r.snapshot()).toEqual(before);
});

it('busy commits preserve the ghost joint representation even when running drives are a full turn away', async () => {
  const r = rig(), ghostAngles = [370, -365, 373, 374, 375, 376];
  r.a.target.AxisPos = [...ghostAngles]; r.a.target.node.userData.realvirtual.IKTarget.AxisPos = [...ghostAngles];
  r.solve.mockReturnValue([{ angles: ghostAngles, reachable: true }]);
  r.select(r.point); const before = r.snapshot();
  ikEditStore.getController()!.setPose('x', 650); await settle(); await settle();
  expect(r.a.target.AxisPos).toEqual(ghostAngles); expect(r.snapshot()).toEqual(before);
  expect(r.doc.opCount).toBe(1);
});

it.each(['window', 'command'] as const)('%s busy configuration clicks preserve the selected solution within +/-400 degree limits', async origin => {
  const r = rig(), angles = [370, -365, 373, -374, 375, -376];
  for (const [i, drive] of r.a.drives.entries()) {
    drive.UseLimits = true; drive.LowerLimit = -400; drive.UpperLimit = 400;
    drive.currentPosition = angles[i] - Math.sign(angles[i]) * 360;
  }
  r.solve.mockReturnValue([{ angles, reachable: true }]);
  const before = r.snapshot(), writes = r.drives.map(d => vi.spyOn(d, 'applyToNode'));
  const claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
  const preview = vi.spyOn(robotTools.current!, 'busyPointPreview');
  if (origin === 'window') await ikEditStore.getController()!.cycleSolution(1);
  else {
    const tools = new McpRobotTools(() => r.viewer);
    const result = JSON.parse(await executeDelegateValue(tools, 'ik.target.solve', { targetPath: r.point, solutionIndex: 0 }));
    expect(result).toMatchObject({ ok: true, reachable: true, applied: false });
  }
  await settle();
  expect(preview).toHaveBeenLastCalledWith(r.scene, expect.any(Map), expect.anything(),
    { angles, replay: false, unavailable: false, limitRefused: false });
  const nearest = [10, -5, 13, -14, 15, -16];
  expect(r.a.target.AxisPos).toEqual(nearest);
  expect(r.a.target.node.userData.realvirtual.IKTarget.AxisPos).toEqual(nearest);
  expect(r.doc.opCount).toBe(1); expect(r.snapshot()).toEqual(before);
  writes.forEach(write => expect(write).not.toHaveBeenCalled()); expect(claim).toHaveBeenCalled(); // via the command: licence slot, never axis ownership
});

it('a run ending mid-ghost-drag cancels cleanly to the start pose with no commit or robot pose write', async () => {
  const r = rig(), node = r.a.target.node, pos = node.position.toArray(), quat = node.quaternion.toArray();
  const axes = [...r.a.target.AxisPos], raw = structuredClone(node.userData.realvirtual.IKTarget);
  const pg = (r.plugin as unknown as { gizmo: import('../src/core/engine/rv-robot-tools-types').RobotPointGizmo }).gizmo;
  const g = pg.gizmo as unknown as DragProbe;
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', 260)); pg.update();
  expect(pg.isDragging).toBe(true); expect(node.position.toArray()).not.toEqual(pos);
  // Finish the original frozen segment while the authoring gesture is open.
  for (let n = 0; n < 1000 && r.a.path.PathIsActive; n++) {
    r.a.path.fixedUpdate(.01); r.a.drives.forEach(d => d.update(.01));
  }
  expect(r.a.path.PathIsFinished).toBe(true);
  const real = r.a.drives.map(d => [d.currentPosition, d.targetPosition, d.isRunning]);
  const writes = r.drives.map(d => vi.spyOn(d, 'applyToNode'));
  r.tick(.01); r.frame(); await settle();
  expect(pg.isDragging).toBe(false); expect(pg.pending).toBe(false);
  expect(node.position.toArray()).toEqual(pos); expect(node.quaternion.toArray()).toEqual(quat);
  expect(r.a.target.AxisPos).toEqual(axes); expect(node.userData.realvirtual.IKTarget).toEqual(raw);
  expect(r.a.drives.map(d => [d.currentPosition, d.targetPosition, d.isRunning])).toEqual(real);
  writes.forEach(write => expect(write).not.toHaveBeenCalled()); expect(r.doc.opCount).toBe(0);
  g._onPointerUp(pointer('pointerup', 260)); await settle(); expect(r.doc.opCount).toBe(0);
  expect(ikEditStore.getSnapshot()?.busyKind).toBeUndefined(); expect(r.probe.gizmo?.visible).toBe(true);
});

it.each(['unreachable', 'solver missing', 'replay only', 'budget occupied'] as const)('%s: moving a busy point stores not-taught, never replay angles', async mode => {
  const r = rig(), before = r.snapshot();
  if (mode === 'unreachable') r.solve.mockReturnValue([]);
  else if (mode === 'budget occupied') {
    ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false, solvePieper: () => [] });
    ikSolverRegistry.claimLiveSolve('other');
  } else { ikSolverRegistry.register(null); if (mode === 'solver missing') r.a.target.AxisPos = []; }
  ikEditStore.getController()!.setPose('x', 700); await settle(); await settle();
  expect(r.a.target.node.position.x).toBe(.7); expect(r.doc.opCount).toBe(1);
  expect(r.a.target.AxisPos).toEqual([]); expect(r.a.target.node.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
  expect(r.snapshot()).toEqual(before);
  if (mode === 'unreachable') expect(r.scene.getObjectByName('__rvRobotGhost')?.visible ?? false).toBe(false);
});

it('a document lock hides a busy gizmo; unlocking restores authoring without claiming the running robot', () => {
  const r = rig(), before = r.snapshot();
  const claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
  vi.mocked(pointEditorDocument.refusal).mockReturnValue('The document is locked');
  r.tick(.01); r.frame();
  expect(r.probe.gizmo?.visible).toBe(false);
  expect(ikEditStore.getSnapshot()?.blockedReason).toBe('The document is locked');
  vi.mocked(pointEditorDocument.refusal).mockReturnValue(undefined);
  r.tick(.01); r.frame();
  expect(r.probe.gizmo?.visible).toBe(true);
  expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
  expect(r.snapshot()).toEqual(before); expect(claim).not.toHaveBeenCalled();
});

it.each(['idle', 'path'] as const)('%s: a shared point clears pre-solved AxisPos, both next approaches and history keep it untaught', async busy => {
  const r = rig(busy), b = r.robots[1], old = [...r.a.target.AxisPos];
  b.path.node.userData.realvirtual.IKPath.Path = [{ type: 'ComponentReference', componentType: 'IKTarget', address: r.registry.getAddressForNode(r.a.target.node)! }];
  b.path.reapplyConfig('Path'); expect(b.path.targets).toContain(r.a.target);
  ikEditStore.getController()!.setPose('x', 800); await settle(); await settle();
  expect(r.a.target.AxisPos).toEqual([]); expect(r.doc.opCount).toBe(1);
  expect(getProblem(pointRobotProblemId(r.point))?.title).toContain('several robots');
  await r.doc.undo(); expect(r.a.target.AxisPos).toEqual(old);
  await r.doc.redo(); expect(r.a.target.AxisPos).toEqual([]);
  for (const robot of [r.a, b]) {
    // A simulation reset resets drives too: path.reset() alone leaves an old
    // running command (busy) or the preview's positionOverwrite (idle) behind.
    robot.path.reset(); robot.drives.forEach(d => d.reset());
    const before = robot.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite, d.isRunning]);
    const moves = robot.drives.map(d => vi.spyOn(d, 'startMove'));
    const events: import('../src/core/engine/rv-ik-path').IKPathRunEvent[] = [];
    const off = robot.path.addRunListener(event => events.push(event)); disposers.push(off);
    r.solve.mockClear();
    robot.path.startPath();
    expect(events).toContainEqual({ type: 'target-skipped', runSeq: robot.path.runSeq, index: 0, reason: 'no-angles' });
    // With reset drives this one-point PTP path finishes on the next arrival
    // poll. Allow one second, ticking paths BEFORE drives as in the viewer.
    for (let n = 0; n < 100 && robot.path.PathIsActive; n++) {
      robot.path.fixedUpdate(.01); robot.drives.forEach(d => d.update(.01));
    }
    expect(robot.path.PathIsFinished).toBe(true);
    expect(robot.path.PathIsActive).toBe(false); expect(robot.path.NumTarget).toBe(1);
    expect(events.map(event => event.type)).toEqual(['started', 'target-skipped', 'finished']);
    expect(r.solve).not.toHaveBeenCalled(); moves.forEach(move => expect(move).not.toHaveBeenCalled());
    expect(robot.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite, d.isRunning])).toEqual(before);
    expect(r.a.target.AxisPos).toEqual([]);
    expect(r.a.target.node.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
    off(); moves.forEach(move => move.mockRestore());
  }
  expect(r.doc.opCount).toBe(1);
});

it('a caller composite carrying AxisPos cannot bypass shared-point policy; undo restores the old values', async () => {
  const r = rig(), b = r.robots[1], node = r.a.target.node, old = [...r.a.target.AxisPos];
  Object.assign(b.path, { _path: [r.a.target] });
  const h = (id: string) => ({ id, ts: Date.now(), schemaV: 1 as const });
  await r.doc.applyOp(makeSceneComposite('Move path point', [
    { ...h('move-shared'), kind: 'transformNode', nodePath: r.point,
      transform: { position: [.9, .3, .4], quaternion: [0, 0, 0, 1] },
      prev: { position: node.position.toArray(), quaternion: node.quaternion.toArray() } },
    { ...h('axes-shared'), kind: 'setField', nodePath: r.point, componentType: 'IKTarget', fieldName: 'AxisPos', value: [90, 2, 3, 4, 5, 6], prev: old },
  ]));
  expect(r.a.target.AxisPos).toEqual([]); expect(r.doc.opCount).toBe(1);
  await r.doc.undo(); expect(r.a.target.AxisPos).toEqual(old);
  await r.doc.redo(); expect(r.a.target.AxisPos).toEqual([]);
});

it.each((['path', 'group'] as const).flatMap(busy => [false, true].flatMap(shared => [false, true].map(rail => [busy, shared, rail] as const))))(
  'MCP uses the same authoring transaction without posing (%s shared=%s rail=%s)', async (busy, shared, rail) => {
  const r = rig(busy, rail), before = r.snapshot(), old = [...r.a.target.AxisPos], oldRail = r.a.target.ExternalAxisPos;
  const uiReason = ikEditStore.getSnapshot()?.previewReason;
  if (busy === 'group') {
    expect(uiReason).toBe(MOTION_GROUP_POINT_EDIT_HINT);
    const Content = popoverContentRegistry.get('ik-target')!; render(<Content />);
    expect(screen.getByText(MOTION_GROUP_POINT_EDIT_HINT)).not.toBeNull();
  } else expect(uiReason).toBeUndefined();
  if (shared) Object.assign(r.robots[1].path, { _path: [r.a.target] });
  const tools = new McpRobotTools(() => r.viewer), claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
  const writes = r.drives.map(d => vi.spyOn(d, 'applyToNode'));
  const result = JSON.parse(await executeDelegateValue(tools, 'ik.target.set', { targetPath: r.point, positionJson: '[0.85,0.3,0.4]' }));
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (busy === 'group') expect(result.warnings).toEqual([uiReason]);
  else expect(result.warnings).toBeUndefined();
  expect(r.a.target.AxisPos).toEqual(shared ? [] : r.solved.at(-1));
  expect(r.a.target.node.userData.realvirtual.IKTarget.AxisPos).toEqual(r.a.target.AxisPos);
  if (rail) {
    expect(r.a.target.ExternalAxisPos).toBe(shared ? oldRail : 500.85);
    expect(r.a.target.node.userData.realvirtual.IKTarget.ExternalAxisPos).toBe(r.a.target.ExternalAxisPos);
  }
  expect(r.doc.opCount).toBe(1); expect(r.snapshot()).toEqual(before);
  writes.forEach(write => expect(write).not.toHaveBeenCalled());
  expect(claim).toHaveBeenCalledWith(r.a.robot.node.uuid); // licence slot, never motion ownership
  if (shared) expect(result.warning).toBe(getProblem(pointRobotProblemId(r.point))?.detail);
  await r.doc.undo(); expect(r.a.target.AxisPos).toEqual(old); expect(r.a.target.ExternalAxisPos).toBe(oldRail);
  await r.doc.redo(); expect(r.a.target.AxisPos).toEqual(shared ? [] : r.solved.at(-1));
  if (rail) expect(r.a.target.ExternalAxisPos).toBe(shared ? oldRail : 500.85);
});

it('ordinary MCP authoring reserves the free-tier slot and refuses a second robot without posing either', async () => {
  const r = rig('idle', true), b = r.robots[1];
  ikSolverRegistry.resetLiveSolveClaims();
  ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false, solvePieper: () => [] });
  const first = r.snapshot(), second = b.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)]);
  const writes = [...r.drives, ...b.drives].map(d => vi.spyOn(d, 'applyToNode'));
  const tools = new McpRobotTools(() => r.viewer);
  const edited = JSON.parse(await executeDelegateValue(tools, 'ik.target.set', { targetPath: r.point, positionJson: '[0.85,0.3,0.4]' }));
  expect(edited.ok, JSON.stringify(edited)).toBe(true);
  expect(ikSolverRegistry.liveSolveClaimKeys()).toEqual([r.a.robot.node.uuid]);
  const refused = JSON.parse(await executeDelegateValue(tools, 'ik.target.set', {
    targetPath: r.registry.getPathForNode(b.target.node)!, positionJson: '[0.9,0.3,0.4]',
  }));
  expect(refused.ok).toBe(false); expect(refused.changed).toBe(false); expect(refused.refusal).toContain('budget');
  expect(ikSolverRegistry.liveSolveClaimKeys()).toEqual([r.a.robot.node.uuid]); expect(r.doc.opCount).toBe(1);
  expect(r.snapshot()).toEqual(first);
  expect(b.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)])).toEqual(second);
  writes.forEach(write => expect(write).not.toHaveBeenCalled());
});
