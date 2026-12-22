// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { beforeEach, afterEach, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { axisOwner, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { stopRobotMotion } from '../src/core/engine/rv-robot-manual-motion';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { eagerGraphPaths } from './helpers/static-import-graph';
import { resolve } from 'node:path';
import { Object3D } from 'three';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { getProblem, clearAllProblems } from '../src/core/hmi/problems-store';
import { robotAuthorityWork } from '../src/core/engine/rv-robot-motion-authority';
import { controlSlotAuthorityWork } from '../src/core/engine/rv-control-slot-authority';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotSelectFirstProblemDescriptor } from '../src/core/hmi/robot-command-descriptors';
import { robotReachCacheFor } from '../src/core/engine/rv-robot-reach-cache';
import { robotDocumentWork, robotPointDocumentRefusal } from '../src/features/robot-quick-program.body';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';

const pendingStore = vi.hoisted(() => ({ value: null as null | {
  withTransaction: ReturnType<typeof vi.fn>; applyOp: ReturnType<typeof vi.fn>;
  getSnapshot?(): { draft: object | null }; isTransient?(): boolean;
} }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => pendingStore.value }));

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off()); releaseAllAxes(); ikEditStore.clear();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.unstubAllGlobals();
  pendingStore.value = null; clearAllProblems();
  vi.restoreAllMocks();
});
function rig(count = 1) {
  const r = robotEditorRig(count); cleanup.push(r.dispose);
  pointEditorDocument.refusal = () => undefined;
  return r;
}
const pose = (r: ReturnType<typeof rig>['robots'][number]) => r.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)]);

it('fails closed with Robot tools are loading and keeps every feature body outside startup', () => {
  const r = rig(), a = r.robots[0]; r.select(r.registry.getPathForNode(a.target.node)!);
  const candidate = r.probe.candidates[0], before = pose(a), loaded = robotTools.current;
  try {
    robotTools.current = undefined;
    expect(r.probe.mayEdit(candidate)).toBe(false);
    ikEditStore.getController()!.setPose('x', 123);
    expect(() => ikEditStore.getController()!.setProp('waitForSeconds', 7)).not.toThrow();
    const guards = r.plugin as unknown as { buildActive(c: typeof candidate, reach: boolean): unknown; pushEditState(c: typeof candidate, reach: boolean): void };
    expect(guards.buildActive(candidate, true)).toBeNull();
    expect(() => guards.pushEditState(candidate, false)).not.toThrow();
    expect(a.target.WaitForSeconds).toBe(0);
    expect(r.probe.applyAngles(candidate, [10, 20, 30, 40, 50, 60])).toBe(false);
    expect(ikEditStore.getSnapshot()?.blockedReason).toBe('Robot tools are loading'); expect(pose(a)).toEqual(before);
  } finally { robotTools.current = loaded; }
  for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
    expect(eagerGraphPaths(resolve(__dirname, '..', entry)).filter(p => /robot-quick-program\.body|rv-robot-(motion-authority|point-editor|manual-motion)\.ts/.test(p))).toEqual([]);
  }
});

it('validates once per PRE tick and renders cached reasons with one stable refresh callback', () => {
  const r = rig(), a = r.robots[0];
  r.select(r.registry.getPathForNode(a.target.node)!);
  r.tick(.01); r.frame();
  const tools = robotTools.current;
  if (!tools) throw new Error('The rig must activate robot tools');
  const frame = vi.spyOn(tools, 'frame'), refusal = vi.spyOn(tools, 'refusal');
  const paths = vi.spyOn(NodeRegistry, 'computeNodePath');
  const document = vi.fn(() => undefined); pointEditorDocument.refusal = document;
  const baseline = { ...robotAuthorityWork, ...controlSlotAuthorityWork };
  for (let i = 0; i < 60; i++) { r.tick(.01); r.frame(); }
  expect(robotAuthorityWork.checks - baseline.checks).toBe(60);
  expect(robotAuthorityWork.rigs).toBe(baseline.rigs);
  expect(controlSlotAuthorityWork.claimIndexes).toBe(baseline.claimIndexes);
  expect(paths).not.toHaveBeenCalled(); expect(refusal).not.toHaveBeenCalled();
  expect(document).toHaveBeenCalledTimes(60);
  expect(frame).toHaveBeenCalledTimes(60);
  expect(frame.mock.calls.every(call => call[1] === frame.mock.calls[0][1])).toBe(true);
  expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
});

it('reuses the Save decision while document facts are unchanged and invalidates access/lifecycle changes', () => {
  const r = rig(), backend = { kind: 'folder', writable: true }, snapshot: { draft: object | null } = { draft: {} };
  let transient = false;
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend as ProjectBackend);
  pendingStore.value = { withTransaction: vi.fn(), applyOp: vi.fn(), getSnapshot: () => snapshot, isTransient: () => transient };
  const before = robotDocumentWork.decisions;
  for (let i = 0; i < 100; i++) expect(robotPointDocumentRefusal()).toBeUndefined();
  expect(robotDocumentWork.decisions).toBe(before + 1);
  backend.writable = false; expect(robotPointDocumentRefusal()).toContain('read-only');
  expect(robotDocumentWork.decisions).toBe(before + 2);
  backend.writable = true; transient = true; expect(robotPointDocumentRefusal()).toContain('shared content');
  snapshot.draft = null; expect(robotPointDocumentRefusal()).toBe('Nothing is open.');
  const cached = robotDocumentWork.decisions;
  r.clear(); expect(robotPointDocumentRefusal()).toBe('Nothing is open.');
  expect(robotDocumentWork.decisions).toBe(cached + 1);
});

it('keeps the editor latched after an A -> B chain finishes naturally until Stop', () => {
  const r = rig(), a = r.robots[0], next = new RVIKPath(new Object3D());
  next.node.name = 'PathB'; r.scene.add(next.node);
  Object.assign(next, { _robot: a.robot, _axisDrives: a.drives, _ownedDrives: a.drives, _path: [a.target] });
  const pathB = NodeRegistry.computeNodePath(next.node);
  r.registry.registerNode(pathB, next.node); r.registry.register('IKPath', pathB, next);
  Object.assign(a.path, { _startNextPath: next }); cleanup.push(() => next.dispose());
  a.target.WaitForSeconds = .02;
  r.select(r.registry.getPathForNode(a.target.node)!);
  a.path.startPath();
  for (let i = 0; i < 2000 && !next.PathIsFinished; i++) {
    a.path.fixedUpdate(.01); next.fixedUpdate(.01);
    for (const drive of a.drives) drive.update(.01);
    r.tick(.01); r.frame();
  }
  expect(a.path.PathIsFinished).toBe(true); expect(next.PathIsFinished).toBe(true);
  expect(a.path.runSeq).toBe(1); expect(next.runSeq).toBe(1);
  expect(a.path.PathIsActive || next.PathIsActive).toBe(false);
  r.frame(); expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
  expect(ikEditStore.getSnapshot()?.busyKind).toBe('chain');
  expect(a.drives.every(d => axisOwner(d) === null)).toBe(true);
  expect(r.probe.gizmo?.visible).toBe(true);
  stopRobotMotion(a.robot); r.frame();
  expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
  expect(a.drives.every(d => axisOwner(d) !== null)).toBe(true);
  expect(r.probe.gizmo?.visible).toBe(true);
});

it('uses a separate owner per robot and yields only the robot whose path starts', () => {
  const r = rig(2), [a, b] = r.robots;
  r.select(...r.robots.map(item => r.registry.getPathForNode(item.robot.node)!));
  const ownerA = axisOwner(a.drives[0]), ownerB = axisOwner(b.drives[0]);
  expect(ownerA).not.toBeNull(); expect(ownerB).not.toBeNull(); expect(ownerA).not.toBe(ownerB);
  a.path.startPath();
  expect(a.drives.every(d => axisOwner(d) === null)).toBe(true);
  expect(b.drives.every(d => axisOwner(d) === ownerB)).toBe(true);
});

it('selectFirstProblem is a read query whose view selection cannot pose a locked robot', async () => {
  const r = rig(), a = r.robots[0], commands = new CommandRegistry();
  robotReachCacheFor(r.viewer).write(a.path, { targets: [{ index: 0, reachable: false }] });
  const descriptor = robotSelectFirstProblemDescriptor();
  commands.register(descriptor);
  expect(descriptor.readOnly).toBe(true); expect(descriptor.toolClass).toBe('read');
  a.path.startPath(); const before = pose(a);
  const result = await commands.execute(descriptor.id, { pathPath: r.registry.getPathForNode(a.path.node)! }, { viewer: r.viewer, origin: 'mcp' });
  expect(result.ok).toBe(true);
  expect(r.viewer.selectionManager.getSnapshot().primaryNode).toBe(a.target.node);
  expect(pose(a)).toEqual(before); expect(r.probe.gizmo?.visible).toBe(true);
  expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
  expect(ikEditStore.getSnapshot()?.busyKind).toBe('path');
});

it('selectFirstProblem without a point editor does not consult the document authoring gate', async () => {
  const r = rig(), a = r.robots[0], commands = new CommandRegistry();
  robotReachCacheFor(r.viewer).write(a.path, { targets: [{ index: 0, reachable: false }] });
  const select = vi.spyOn(r.viewer.selectionManager, 'select').mockImplementation(() => {});
  const refusal = vi.spyOn(pointEditorDocument, 'refusal').mockImplementation(() => {
    throw new Error('This read-only selection has no document authoring surface');
  });
  const descriptor = robotSelectFirstProblemDescriptor(); commands.register(descriptor);
  const result = await commands.execute(descriptor.id, { pathPath: r.registry.getPathForNode(a.path.node)! }, { viewer: r.viewer, origin: 'mcp' });
  expect(result).toMatchObject({ ok: true, value: { selected: true, blockedReason: undefined } });
  expect(select).toHaveBeenCalledWith(r.registry.getPathForNode(a.target.node));
  expect(refusal).not.toHaveBeenCalled();
});

it.each(['drive-not-linear', null])('an unresolved rig blocks before solving and shows the same UI/MCP reason (%s)', async refusal => {
  const r = rig(), a = r.robots[0], commands = new CommandRegistry();
  vi.spyOn(a.robot, 'externalAxisDeclared').mockReturnValue(true);
  vi.spyOn(a.robot, 'externalAxisRefusal').mockReturnValue(refusal);
  const reason = refusal ?? 'External axis is unresolved';
  const solve = vi.spyOn(ikSolverRegistry, 'solveCobot'), before = pose(a);
  const point = a.target.node.position.clone(), angles = [...a.target.AxisPos];
  robotReachCacheFor(r.viewer).write(a.path, { targets: [{ index: 0, reachable: false }] });
  const descriptor = robotSelectFirstProblemDescriptor(); commands.register(descriptor);
  for (const origin of ['ui', 'mcp'] as const) {
    const result = await commands.execute(descriptor.id, { pathPath: r.registry.getPathForNode(a.path.node)! }, { viewer: r.viewer, origin });
    expect(result).toMatchObject({ ok: true, value: { selected: true, blockedReason: reason } });
    const ctl = ikEditStore.getController()!;
    ctl.setPose('x', 999); ctl.align('world'); ctl.cycleSolution(1); ctl.previewSolution(1);
    r.frame();
    expect(ikEditStore.getSnapshot()?.blockedReason).toBe(reason);
    expect(ikEditStore.getSnapshot()?.busyKind).toBeUndefined();
    expect(r.probe.gizmo?.visible ?? false).toBe(false);
  }
  expect(solve).not.toHaveBeenCalled(); expect(pose(a)).toEqual(before);
  expect(a.target.node.position).toEqual(point); expect(a.target.AxisPos).toEqual(angles);
});

it('refuses a cold selection until the body arrives and then retries it', () => {
  const r = rig(), a = r.robots[0], loaded = robotTools.current;
  try {
    robotTools.current = undefined;
    r.select(r.registry.getPathForNode(a.target.node)!);
    expect(getProblem('robot-tools-loading')?.title).toBe('Robot tools are loading');
    expect(r.probe.gizmo?.visible ?? false).toBe(false);
    expect(a.drives.every(d => axisOwner(d) === null)).toBe(true);
  } finally { robotTools.current = loaded; }
  r.frame(); expect(r.probe.candidates).toHaveLength(1); expect(r.probe.gizmo?.visible).toBe(true);
});

it('preserves a refused document reason on the first frame that refreshes a cold selection', () => {
  const r = rig(), a = r.robots[0], loaded = robotTools.current;
  pointEditorDocument.refusal = () => 'Save into a project before editing points';
  try {
    robotTools.current = undefined;
    r.select(r.registry.getPathForNode(a.target.node)!);
  } finally { robotTools.current = loaded; }
  r.frame();
  expect(ikEditStore.getSnapshot()?.blockedReason).toBe('Save into a project before editing points');
  expect(r.probe.gizmo?.visible ?? false).toBe(false);
  expect(a.drives.every(drive => axisOwner(drive) === null)).toBe(true);
});

it('allows a delayed authored point transaction when a path takes ownership before the queue runs', async () => {
  const r = rig(), a = r.robots[0]; r.select(r.registry.getPathForNode(a.target.node)!);
  const applyOp = vi.fn(async () => {});
  pendingStore.value = { applyOp, withTransaction: vi.fn(async (_label, job) => job()) };
  r.probe.persistPose(r.probe.candidates[0], [0, 0, 0], [0, 0, 0, 1], [1, 2, 3, 4, 5, 6]);
  a.path.startPath();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(applyOp).toHaveBeenCalledTimes(1);
});

it.each(['single', 'loop', 'chain'] as const)('%s: authoring stays editable while real posing is locked through motion, waits and pause', async kind => {
  const r = rig(), a = r.robots[0];
  // Command edits reapply the authored schema. Keep the dwell in the document
  // too, so completing an edit cannot reset this fixture's live-only value.
  a.target.node.userData.realvirtual.IKTarget.WaitForSeconds = .04;
  a.target.WaitForSeconds = .04;
  let next: RVIKPath | undefined;
  r.select(r.registry.getPathForNode(a.target.node)!);
  a.target.AxisPos = a.target.AxisPos.map(q => q + 20);
  if (kind === 'loop') a.path.LoopPath = true;
  if (kind === 'chain') {
    // The same robot's second path is a real registered component, with its own state machine.
    next = new RVIKPath(new Object3D());
    Object.assign(next, { _robot: a.robot, _axisDrives: a.drives, _ownedDrives: a.drives, _path: [a.target] });
    r.scene.add(next.node); next.node.name = 'NextPath';
    r.registry.registerNode('NextPath', next.node); r.registry.register('IKPath', 'NextPath', next);
    Object.assign(a.path, { _startNextPath: next });
    const chained = next; cleanup.push(() => chained.dispose());
  }
  const ctl = ikEditStore.getController()!;
  a.path.startPath(); expect(r.probe.gizmo?.visible).toBe(true);
  r.setPaused(true); const paused = pose(a); r.tick(.2); r.frame();
  // 2562 routes discrete edits through async registry commands; await each completed edit.
  await ctl.setPose('x', 999); await ctl.align('world'); await ctl.cycleSolution(1); ctl.previewSolution(1);
  expect(pose(a)).toEqual(paused); expect(a.target.node.position.x).toBe(.999);
  expect(a.target.WaitForSeconds).toBe(.04);
  r.setPaused(false);
  const waited = new Set<RVIKPath>();
  const paths = a.robot.getPaths();
  for (let i = 0; i < 2000; i++) {
    for (const path of paths) path.fixedUpdate(.01);
    for (const d of a.drives) d.update(.01);
    if (kind !== 'loop' && paths.every(path => path.PathIsFinished)) break;
    for (const path of paths) {
      if (path.PathIsActive && path.LastTarget === a.target && a.drives.every(d => !d.isRunning)) waited.add(path);
    }
    r.frame(); const before = pose(a);
    expect(r.probe.mayEdit(r.probe.candidates[0])).toBe(true);
    expect(r.probe.applyAngles(r.probe.candidates[0], [7, 8, 9, 10, 11, 12])).toBe(false);
    expect(pose(a)).toEqual(before);
    if (kind === 'loop' && a.path.runSeq >= 3) break;
  }
  expect(waited.has(a.path)).toBe(true);
  if (next) { expect(waited.has(next)).toBe(true); expect(next.PathIsFinished).toBe(true); }
  if (kind === 'loop') expect(a.path.runSeq).toBeGreaterThanOrEqual(3);
  if (kind !== 'single') {
    r.frame(); expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
    if (kind === 'chain') expect(ikEditStore.getSnapshot()?.busyKind).toBe('chain');
    const before = pose(a);
    expect(r.probe.mayEdit(r.probe.candidates[0])).toBe(true);
    expect(r.probe.applyAngles(r.probe.candidates[0], [7, 8, 9, 10, 11, 12])).toBe(false);
    expect(pose(a)).toEqual(before);
    stopRobotMotion(a.robot);
  } else expect(a.path.PathIsActive).toBe(false);
  r.frame(); expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
  expect(a.drives.every(d => axisOwner(d) !== null)).toBe(true);
});

it('refuses every point mutation and builds no gizmo in a document that cannot save', () => {
  const r = rig(), a = r.robots[0];
  pointEditorDocument.refusal = () => 'This workspace holds shared content and is not saved back';
  const before = pose(a), point = a.target.node.position.clone(), fields = [...a.target.AxisPos];
  r.select(r.registry.getPathForNode(a.target.node)!);
  const ctl = ikEditStore.getController()!;
  ctl.setPose('x', 999); ctl.align('down'); ctl.cycleSolution(1); ctl.previewSolution(1);
  ctl.setProp('waitForSeconds', 5); ctl.addPoint('after'); ctl.deleteTarget();
  expect(r.probe.gizmo?.visible ?? false).toBe(false);
  expect(ikEditStore.getSnapshot()?.blockedReason).toContain('shared content');
  expect(pose(a)).toEqual(before); expect(a.target.node.position).toEqual(point); expect(a.target.AxisPos).toEqual(fields);
  expect(a.path.targets).toEqual([a.target]);
});
