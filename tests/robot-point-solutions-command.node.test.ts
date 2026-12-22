// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { policyChain } from './helpers/ik-policy-chain';
import { ikTargetSolve } from '../src/core/hmi/robot-point-command-tools';
import * as guards from '../src/core/ops/rv-reference-guard';
import { homeDefault } from '../src/core/hmi/robot-point-policy';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { ikCreateViaImplementation } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { CommandRegistry, type CommandContext } from '../src/core/hmi/rv-command-registry';
import { robotQuickDescriptors } from '../src/core/hmi/robot-command-descriptors';
import { robotPointSolutionsCommand } from '../src/core/hmi/robot-point-solutions-command';
import { pointConfigurations } from '../src/core/hmi/robot-point-solution-authority';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { popoverStore } from '../src/core/hmi/popover-store';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
const releases: Array<() => void> = [];
afterEach(() => { releases.splice(0).reverse().forEach(off => off()); ikEditStore.clear(); popoverStore.hide();
  releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function fixture() {
  const r = robotEditorRig(); releases.push(r.dispose);
  const { robot, target, drives } = r.robots[0];
  const branches = [[0, 0, 0, 0, 0, 0], [20, 0, 0, 0, 0, 0]];
  target.AxisPos = branches[1].slice();
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => branches.map(angles => ({ angles, reachable: true })) });
  const commands = new CommandRegistry(); for (const descriptor of robotQuickDescriptors()) commands.register(descriptor);
  await commands.preload(['ik.target.solutions', 'ik.target.toggleSolutions']);
  return { ...r, robot, target, drives, commands, targetPath: r.registry.getPathForNode(target.node)! };
}
describe('point solution commands', () => {
  it.each(['ui', 'mcp'] as const)('reads identical port data through %s without selection, drive or document edits', async origin => {
    const r = await fixture();
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    Object.assign(r.drives[0], { UseLimits: true, LowerLimit: -1, UpperLimit: 100 });
    const extras = JSON.stringify(r.target.node.userData.realvirtual), values = r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite]);
    const set = pointConfigurations(r.robot, r.target);
    const result = await r.commands.execute('ik.target.solutions', { targetPath: r.targetPath }, { viewer: r.viewer, origin });
    expect(result).toMatchObject({ ok: true, value: { selectedIndex: 1, closestIndex: 0,
      solutions: set.solutions.map((angles, index) => ({ angles, ...set.details?.[index] })) } });
    const descriptor = r.commands.get('ik.target.solutions')!;
    expect(descriptor).toMatchObject({ readOnly: true, toolClass: 'read', macro: false }); expect(descriptor.mcp).toBeUndefined();
    expect(set.details?.[0].labels).toBeUndefined(); expect(set.details?.[0].nearLimit).toBeDefined();
    expect(r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite])).toEqual(values);
    expect(JSON.stringify(r.target.node.userData.realvirtual)).toBe(extras);
  });
  it.each(['ui', 'mcp'] as const)('refuses malformed and removed points through %s', async origin => {
    const r = await fixture();
    for (const targetPath of [undefined, '', 'missing']) {
      expect(await r.commands.execute('ik.target.solutions', { targetPath }, { viewer: r.viewer, origin }))
        .toMatchObject({ ok: false, reason: expect.stringContaining('target-not-found') });
    }
  });
  it('reports an empty set with both indices unknown when no solver is available', async () => {
    const r = await fixture(); ikSolverRegistry.register(null);
    expect(await r.commands.execute('ik.target.solutions', { targetPath: r.targetPath }, { viewer: r.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: true, value: { solutions: [], selectedIndex: -1, closestIndex: -1 } });
  });
  it('refuses a model replacement while the feature loads', async () => {
    const r = await fixture();
    vi.spyOn(r.viewer.features, 'ensure').mockImplementation(async () => { r.viewer.registry = null; });
    await expect(robotPointSolutionsCommand.run({ viewer: r.viewer } as CommandContext, { targetPath: r.targetPath }))
      .rejects.toThrow('Point changed while loading robot tools');
  });
  it('toggles only the active point, validates on, and closes without changing point data', async () => {
    const r = await fixture();
    r.select(r.targetPath);
    expect(ikEditStore.isActiveFor(r.viewer, r.targetPath)).toBe(true);
    const data = JSON.stringify(r.target.node.userData.realvirtual);
    const send = (args: object) => r.commands.execute('ik.target.toggleSolutions', args, { viewer: r.viewer, origin: 'ui' });
    const pathPath = r.registry.getPathForNode(r.robots[0].path.node)!;
    expect(await send({ targetPath: r.targetPath, pathPath })).toMatchObject({ ok: true, value: { open: true } });
    expect(popoverStore.getSnapshot()).toMatchObject({ id: 'ik-solutions', anchor: 'toolbar', pathPath });
    expect(await send({ targetPath: r.targetPath })).toMatchObject({ ok: true, value: { open: false } });
    expect(await send({ targetPath: r.targetPath, on: 'true' })).toMatchObject({ ok: false, reason: 'on must be a boolean' });
    expect(await send({ targetPath: 'stale' })).toMatchObject({ ok: false });
    expect(JSON.stringify(r.target.node.userData.realvirtual)).toBe(data);
  });
});

const front = [25, 35, -30, 40, 45, -20], alternate = [25, 35, -30, 40, -45, -20];
async function branchesRig() {
  const r = await robotQuickDocumentRig();
  releases.push(r.dispose);
  const chain = policyChain();
  vi.spyOn(r.a.robot, 'getJointChain').mockReturnValue(chain);
  r.a.target.AxisPos = [...front];
  r.a.target.node.userData.realvirtual.IKTarget.AxisPos = [...front];
  Object.assign(r.viewer, { markShadowsDirty() {} });
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pathQuality']);
  const solveCobot = vi.fn(() => [front, alternate].map(angles => ({ angles, reachable: true })));
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot });
  await r.commands.preload(['ik.target.solve', 'ik.path.create']);
  const targetPath = r.registry.getPathForNode(r.a.target.node)!, pathPath = r.registry.getAddressForNode(r.a.path.node)!;
  const args = { targetPath, pathPath, configuration: 'FrontUpFlip' as const };
  const ctx = { viewer: r.viewer, origin: 'mcp' as const };
  return { ...r, args, ctx, chain, solveCobot };
}

it('prepares an addressed configuration choice and applies it with the diagnostic gate closed', async () => {
  const r = await branchesRig();
  const prepared = await r.commands.prepare('ik.target.solve', r.commands.captureContext(r.viewer), r.args, r.viewer);
  expect(prepared).toMatchObject({ ok: true, args: { ...r.args, targetPath: r.registry.getAddressForNode(r.a.target.node), index: 0 } });
  if (!prepared.ok) throw new Error(prepared.reason);
  expect(await r.commands.execute('ik.target.solve', prepared.args, r.ctx)).toMatchObject({
    ok: true, value: { configurationChanged: true, configuration: 'FrontUpFlip', angles: alternate } });
  expect(r.a.target.AxisPos).toEqual(alternate);
  await r.doc.undo(); expect(r.a.target.AxisPos).toEqual(front);
  await r.doc.redo(); expect(r.a.target.AxisPos).toEqual(alternate);
});

it('refuses unavailable, conflicting, absent and singular requests without writing', async () => {
  const r = await branchesRig();
  const check = async (args: object, reason: string) => {
    expect(r.commands.enabled('ik.target.solve', args, r.viewer)).toMatchObject({ reason });
    expect(await r.commands.execute('ik.target.solve', args, r.ctx)).toMatchObject({ ok: false, reason });
  };
  await check({ ...r.args, solutionIndex: 0 }, 'configuration-and-index');
  await check({ ...r.args, configuration: 'BackDownFlip' }, 'configuration-no-solution');
  r.solveCobot.mockReturnValue([{ reachable: true, angles: [25, 35, -30, 40, 0, -20] }]);
  await check(r.args, 'configuration-singular');
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  await check(r.args, 'unavailable');
  expect(r.doc.opCount).toBe(0);
});

it.each(['incoming', 'outgoing'])('refuses a change on the %s LIN segment in discovery and execution', async side => {
  const r = await branchesRig(), { target, path } = r.a;
  const neighbor = Object.assign(Object.create(Object.getPrototypeOf(target)), target,
    { AxisPos: [...front], InterpolationToTarget: 'Linear' });
  target.InterpolationToTarget = side === 'incoming' ? 'Linear' : 'PointToPoint';
  vi.spyOn(path, 'targets', 'get').mockReturnValue(side === 'incoming' ? [neighbor, target] : [target, neighbor]);
  const gate = r.commands.enabled('ik.target.solve', r.args, r.viewer);
  expect(gate).toMatchObject({ reason: expect.stringMatching(/configuration-change-on-lin.*PTP.*ik.target.set/) });
  if (gate === true) throw new Error('Expected refusal');
  expect(await r.commands.execute('ik.target.solve', r.args, r.ctx)).toMatchObject({ ok: false, reason: gate.reason });
  await expect(ikTargetSolve.run(r.ctx as CommandContext, r.args)).rejects.toThrow(gate.reason);
  expect(r.doc.opCount).toBe(0);
});

it.each(['limit', 'class', 'reserve'])('admits a valid cold branch after warm %s failure', async reason => {
  const r = await branchesRig();
  Object.assign(r.a.drives[0], { UseLimits: true, LowerLimit: -100, UpperLimit: 100 });
  const warm = reason === 'class' ? alternate : [reason === 'limit' ? 120 : 99, ...front.slice(1)];
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: (_chain, _p, _q, opts) => [{ reachable: true, angles: opts?.warmStart ? warm : front }] });
  const args = { targetPath: r.args.targetPath };
  expect(r.commands.enabled('ik.target.solve', args, r.viewer)).toBe(true);
  expect(await r.commands.execute('ik.target.solve', args, r.ctx)).toMatchObject({ ok: true, value: { angles: front } });
});

it('reports the other membership when two occurrences have different predecessors', async () => {
  const r = await branchesRig(), { target, path } = r.a;
  const prev = (AxisPos: number[]) => Object.assign(Object.create(Object.getPrototypeOf(target)), target, { AxisPos });
  vi.spyOn(path, 'targets', 'get').mockReturnValue([prev(front), target, prev(alternate), target]);
  expect(await r.commands.execute('ik.target.solve', r.args, r.ctx)).toMatchObject({ ok: true,
    value: { index: 1, conflicts: [{ index: 3, configuration: 'FrontUpFlip', pathPath: r.args.pathPath }] } });
});

it('prefills an empty home on path creation in one history step, without the home gate', async () => {
  const r = await branchesRig(), robot = r.a.robot.node, joints = [0, 0, 0, 0, 0, 0];
  const book = macroBookOf(r.doc), recorder = new MacroRecorder();
  recorder.start(r.doc, book, 'Path', { name: 'Robot' });
  const step = await runCommandStep({ command: 'ik.path.create', args: { robotPath: r.robotPath, name: 'Second' },
    viewer: r.viewer, registry: r.commands, recorder, doc: r.doc });
  recorder.stop();
  expect(step.result).toMatchObject({ ok: true, value: { homeJoints: joints } });
  expect(book.macros.get('Path')!.steps[0]).toMatchObject({ args: { homeJoints: joints } });
  expect(r.doc.opCount).toBe(1);
  await r.doc.undo(); expect(robot.userData.realvirtual.RobotIK.HomeJoints ?? []).toEqual([]);
  await r.doc.redo(); expect(robot.userData.realvirtual.RobotIK.HomeJoints).toEqual(joints);
  expect(homeDefault(robot, r.scene, r.a.drives, r.chain)).toEqual({});
  const rig = ikCreateViaImplementation('ik.robot.rig');
  expect(rig.recordedArgs!({ path: '#robot' }, { homeJoints: joints })).toEqual({ path: '#robot', homeJoints: joints });
});

it('declines unsupported or placed home defaults and preserves an authored home', async () => {
  const r = await branchesRig(), node = r.a.robot.node;
  expect(homeDefault(node, r.scene, r.a.drives, null)).toHaveProperty('homeNotPrefilled');
  node.userData.realvirtual.RobotIK.HomeJoints = [...alternate];
  expect(homeDefault(node, r.scene, r.a.drives, r.chain)).toEqual({});
  node.userData.realvirtual.RobotIK.HomeJoints = [];
  vi.spyOn(guards, 'fieldOverrideTargetOf').mockReturnValue({ referenceNode: r.scene, nodeId: 'placed', address: '#placed' });
  expect(homeDefault(node, null, r.a.drives, r.chain)).toMatchObject({ homeNotPrefilled: 'placed-content' });
});
