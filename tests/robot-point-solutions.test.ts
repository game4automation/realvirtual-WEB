// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { robotEditorHost, robotEditorRig } from './helpers/robot-point-editor-rig';
import { authoringRailFixture } from './helpers/external-axis-authoring-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { robotToolsViewer } from './helpers/robot-fk-oracle';
import { DEV_GLB } from './fixtures/glb-paths.mjs';
import { devAssetAvailable } from './fixtures/dev-asset-available';
import { WasmIKSolver } from '@rv-private/ik-solver/rv-ik-solver-provider';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { ikTargetSolve, McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { robotPointCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { CommandRegistry, type CommandContext } from '../src/core/hmi/rv-command-registry';
import { ikSolverRegistry, isSerialChain, type CobotSolveOpts } from '../src/core/engine/rv-ik-solver';
import { solutionsWithinLimits, reachableSolutions, solutionDistanceSq } from '../src/core/engine/rv-ik-solution-utils';
import { solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { applyLocalPose } from '../src/core/engine/rv-node-transform';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import type { RVViewer } from '../src/core/rv-viewer';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';

interface Stepper {
  viewer: RVViewer; active: IKEditCandidate; _activeSolutions: number[][]; _activeSolutionIdx: number;
  refreshStepperSolutions(c: IKEditCandidate): void; cycleSolution(dir: 1 | -1): void | Promise<void>;
  mayEdit(c: IKEditCandidate): boolean;
}
const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(fn => fn()); releaseAllAxes(); ikEditStore.clear();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function stepper(viewer: RVViewer, robot: RVRobotIK, path: RVIKPath, target: RVIKTarget) {
  // A command-backed stepper needs the same feature/dispatch lifecycle as the
  // actual editor. Retain the supplied viewer's real registry and live ops.
  const host = robotEditorHost(viewer.scene, viewer.registry!);
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  Object.assign(host.viewer, { markRenderDirty() {}, markShadowsDirty() {} });
  cleanup.push(host.dispose);
  const plugin = host.plugin, probe = plugin as unknown as Stepper;
  // Only the UI session permission is supplied. Solving, filtering, stepping and drive application are real.
  vi.spyOn(probe, 'mayEdit').mockReturnValue(true);
  probe.viewer = host.viewer;
  host.select(viewer.registry!.getPathForNode(target.node)!);
  probe.active = { kind: 'ik-target', robot, ikPath: path, target, node: target.node, drives: robot.getAxisDrives(), params: robot.getOpwParams() };
  probe.refreshStepperSolutions(probe.active);
  return probe;
}
async function checkIndices(viewer: RVViewer, robot: RVRobotIK, path: RVIKPath, target: RVIKTarget) {
  const commands = new CommandRegistry();
  for (const d of robotPointCommandDescriptors()) commands.register(d);
  await commands.preload(['ik.target.solve']);
  const probe = stepper(viewer, robot, path, target), expected = probe._activeSolutions.map(a => [...a]);
  expect(expected.length).toBeGreaterThan(0);
  const targetPath = viewer.registry!.getPathForNode(target.node)!;
  for (let index = 0; index < expected.length; index++) {
    const result = await commands.execute('ik.target.solve', { targetPath, solutionIndex: index }, { viewer, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { reachable: true } });
    expect(solutionDistanceSq(target.AxisPos, expected[index], robot.getAxisDrives())).toBeLessThan(1e-6);
  }
  // Exercise both actual chevrons, including wrap, with a warm live configuration present.
  for (const [from, dir] of [[expected.length - 1, 1], [0, -1]] as const) {
    robot.getAxisDrives().forEach((d, i) => { d.currentPosition = expected[from][i]; });
    await probe.cycleSolution(dir);
    const index = (from + dir + expected.length) % expected.length;
    expect(probe._activeSolutionIdx).toBe(index);
    expect(solutionDistanceSq(robot.getAxisDrives().map(d => d.currentPosition), expected[index], robot.getAxisDrives())).toBeLessThan(1e-6);
  }
}

it('cobot stepper and command ignore warm-start truncation and retain limit order and full turns', async () => {
  const r = robotEditorRig(); cleanup.push(r.dispose);
  const { robot, path, target, drives } = r.robots[0];
  Object.assign(r.viewer, { markRenderDirty() {}, markShadowsDirty() {} });
  const branches = [[10, 0, 0, 370, 0, -350], [-20, 0, 0, 400, 0, -320], [100, 0, 0, 0, 0, 0]];
  Object.assign(drives[0], { UseLimits: true, LowerLimit: -30, UpperLimit: 30 });
  drives.forEach((d, i) => { d.currentPosition = branches[0][i]; }); target.AxisPos = [...branches[0]];
  const solve = vi.fn((_chain, _p, _q, opts?: CobotSolveOpts) =>
    (opts?.warmStart ? [branches[0]] : branches).map(angles => ({ angles: [...angles], reachable: true })));
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveCobot: solve });
  const warm = solveRobotToWorldPose(robot, target.node.matrixWorld, branches[0]);
  expect(warm.angles![3]).toBe(370); expect(warm.angles![5]).toBe(-350);
  expect(warm.solutions).toHaveLength(1);
  await checkIndices(r.viewer, robot, path, target);
  expect(solve.mock.calls.some(call => call[3]?.warmStart === undefined)).toBe(true);
});

it('the stepper and toolbar share the authored current index when live drives differ', () => {
  const r = robotEditorRig(); cleanup.push(r.dispose);
  const { robot, path, target, drives } = r.robots[0];
  const branches = [[...target.AxisPos], target.AxisPos.map((v, i) => i === 0 ? v + 30 : v)];
  target.AxisPos = [...branches[1]];
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => branches.map(angles => ({ angles, reachable: true })) });
  const probe = stepper(r.viewer, robot, path, target);
  drives.forEach((drive, i) => { drive.currentPosition = branches[0][i]; });
  probe.refreshStepperSolutions(probe.active);
  expect(probe._activeSolutionIdx).toBe(1);
  const configurations = robotTools.current!.pointConfigurations(robot, target);
  expect(configurations.selectedIndex).toBe(probe._activeSolutionIdx);
  expect(configurations.closestIndex).toBe(0);
  expect(configurations.details).toHaveLength(branches.length);
  drives.forEach((drive, i) => { drive.currentPosition = branches[1][i]; });
  expect(robotTools.current!.pointConfigurations(robot, target)).toMatchObject({ selectedIndex: 1, closestIndex: 1 });
});

it.each([true, false])('availability and execution also try cold when warm has no solution: %s', async warmSucceeds => {
  const r = robotEditorRig(); cleanup.push(r.dispose);
  const { robot, target } = r.robots[0], seed = [...target.AxisPos];
  Object.assign(r.viewer, { markRenderDirty() {}, markShadowsDirty() {} });
  const requests: Array<number[] | undefined> = [];
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: (_chain, _p, _q, options) => {
      requests.push(options?.warmStart ? Array.from(options.warmStart) : undefined);
      return (!!options?.warmStart === warmSucceeds) ? [{ angles: [...seed], reachable: true }] : [];
    } });
  const commands = new CommandRegistry();
  for (const descriptor of robotPointCommandDescriptors()) commands.register(descriptor);
  await commands.preload(['ik.target.solve']);
  const targetPath = r.registry.getPathForNode(target.node)!, args = { targetPath };
  const available = commands.enabled('ik.target.solve', args, r.viewer);
  expect(available).toBe(true);
  expect(requests).toEqual(warmSucceeds ? [seed] : [seed, undefined]);
  // The index is part of the cache key even when there is no external axis.
  expect(commands.enabled('ik.target.solve', { targetPath, solutionIndex: 0 }, r.viewer) === true).toBe(!warmSucceeds);
  expect(requests.at(-1)).toBeUndefined();
  const inspected = requests.length;
  expect(commands.enabled('ik.target.solve', args, r.viewer)).toEqual(available);
  expect(requests).toHaveLength(inspected); // Both auto and indexed inspections stay cached.
  expect(requests[0]).toEqual(seed);
  const result = await commands.execute('ik.target.solve', args, { viewer: r.viewer, origin: 'mcp' });
  expect(result).toMatchObject({ ok: true, value: { reachable: true, applied: true } });
  const start = requests.length;
  expect(await ikTargetSolve.run({ viewer: r.viewer } as CommandContext, args)).toMatchObject({ reachable: true });
  expect(requests.slice(start)).toEqual(warmSucceeds ? [seed] : [seed, undefined]);
});

it('rail point inspection and indexed solve use the stored rail, even when the live rail is elsewhere', async () => {
  const f = await authoringRailFixture(true, 'Auto'); cleanup.push(f.boot.h.dispose);
  // The last three parallel joints have equal inter-joint offsets. Mirroring the
  // middle bend preserves their position; compensating the last angle preserves orientation.
  const solveExternal = f.solveExternal.getMockImplementation()!;
  const alternate = [20, -15, 25, -10, 20, -5];
  const originalPose = chainFk(f.chain, f.target.AxisPos).tcp;
  const alternatePose = chainFk(f.chain, alternate).tcp;
  expect(new Vector3(...alternatePose.pos).distanceTo(new Vector3(...originalPose.pos))).toBeLessThan(1e-8);
  expect(new Quaternion(...alternatePose.quat).angleTo(new Quaternion(...originalPose.quat))).toBeLessThan(1e-6);
  const drives = f.robot.getAxisDrives();
  for (const angles of [f.target.AxisPos, alternate]) {
    expect(solutionsWithinLimits([angles], drives, f.target.AxisPos).kept).toHaveLength(1);
  }
  f.solveExternal.mockImplementation(request => {
    const result = solveExternal(request);
    return result.status === 'Ok' ? { ...result, solutions: [...result.solutions, { angles: [...alternate], reachable: true }] } : result;
  });
  const probe = stepper(f.viewer, f.robot, f.path, f.target);
  const expected = probe._activeSolutions.map(a => [...a]); expect(expected).toHaveLength(2);
  expect(solutionDistanceSq(expected[0], expected[1], drives)).toBeGreaterThan(1);
  drives.forEach((drive, i) => { drive.currentPosition = expected[0][i]; });
  await probe.cycleSolution(1);
  expect(probe._activeSolutionIdx).toBe(1);
  const stepped = drives.map(d => d.currentPosition);
  expect(solutionDistanceSq(stepped, expected[1], drives)).toBeLessThan(1e-8);
  f.target.AxisPos = [...expected[0]];
  f.poseRail(1700);
  f.requests.length = 0;
  const ctx = { viewer: f.viewer } as CommandContext;
  expect(ikTargetSolve.enabled(ctx, { targetPath: f.nodePath, solutionIndex: 1 })).toBe(true);
  expect(f.requests.at(-1)).toMatchObject({ mode: 'Fixed', valueMm: 500 });
  const result = await ikTargetSolve.run(ctx, { targetPath: f.nodePath, solutionIndex: 1 });
  expect(result).toMatchObject({ reachable: true, externalAxisMm: 500 });
  expect(solutionDistanceSq(f.target.AxisPos, expected[1], f.robot.getAxisDrives())).toBeLessThan(1e-8);
  expect(solutionDistanceSq(f.target.AxisPos, stepped, drives)).toBeLessThan(1e-8);
  expect(f.target.ExternalAxisPos).toBe(500); expect(f.target.ExternalAxisMode).toBe('Auto');
}, 180_000);

it('serial RRPR chain uses the same cold list and preserves a prismatic axis', async () => {
  const scene = new Scene(), root = new Object3D(); root.name = 'Scara'; scene.add(root);
  setNodeId(root, 'scara');
  const registry = new NodeRegistry(), drives: RVDrive[] = [];
  let parent = root;
  for (const [i, kind] of [...'RRPR'].entries()) {
    const node = new Object3D(); node.name = `A${i}`; setNodeId(node, `axis-${i}`);
    node.position.set(i ? .2 : 0, i ? .03 : 0, 0); parent.add(node); parent = node;
    const d = new RVDrive(node); d.Direction = kind === 'P' ? DriveDirection.LinearY : DriveDirection.RotationY;
    d.initDrive(); drives.push(d);
  }
  const tcp = new Object3D(); tcp.name = 'TCP'; setNodeId(tcp, 'tcp'); parent.add(tcp);
  const targetNode = new Object3D(), pathNode = new Object3D(); targetNode.name = 'Point'; pathNode.name = 'Path';
  setNodeId(targetNode, 'point'); setNodeId(pathNode, 'path'); scene.add(targetNode, pathNode);
  registry.registerDocument(scene); scene.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  drives.forEach(d => registry.register('Drive', NodeRegistry.computeNodePath(d.node), d));
  const ref = (n: Object3D, componentType: string) => ({ type: 'ComponentReference', componentType, address: registry.getAddressForNode(n)! });
  root.userData.realvirtual = { RobotIK: { Axis: drives.map(d => ref(d.node, 'Drive')), TCP: ref(tcp, 'Transform') } };
  const context = { registry, root: scene, scene, signalStore: new SignalStore(), transportManager: new RVTransportManager(), expectSceneReady: true } as ComponentContext;
  const robot = new RVRobotIK(root); robot.init(context); registry.register('RobotIK', NodeRegistry.computeNodePath(root), robot);
  expect(isSerialChain(robot.getJointChain())).toBe(true);
  const values = [10, -20, 120, 30], alternate = [-20, 10, 120, 30];
  const pose = chainFk(robot.getJointChain()!, values).tcp;
  applyLocalPose(targetNode, pose.pos, pose.quat);
  targetNode.userData.realvirtual = { IKTarget: { AxisPos: values } };
  const target = new RVIKTarget(targetNode); target.AxisPos = [...values]; registry.register('IKTarget', NodeRegistry.computeNodePath(targetNode), target);
  pathNode.userData.realvirtual = { IKPath: { RobotIK: ref(root, 'RobotIK'), Path: [ref(targetNode, 'IKTarget')] } };
  const path = new RVIKPath(pathNode); path.init(context); registry.register('IKPath', NodeRegistry.computeNodePath(pathNode), path);
  cleanup.push(() => { path.dispose(); robot.dispose(); drives.forEach(d => d.dispose()); });
  const solveChain = vi.fn((_c, _p, _q, opts?: CobotSolveOpts) => (opts?.warmStart ? [values] : [values, alternate])
    .map(angles => ({ angles: [...angles], reachable: true })));
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [], solveChain });
  drives.forEach((d, i) => { d.currentPosition = values[i]; });
  expect(solveRobotToWorldPose(robot, target.node.matrixWorld, values).solutions).toHaveLength(1);
  expect(solveChain.mock.calls.at(-1)?.[3]?.warmStart).toBeDefined();
  const viewer = robotToolsViewer({ registry } as LoadResult, scene);
  Object.assign(viewer, { selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) }, modes: { activeMode: 'hmi' } });
  await checkIndices(viewer, robot, path, target);
  expect(target.AxisPos[2]).toBe(120);
  expect(solveChain.mock.calls.some(call => call[3]?.warmStart === undefined)).toBe(true);
});

const hasDemo = await devAssetAvailable(DEV_GLB.robotIK);
describe.skipIf(!hasDemo)('shipped cobot and Pieper robots with the real solver', () => {
  let loaded: LoadResult, viewer: RVViewer;
  beforeAll(async () => {
    const scene = new Scene();
    loaded = await loadBakedGLB(DEV_GLB.robotIK, scene, { data: await (await fetch(DEV_GLB.robotIK)).arrayBuffer() });
    viewer = robotToolsViewer(loaded, scene);
    Object.assign(viewer, { selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) }, modes: { activeMode: 'hmi' } });
  }, 180_000);
  it.each(['NonSpherical', 'Spherical'] as const)('%s: real stepper and registry solve have identical indices', async wrist => {
    const solver = new WasmIKSolver(); await solver.load(); expect(solver.tier).toBe('pro'); ikSolverRegistry.register(solver);
    const robot = loaded.registry.getAll<RVRobotIK>('RobotIK').map(r => r.instance).find(r => r.WristType === wrist)!;
    expect(robot).toBeDefined();
    const member = robot.getPaths().flatMap(path => path.targets.map(target => ({ path, target })))
      .find(({ target }) => solveRobotToWorldPose(robot, target.node.matrixWorld, target.AxisPos, 0, { claim: false }).reachable);
    expect(member, 'at least one real reachable path point').toBeDefined();
    const { path, target } = member!;
    robot.getAxisDrives().forEach((d, i) => { d.currentPosition = target.AxisPos[i] ?? 0; });
    await checkIndices(viewer, robot, path, target);
  }, 180_000);
});

it('shared filters preserve order, reject joint limits and copy solver buffers', () => {
  const drive = { Direction: DriveDirection.RotationX, currentPosition: 370, UseLimits: true, LowerLimit: 350, UpperLimit: 400 } as RVDrive;
  const raw = [{ angles: [10], reachable: true }, { angles: [90], reachable: true }, { angles: [370], reachable: true }];
  const result = solutionsWithinLimits(reachableSolutions(raw, [drive]), [drive], [370]);
  expect(result.kept).toEqual([[370]]); expect(result.rejected).toBe(1);
  result.kept[0][0] = 0; expect(raw[0].angles).toEqual([10]);
});
