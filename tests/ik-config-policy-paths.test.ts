// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Vector3, type Matrix4 } from 'three';
import { authoringRailFixture, INITIAL, MOVED } from './helpers/external-axis-authoring-fixture';
import { policyChain } from './helpers/ik-policy-chain';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { applyLocalPose } from '../src/core/engine/rv-node-transform';
import { eulerFromMatrix } from '../src/core/hmi/robot-point-pose';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import type { RobotPointGizmoHooks } from '../src/core/engine/rv-robot-tools-types';
import type { EditorProbe } from './helpers/robot-point-editor-rig';

const cleanup: Array<() => void> = [];
afterEach(() => {
  setActiveAssetContext(null); setActiveEditTarget(null);
  cleanup.splice(0).reverse().forEach(fn => fn());
  resetExternalAxisLinks(); releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function pose(world: Matrix4) {
  return { positionJson: JSON.stringify(new Vector3().setFromMatrixPosition(world).toArray()),
    rotationJson: JSON.stringify(eulerFromMatrix(world)) };
}

async function setup(rail: boolean) {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo', 'robot.pointToolbar', 'robot.pathQuality']);
  const f = await authoringRailFixture(rail, 'Fixed', { ikPathVisualizer: false });
  cleanup.push(f.boot.h.dispose);
  const { viewer, registry } = f;
  await viewer.features.ensure('robot-quick-program', 'command:ik.target.solve');
  const doc = scratchAssetDocument(viewer, 'Point policy');
  cleanup.push(() => doc.dispose());
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, withTransaction: doc.withTransaction.bind(doc) });
  setActiveAssetContext({ viewer, doc });
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
  const commands = new CommandRegistry();
  ensureIkCommandsRegistered(commands);
  const pathPath = registry.getAddressForNode(f.path.node)!, targetPath = registry.getAddressForNode(f.target.node)!;
  const send = async (id: string, args: object, origin: 'ui' | 'mcp' = 'mcp') => {
    const result = await commands.execute(id, args, { viewer, origin });
    if (!result.ok) throw new Error(id + ' ' + result.reason);
    return result.value;
  };
  return { ...f, doc, commands, pathPath, targetPath, send };
}

const up = [25, 35, -30, 40, 45, -20], flip = [25, 35, -30, 40, -45, -20];
async function arm() {
  const f = await setup(false);
  const chain = policyChain();
  vi.spyOn(f.robot, 'getJointChain').mockReturnValue(chain);
  f.robot.getAxisDrives().forEach(d => { d.UseLimits = false; });
  f.robot.WristType = 'NonSpherical';
  f.target.AxisPos = [...up]; f.target.node.userData.realvirtual.IKTarget.AxisPos = [...up];
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => [up, flip].map(angles => ({ angles: [...angles], reachable: true })) });
  return f;
}

it.each(['ui', 'mcp'] as const)('uses the predecessor at the insertion position through %s', async origin => {
  const f = await arm(), { pathPath, targetPath } = f;
  await f.send('ik.target.add', { pathPath, ...pose(f.movedWorld), name: 'End' }, origin);
  const tail = f.path.targets[1], end = f.registry.getAddressForNode(tail.node)!;
  await f.send('ik.target.solve', { targetPath: end, pathPath, configuration: 'FrontUpFlip' }, origin);
  expect(tail.AxisPos).toEqual(flip);
  await f.send('ik.target.add', { pathPath, index: 1, ...pose(f.initialWorld), name: 'Middle' }, origin);
  expect(f.path.targets[1].AxisPos).toEqual(up);
  await f.send('ik.target.insert', { pathPath, targetPath, where: 'after' }, origin);
  expect(f.path.targets[1].AxisPos).toEqual(up);
  expect(f.path.targets.at(-1)).toBe(tail);
  await f.doc.undo(); expect(f.path.targets).toHaveLength(3);
  await f.doc.redo(); expect(f.path.targets).toHaveLength(4);
}, 180_000);

it('keeps a requested class across numerical, gesture and editor moves', async () => {
  const f = await arm(), { viewer, pathPath, targetPath, target, doc } = f;
  await f.send('ik.target.solve', { pathPath, targetPath, configuration: 'FrontUpFlip' });
  await f.send('ik.target.set', { pathPath, targetPath, ...pose(f.movedWorld) }, 'ui');
  expect(target.AxisPos).toEqual(flip);
  const plugin = new IKTargetEditPlugin();
  viewer.use(plugin); await viewer.whenSceneReady();
  const probe = plugin as unknown as EditorProbe & { gizmoHooks: RobotPointGizmoHooks };
  viewer.selectionManager.select(f.nodePath);
  const candidate = probe.candidates.find(c => c.kind === 'ik-target' && c.target === target)!;
  probe.activate(candidate);
  const node = target.node, p = node.position.toArray(), q = node.quaternion.toArray();
  const count = doc.document.opCount;
  applyLocalPose(node, [p[0] + .01, p[1], p[2]], q);
  expect(await probe.gizmoHooks.commit(candidate, p, q, () => true)).toBe(true);
  expect(doc.document.opCount).toBe(count + 1);
  expect(target.AxisPos).toEqual(flip);
  await doc.undo(); expect(node.position.x).toBeCloseTo(p[0]);
  await doc.redo(); expect(target.AxisPos).toEqual(flip);
  ensureEditorCommandsRegistered(f.commands);
  if (f.commands.get('editor.transform')?.available) {
    vi.spyOn(viewer.modes!, 'activeMode', 'get').mockReturnValue('editor');
    await f.send('editor.transform', { path: f.nodePath, px: p[0] + .02 });
    expect(target.AxisPos).toEqual(flip);
    const recorder = new MacroRecorder(), book = macroBookOf(doc.document);
    recorder.start(doc.document, book, 'Rotate', { name: doc.name });
    const relative = await runCommandStep({ command: 'editor.rotate90', args: { path: f.nodePath, axis: 'x', sign: 1 },
      viewer, registry: f.commands, recorder, doc: doc.document });
    recorder.stop();
    expect(relative.result.ok).toBe(true);
    expect(book.macros.get('Rotate')!.steps[0]).toMatchObject({
      command: 'ik.target.set', args: { targetPath, pathPath, index: 0, frozenAngles: flip } });
    expect(target.AxisPos).toEqual(flip);
  }
}, 180_000);

it('replays the recorded rail pose by address after reordering, renaming and moving the arm', async () => {
  const f = await setup(true), { pathPath, targetPath, viewer, doc, commands } = f;
  await f.send('ik.target.add', { pathPath, name: 'Extra', ...pose(f.initialWorld) });
  const recorder = new MacroRecorder(), book = macroBookOf(doc.document);
  recorder.start(doc.document, book, 'Move', { name: doc.name });
  const step = await runCommandStep({ command: 'ik.target.set', args: { pathPath, targetPath, ...pose(f.movedWorld) },
    viewer, doc: doc.document, registry: commands, recorder });
  recorder.stop();
  expect(step.recorded).toBe(true);
  const row = book.macros.get('Move')!.steps[0];
  expect(row).toMatchObject({ kind: 'command', args: { pathPath, targetPath, index: 0,
    frozenAngles: MOVED, railFrozen: { angles: MOVED, mm: 500 } } });
  if (row.kind !== 'command') throw new Error('Missing waypoint command');
  await doc.undo(); expect(f.target.AxisPos).toEqual(INITIAL);
  await f.send('ik.target.reorder', { pathPath, fromIndex: 0, toIndex: 1 });
  expect(f.path.targets[1]).toBe(f.target);
  ensureEditorCommandsRegistered(commands);
  if (commands.get('editor.rename')?.available) {
    const mode = vi.spyOn(viewer.modes!, 'activeMode', 'get').mockReturnValue('editor');
    await f.send('editor.rename', { path: f.nodePath, name: 'Renamed' });
    mode.mockRestore();
    expect(f.target.node.name).toBe('Renamed');
  }
  f.poseRail(1900);
  f.robot.getAxisDrives().forEach(d => { d.currentPosition = 70; d.applyToNode(); });
  f.requests.length = 0;
  ikSolverRegistry.register(null);
  await f.send(row.command, row.args);
  expect(f.requests).toHaveLength(0);
  expect(f.target.AxisPos).toEqual(MOVED);
  expect(f.target.ExternalAxisPos).toBe(500);
  await expect(f.send(row.command, { ...row.args, frozenAngles: INITIAL })).rejects.toThrow(/frozen-angles-mismatch/);
}, 180_000);

it('records add, insert and solve with stable membership and replays without a provider', async () => {
  const f = await setup(true), { pathPath, targetPath, viewer, doc, commands } = f;
  const recorder = new MacroRecorder(), book = macroBookOf(doc.document);
  recorder.start(doc.document, book, 'Build', { name: doc.name });
  const record = async (command: string, args: Record<string, unknown>) => {
    const step = await runCommandStep({ command, args, viewer, registry: commands, recorder, doc: doc.document });
    expect(step.result.ok).toBe(true);
  };
  await record('ik.target.add', { pathPath, name: 'Second', ...pose(f.initialWorld) });
  await record('ik.target.insert', { pathPath, targetPath, where: 'after' });
  await record('ik.target.solve', { pathPath, targetPath });
  recorder.stop();
  const rows = book.macros.get('Build')!.steps;
  expect(rows).toMatchObject([
    { args: { pathPath, index: 1, frozenAngles: INITIAL } },
    { args: { pathPath, index: 1, spec: { components: { IKTarget: { AxisPos: INITIAL, ExternalAxisPos: 500 } } } } },
    { args: { pathPath, index: 0, frozenAngles: INITIAL } },
  ]);
  while (doc.document.canUndo()) await doc.undo();
  expect(f.path.targets).toHaveLength(1);
  f.poseRail(1600);
  ikSolverRegistry.register(null);
  for (const row of rows) {
    if (row.kind !== 'command') throw new Error('Expected addressed command');
    await f.send(row.command, row.args);
  }
  expect(f.path.targets.map(t => t.AxisPos)).toEqual([INITIAL, INITIAL, INITIAL]);
}, 180_000);
