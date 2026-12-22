// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 R3-3 for IK points (follow-up of the reverted e925d93bf/dae738203).
 * A point whose path runs coupled to a moving WorkObject is drawn at `displayFrame · P` (B9, the
 * marker's pose). Ghost solve, gizmo and commit work in that display pose; the commit maps back with
 * `displayFrame^-1` (incl. the rail value); the gizmo hangs on a display proxy, never on `c.node`.
 * Guards contract-node-identity 12 (authored node only through an op) for late refusals, and the Codex
 * recheck findings: the ghost follows a moving frame, and after a drop it shows the display pose.
 * Written with the fix; not executed on the authoring machine (run on razor).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { axisOwner, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { ikSolverRegistry, solveFrameFor, targetPoseInBase } from '../src/core/engine/rv-ik-solver';
import { externalAxisHooks, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { targetEdit } from '../src/core/hmi/rv-ik-target-edit-external';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { pointAuthorWorld, pointDisplayWorld } from '../src/core/engine/rv-robot-point-display';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { popoverStore } from '../src/core/hmi/popover-store';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import type { RobotPointGizmo } from '../src/core/engine/rv-robot-tools-types';

vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
const state = vi.hoisted(() => ({ doc: null as RvDocument | null, store: null as {
  document: RvDocument; applyOp: RvDocument['applyOp']; withTransaction: RvDocument['withTransaction'];
  whenIdle: RvDocument['whenIdle']; isTransient(): boolean;
} | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).reverse().forEach(off => off());
  state.doc?.dispose(); state.doc = null; state.store = null; releaseAllAxes();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  ikEditStore.clear(); popoverStore.hide(); clearAllProblems(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const settle = async () => {
  if (state.store) await whenDocumentSettled(state.store);
  await new Promise(resolve => setTimeout(resolve, 0));
};

type DragProbe = { beginDrag(e: PointerEvent, h: 'center'): void; _onPointerMove(e: PointerEvent): void; _onPointerUp(e: PointerEvent): void };
const pointer = (type: string, x: number) => new PointerEvent(type, { pointerId: 3, button: 0, clientX: x, clientY: 200, bubbles: true });
const DISPLAY_RAIL_MM = 640;

/** A busy (running) coupled path with a moved AND rotated display frame; pose-dependent solver. */
function rig(rail = false) {
  const previousTools = robotTools.current;
  disposers.push(() => { robotTools.current = previousTools; });
  const r = robotEditorRig(2); disposers.push(r.dispose);
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  const a = r.robots[0], point = r.registry.getPathForNode(a.target.node)!;
  // W(t) · W0^-1 of the coupled run (B9), mutable per frame: rotated about Z and translated.
  // (named `wo`: the rig's `frame()` renders one frame.)
  const wo = new Matrix4().makeRotationZ(.7).setPosition(.3, -.2, .1);
  let coupled = true;
  const port = robotTools.current!.coupled!;
  vi.spyOn(port, 'displayFrame').mockImplementation((path, out) => {
    if (!coupled || path !== a.path) return false;
    out.copy(wo); return true;
  });
  const displayRail = vi.spyOn(port, 'displayRail').mockImplementation((path) =>
    rail && coupled && path === a.path ? DISPLAY_RAIL_MM : undefined);
  // Base-frame solve inputs (no rail) and world/rail inputs (rail), copied at call time.
  const solves: Array<{ p: number[]; q: number[] }> = [];
  const solve = vi.fn((_chain: unknown, pos: readonly number[], quat: readonly number[]) => {
    solves.push({ p: [...pos], q: [...quat] });
    return [{ angles: [pos[0] * 10, 12, 13, 14, 15, 16], reachable: true }];
  });
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot: solve });
  // The run starts first (as in robot-point-runtime-edit); the rail seam below starts no new motion.
  a.path.startPath(); a.path.fixedUpdate(.01); a.drives.forEach(d => d.update(.01));
  const railSolves: Array<{ world: Matrix4; ext: { mode: string; valueMm?: number } | undefined }> = [];
  let railDrive: RVDrive | undefined;
  if (rail) {
    const node = new Object3D(); r.scene.add(node); node.add(a.robot.node);
    railDrive = new RVDrive(node); railDrive.Direction = DriveDirection.LinearX; railDrive.initDrive();
    railDrive.currentPosition = 750; railDrive.applyToNode();
    // Authored like the rig's AxisPos (robot-point-editor-rig.ts): live instance AND stored extras,
    // because the move op's `prev` reads the stored extras (robot-point-editor-persistence.ts).
    a.target.ExternalAxisPos = 420;
    const extras = a.target.node.userData.realvirtual as Record<string, Record<string, unknown>>;
    extras.IKTarget = { ...extras.IKTarget, ExternalAxisPos: 420 };
    const previous = externalAxisHooks(); disposers.push(() => setExternalAxisHooks(previous));
    setExternalAxisHooks({ targetEdit, linkOf: robot => robot === a.robot ? { robot, drive: railDrive!, unusable: null } : null,
      solve: () => null, reach: () => null, createPathDriver: () => { throw new Error('No new motion'); },
      authoringSolve: (_robot, _link, world, _seed, ext, base) => {
        railSolves.push({ world: world.clone(), ext: ext ? { ...ext } : undefined });
        const angles = [world.elements[12] * 10, 12, 13, 14, 15, 16];
        return { ...base, reachable: true, solver: 'cobot', angles, solutions: [angles], selectedIndex: 0,
          externalAxisMm: 500 + world.elements[12], refusal: null, refusalCode: null };
      } });
  }
  state.doc = new RvDocument({ id: 'coupled-edit', name: 'Coupled edit', mode: 'scene', executor: new RvUnifiedExecutor(r.viewer, 'scene') });
  state.store = { document: state.doc, applyOp: vi.fn(state.doc.applyOp.bind(state.doc)),
    withTransaction: state.doc.withTransaction.bind(state.doc), whenIdle: state.doc.whenIdle.bind(state.doc),
    isTransient: () => false };
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 400, 400) });
  Object.assign(r.viewer.renderer, { domElement: canvas });
  // Ghost solves only: display-pose solveDisplay calls (not the authored persistence solve, not the
  // stepper's authored configuration list, which may run after them).
  const ghostSolves: typeof solves = [], ghostRailSolves: typeof railSolves = [];
  const plugin = r.plugin as unknown as { _authorSolve: boolean; solveDisplay: (...args: unknown[]) => number[] | null };
  const solveDisplay = plugin.solveDisplay.bind(plugin);
  vi.spyOn(plugin, 'solveDisplay').mockImplementation((...args: unknown[]) => {
    const authored = plugin._authorSolve, n = solves.length, m = railSolves.length;
    const out = solveDisplay(...args);
    if (!authored && solves.length > n) ghostSolves.push(solves.at(-1)!);
    if (!authored && railSolves.length > m) ghostRailSolves.push(railSolves.at(-1)!);
    return out;
  });
  r.scene.updateMatrixWorld(true); r.select(point);
  const drives = [...a.drives, ...(railDrive ? [railDrive] : [])];
  const motion = () => ({ drives: drives.map(d => [d.currentPosition, d.positionOverwrite, d.targetPosition, d.isRunning, axisOwner(d)]),
    active: a.path.PathIsActive, seq: a.path.runSeq, index: a.path.NumTarget });
  const pg = (r.plugin as unknown as { gizmo: RobotPointGizmo }).gizmo;
  const setCoupled = (on: boolean) => { coupled = on; };
  return { ...r, a, point, wo, solves, solve, railSolves, ghostSolves, ghostRailSolves, displayRail, motion, pg, setCoupled, doc: state.doc };
}

/** The marker's pose (B9): displayFrame · authored node. */
const drawn = (r: ReturnType<typeof rig>) => new Matrix4().multiplyMatrices(r.wo, r.a.target.node.matrixWorld);
function inBase(r: ReturnType<typeof rig>, world: Matrix4) {
  const p: [number, number, number] = [0, 0, 0], q: [number, number, number, number] = [0, 0, 0, 1];
  r.a.robot.node.updateWorldMatrix(true, false);
  targetPoseInBase(r.a.robot.node.matrixWorld, world, p, q, solveFrameFor(r.a.robot.WristType, r.a.robot.getJointChain()));
  return { p, q };
}
function expectPose(actual: { p: number[]; q: number[] } | undefined, expected: { p: number[]; q: number[] }) {
  expect(actual).toBeDefined();
  actual!.p.forEach((v, i) => expect(v).toBeCloseTo(expected.p[i], 9));
  // q and -q are the same rotation.
  const dot = actual!.q.reduce((s, v, i) => s + v * expected.q[i], 0);
  expect(Math.abs(dot)).toBeCloseTo(1, 9);
}
function expectMatrix(actual: Matrix4, expected: Matrix4, digits = 9) {
  actual.elements.forEach((v, i) => expect(v).toBeCloseTo(expected.elements[i], digits));
}
function drag(r: ReturnType<typeof rig>, to = 260): Matrix4 {
  const g = r.pg.gizmo as unknown as DragProbe;
  r.pg.update();
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', to)); r.pg.update();
  expect(r.pg.isDragging).toBe(true);
  const proxy = r.pg.gizmo.attachedNodes[0];
  proxy.updateMatrixWorld(true);
  const drop = proxy.matrixWorld.clone();
  g._onPointerUp(pointer('pointerup', to));
  return drop;
}

it('display helpers: a rotated, translated frame round-trips without touching the authored node', () => {
  const previous = robotTools.current;
  disposers.push(() => { robotTools.current = previous; });
  const frame = new Matrix4().makeRotationZ(.7).setPosition(2, 3, 1);
  robotTools.current = { coupled: { displayFrame: (_p: unknown, out: Matrix4) => { out.copy(frame); return true; } } } as never;
  const node = new Object3D(); node.position.set(.2, .4, .6); node.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), .3);
  node.updateMatrixWorld(true);
  const c = { node, ikPath: {} } as IKEditCandidate;
  const before = node.matrixWorld.clone(), shown = new Matrix4();
  expect(pointDisplayWorld(c, shown)).toBe(true);
  expectMatrix(shown, frame.clone().multiply(before), 12);
  const author = new Matrix4();
  expect(pointAuthorWorld(c, shown, author)).toBe(true);
  expectMatrix(author, before, 12);
  shown.premultiply(new Matrix4().makeTranslation(.1, -.2, .3));
  expect(pointAuthorWorld(c, shown, author)).toBe(true);
  expectMatrix(frame.clone().multiply(author), shown, 12);
  expect(node.matrixWorld.equals(before)).toBe(true);
  // Without a frame: the node's own pose for display, and no authored equivalent of a display pose.
  robotTools.current = { coupled: { displayFrame: () => false } } as never;
  expect(pointDisplayWorld(c, shown)).toBe(false);
  expect(shown.elements).toEqual(node.matrixWorld.elements);
  const untouched = new Matrix4().makeTranslation(9, 9, 9);
  expect(pointAuthorWorld(c, frame, untouched)).toBe(false);
  expect(untouched.equals(new Matrix4().makeTranslation(9, 9, 9))).toBe(true);
});

it('the gizmo hangs on a display proxy at the marker pose; the authored node is not the gizmo target', () => {
  const r = rig(), node = r.a.target.node, authored = node.matrixWorld.clone();
  r.pg.update();
  const target = r.pg.gizmo.attachedNodes[0];
  expect(target).toBeDefined(); expect(target).not.toBe(node);
  expect(target.parent).toBeNull(); // overlay only: never part of the scene or a document
  expectMatrix(target.matrixWorld, drawn(r));
  expect(node.matrixWorld.equals(authored)).toBe(true);
  // Uncoupled again (run stopped): the gizmo goes back to the node itself.
  r.setCoupled(false); r.pg.update();
  expect(r.pg.gizmo.attachedNodes[0]).toBe(node);
});

it('moving, rotated WorkObject over several frames: marker, ghost solve and gizmo agree; the ghost follows; motion untouched', () => {
  const r = rig(), node = r.a.target.node, authored = node.matrixWorld.clone();
  const before = r.motion(), claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
  const writes = r.a.drives.map(d => vi.spyOn(d, 'applyToNode'));
  // The selection solved the ghost at the drawn pose.
  expectPose(r.ghostSolves.at(-1), inBase(r, drawn(r)));
  const stepper = ikEditStore.getSnapshot()?.solutionCount;
  const notify = vi.spyOn(ikEditStore, 'updateValues');
  for (let k = 1; k <= 4; k++) {
    const count = r.ghostSolves.length, solves = r.solves.length;
    r.wo.makeRotationZ(.7 + .25 * k).setPosition(.3 + .05 * k, -.2 + .04 * k, .1);
    r.frame();
    expect(r.ghostSolves.length).toBe(count + 1); // the ghost follows a changed frame, once
    // Review finding 2: one warm solve per follow, no cold multi-branch list.
    expect(r.solves.length).toBe(solves + 1);
    const marker = drawn(r);
    expectPose(r.ghostSolves.at(-1), inBase(r, marker)); // ghost solve at the marker pose
    expectMatrix(r.pg.gizmo.attachedNodes[0].matrixWorld, marker); // gizmo at the marker pose
  }
  // Reach and preview state never changed: the edit store was not touched by the follow (finding 2),
  // and the stepper keeps the authored list (finding 4).
  expect(notify).not.toHaveBeenCalled();
  expect(ikEditStore.getSnapshot()?.solutionCount).toBe(stepper);
  // An unchanged frame, or one below the follow threshold (50 µm), does not re-solve.
  const count = r.solves.length; r.frame(); expect(r.solves.length).toBe(count);
  r.wo.elements[12] += 5e-5; r.frame(); expect(r.solves.length).toBe(count);
  expect(node.matrixWorld.equals(authored)).toBe(true);
  expect(r.motion()).toEqual(before);
  expect(claim).not.toHaveBeenCalled(); writes.forEach(write => expect(write).not.toHaveBeenCalled());
  expect(r.doc.opCount).toBe(0);
});

it.each(['hide', 'dispose', 'selection'] as const)(
  'R12: coupled drop -> %s -> late refusal of the real commit keeps the exact authored pose without an op', async exit => {
  const r = rig(), node = r.a.target.node, other = r.robots[1].target.node;
  const pos = node.position.toArray(), quat = node.quaternion.toArray();
  const otherPos = other.position.toArray(), otherQuat = other.quaternion.toArray();
  let refuse!: (stored: boolean) => void;
  const deferred = new Promise<boolean>(resolve => { refuse = resolve; });
  const written: number[][] = [];
  const persist = vi.spyOn(robotTools.current!, 'persist').mockImplementation(((c: IKEditCandidate) => {
    written.push(c.node.position.toArray()); return deferred;
  }) as never);
  const drop = drag(r);
  expect(persist).toHaveBeenCalledTimes(1); expect(r.pg.pending).toBe(true);
  // prev is the AUTHORED pose; the optimistic write is the drop mapped back with displayFrame^-1.
  expect(persist.mock.calls[0][2]).toEqual(pos); expect(persist.mock.calls[0][3]).toEqual(quat);
  const author = new Matrix4().copy(r.wo).invert().multiply(drop);
  const expected = new Vector3().setFromMatrixPosition(author).toArray();
  written[0].forEach((v, i) => expect(v).toBeCloseTo(expected[i], 9));
  if (exit === 'hide') r.select();
  else if (exit === 'dispose') r.pg.dispose();
  else r.select(r.registry.getPathForNode(other)!);
  refuse(false); await deferred; await settle();
  expect(r.pg.pending).toBe(false);
  expect(node.position.toArray()).toEqual(pos);
  expect(node.quaternion.toArray()).toEqual(quat);
  expect(other.position.toArray()).toEqual(otherPos);
  expect(other.quaternion.toArray()).toEqual(otherQuat);
  expect(state.store!.applyOp).not.toHaveBeenCalled(); expect(r.doc.opCount).toBe(0);
});

it('one frame per gesture: WorkObject travel between press and drop never enters the authored pose; the marker follows afterwards', async () => {
  // Review 2a4a34cca finding 1: mapping with the frame at DROP time would add the travel (here
  // 0.2 m plus a rotation) to the authored pose. The commit maps with F_start.
  const r = rig(), node = r.a.target.node;
  const g = r.pg.gizmo as unknown as DragProbe;
  r.pg.update();
  const start = r.wo.clone();
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', 260)); r.pg.update();
  // The WorkObject travels during the gesture (the run keeps going: several rendered frames).
  for (let k = 1; k <= 3; k++) {
    r.wo.makeRotationZ(.7 + .1 * k).setPosition(.3 + .2 * k / 3, -.2, .1);
    r.frame();
  }
  const travelled = r.wo.clone();
  expect(travelled.equals(start)).toBe(false);
  const proxy = r.pg.gizmo.attachedNodes[0];
  proxy.updateMatrixWorld(true);
  const drop = proxy.matrixWorld.clone();
  g._onPointerUp(pointer('pointerup', 260)); await settle(); await settle();
  expect(r.doc.opCount).toBe(1);
  node.updateMatrixWorld(true);
  expectMatrix(node.matrixWorld, new Matrix4().copy(start).invert().multiply(drop));
  // Not the drop-time frame (that would carry ~0.2 m of WorkObject travel).
  const wrong = new Vector3().setFromMatrixPosition(new Matrix4().copy(travelled).invert().multiply(drop));
  expect(new Vector3().setFromMatrixPosition(node.matrixWorld).distanceTo(wrong)).toBeGreaterThan(.05);
  // Afterwards the marker, the gizmo and the ghost follow the WorkObject: travelled · authored.
  r.frame();
  const marker = drawn(r);
  expectMatrix(marker, new Matrix4().copy(travelled).multiply(node.matrixWorld));
  expectMatrix(r.pg.gizmo.attachedNodes[0].matrixWorld, marker);
  expectPose(r.ghostSolves.at(-1), inBase(r, marker));
});

it.each(['persist', 'solve'] as const)(
  'R12: a synchronous %s throw on a coupled drop leaves the exact authored pose and writes no op', async failing => {
  // Review 2a4a34cca finding 3: the proxy gesture's gizmo never touches c.node, so the editor must
  // undo its optimistic authored write on a synchronous throw as well.
  const r = rig(), node = r.a.target.node;
  const pos = node.position.toArray(), quat = node.quaternion.toArray(), axis = [...r.a.target.AxisPos];
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (failing === 'persist') vi.spyOn(robotTools.current!, 'persist').mockImplementation(() => { throw new Error('persist boom'); });
  const g = r.pg.gizmo as unknown as DragProbe;
  r.pg.update();
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', 260)); r.pg.update();
  // The next solve is the persistence solve at the authored pose (the live move was solved above).
  if (failing === 'solve') r.solve.mockImplementationOnce(() => { throw new Error('solver boom'); });
  g._onPointerUp(pointer('pointerup', 260)); await settle(); await settle();
  expect(node.position.toArray()).toEqual(pos); expect(node.quaternion.toArray()).toEqual(quat);
  expect(r.a.target.AxisPos).toEqual(axis);
  expect(state.store!.applyOp).not.toHaveBeenCalled(); expect(r.doc.opCount).toBe(0);
  expect(r.pg.pending).toBe(false);
  expect((r.plugin as unknown as { _poseEditPending: boolean })._poseEditPending).toBe(false);
  expect(warn).toHaveBeenCalled();
});

it('a drop after the run stopped coupling is refused: no authored equivalent, no write, no op', async () => {
  const r = rig(), node = r.a.target.node;
  const pos = node.position.toArray(), quat = node.quaternion.toArray();
  const g = r.pg.gizmo as unknown as DragProbe;
  r.pg.update();
  g.beginDrag(pointer('pointerdown', 200), 'center');
  g._onPointerMove(pointer('pointermove', 260)); r.pg.update();
  r.setCoupled(false);
  g._onPointerUp(pointer('pointerup', 260)); await settle(); await settle();
  expect(node.position.toArray()).toEqual(pos); expect(node.quaternion.toArray()).toEqual(quat);
  expect(state.store!.applyOp).not.toHaveBeenCalled(); expect(r.doc.opCount).toBe(0);
});

it.each([false, true])('commit stores the authored frame (rail=%s); the ghost then shows the committed display pose; undo/redo keep the authored frame', async rail => {
  const r = rig(rail), node = r.a.target.node, before = r.motion();
  const prev = node.position.toArray(), prevQuat = node.quaternion.toArray(), prevRail = r.a.target.ExternalAxisPos;
  const prevAxis = [...r.a.target.AxisPos];
  const writes = r.a.drives.map(d => vi.spyOn(d, 'applyToNode'));
  const drop = drag(r, 280);
  await settle(); await settle();
  expect(r.doc.opCount).toBe(1);
  // Authored frame: the stored pose is displayFrame^-1 · drop, not the drop itself.
  const author = new Matrix4().copy(r.wo).invert().multiply(drop);
  node.updateMatrixWorld(true);
  const authoredNow = new Vector3().setFromMatrixPosition(node.matrixWorld);
  authoredNow.toArray().forEach((v, i) => expect(v).toBeCloseTo(author.elements[12 + i], 9));
  expect(authoredNow.distanceTo(new Vector3().setFromMatrixPosition(drop))).toBeGreaterThan(1e-3);
  const qa = new Quaternion(), qd = new Quaternion(), s = new Vector3(), t = new Vector3();
  node.matrixWorld.decompose(t, qa, s); author.decompose(t, qd, s);
  expect(Math.abs(qa.dot(qd))).toBeCloseTo(1, 9);
  if (!rail) {
    // AxisPos comes from the solve at the AUTHORED pose.
    expect(r.a.target.AxisPos[0]).toBeCloseTo(inBase(r, node.matrixWorld).p[0] * 10, 9);
    // The ghost after the commit: solved at the committed display pose (= the drop).
    expectPose(r.ghostSolves.at(-1), inBase(r, drawn(r)));
    expectPose(r.ghostSolves.at(-1), inBase(r, drop));
  } else {
    // Rail: the persistence solve ran at the authored pose with the target's own rail inputs;
    // the stored rail value is that solve's (500 + authored x), never the display rail.
    const authoredSolves = r.railSolves.filter(x => x.ext?.valueMm === 420);
    expect(authoredSolves.length).toBeGreaterThan(0);
    expectMatrix(authoredSolves.at(-1)!.world, node.matrixWorld);
    expect(r.a.target.ExternalAxisPos).toBeCloseTo(500 + node.matrixWorld.elements[12], 9);
    expect(r.a.target.ExternalAxisPos).not.toBeCloseTo(DISPLAY_RAIL_MM, 3);
    // The ghost after the commit: the display pose with the coupled run's rail value there.
    const last = r.ghostRailSolves.at(-1)!;
    expectMatrix(last.world, drawn(r)); expectMatrix(last.world, drop);
    expect(last.ext).toEqual(expect.objectContaining({ mode: 'Fixed', valueMm: DISPLAY_RAIL_MM }));
    expect(r.displayRail).toHaveBeenCalled();
  }
  // The gizmo proxy follows the drawn pose again after the commit.
  r.frame();
  expectMatrix(r.pg.gizmo.attachedNodes[0].matrixWorld, drop);
  expect(r.pg.gizmo.attachedNodes[0]).not.toBe(node);
  // Active motion unchanged by the edit.
  expect(r.motion()).toEqual(before); writes.forEach(write => expect(write).not.toHaveBeenCalled());
  const next = node.position.toArray(), nextAxis = [...r.a.target.AxisPos], nextRail = r.a.target.ExternalAxisPos;
  await r.doc.undo(); await settle();
  expect(node.position.toArray()).toEqual(prev); expect(node.quaternion.toArray()).toEqual(prevQuat);
  expect(r.a.target.AxisPos).toEqual(prevAxis);
  if (rail) expect(r.a.target.ExternalAxisPos).toBe(prevRail);
  await r.doc.redo(); await settle();
  expect(node.position.toArray()).toEqual(next); expect(r.a.target.AxisPos).toEqual(nextAxis);
  if (rail) expect(r.a.target.ExternalAxisPos).toBe(nextRail);
  expect(r.motion()).toEqual(before);
});
