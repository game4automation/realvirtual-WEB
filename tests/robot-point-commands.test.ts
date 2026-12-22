// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authoringRailFixture, INITIAL, MOVED } from './helpers/external-axis-authoring-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { currentPose } from '../src/core/hmi/robot-teach';
import { pointTeach } from '../src/core/hmi/robot-point-commands';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { robotPointCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { createIkCommandDescriptors, ensureIkCommandsRegistered, McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { Object3D } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { EditorProbe } from './helpers/robot-point-editor-rig';
import { Euler, Quaternion, Vector3 } from 'three';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { beginRobotJog, robotJogOf } from '../src/core/engine/rv-robot-jog';
import { stepRobotManualMotions, stopRobotManualMotion, stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
const cleanup: Array<() => void> = [];
afterEach(() => { stopAllRobotManualMotions(); ikEditStore.clear(); setActiveAssetContext(null); setActiveEditTarget(null); cleanup.splice(0).reverse().forEach(fn => fn()); releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function fixture() {
  const f = await authoringRailFixture(true, 'Fixed'); cleanup.push(f.boot.h.dispose);
  await f.viewer.features.ensure('robot-quick-program', 'command:ik.target.teach');
  await commandRegistry.preload(['ik.target.teach', 'ik.target.setInterpolation', 'ik.target.set', 'ik.target.reorder', 'ik.target.solve', 'ik.target.add']);
  const doc = scratchAssetDocument(f.viewer, 'Point commands'); cleanup.push(() => doc.dispose());
  const edit: EditTarget = { available: true, persistsTo: 'asset', assetDocument: doc, setField() {}, unsetField() {}, withTransaction: doc.withTransaction.bind(doc) };
  setActiveEditTarget(edit); setActiveAssetContext({ viewer: f.viewer, doc });
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
  return { ...f, doc, targetPath: f.registry.getPathForNode(f.target.node)! };
}
describe('point commands through real document history', () => {
  it('teaches the current pose into B, undoes in one step and replays the frozen snapshot after motion', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo', 'robot.pointToolbar']);
    const f = await fixture(), node = f.target.node, before = node.position.toArray();
    const axisBefore = [...f.target.AxisPos], railBefore = f.target.ExternalAxisPos;
    // A is the live robot pose. Selecting B must move the actual robot to B before the jog back to A.
    applyAnglesToDrives(f.robot, MOVED, INITIAL); f.poseRail(900);
    const aPose = currentPose(f.robot)!;
    const plugin = new IKTargetEditPlugin(); f.viewer.use(plugin);
    // A newly installed plugin receives the already loaded scene asynchronously.
    // Let that initial selection refresh settle before selecting B and jogging to A.
    await f.viewer.whenSceneReady();
    const probe = plugin as unknown as EditorProbe;
    f.viewer.selectionManager.select(f.targetPath);
    probe.activate(probe.candidates.find(c => c.target === f.target)!);
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(INITIAL);
    expect(f.rail.currentPosition).toBe(500);
    // Use the real Jog controller and its PRE writer, including rail motion and axis ownership.
    const robotPath = f.registry.getPathForNode(f.robot.node)!;
    expect(beginRobotJog(f.robot, {
      camera: f.viewer.camera, renderer: f.viewer.renderer, scene: f.viewer.scene, controls: f.viewer.controls,
      present: () => f.viewer.registry === f.registry,
      changed() {}, markRenderDirty: () => f.viewer.markRenderDirty(), markShadowsDirty: () => f.viewer.markShadowsDirty(),
    }, robotPath, 'world', { speedPercent: 100 })).toBeUndefined();
    const jog = robotJogOf(f.robot)!; expect(jog).toBeDefined();
    for (const drive of [...f.robot.getAxisDrives(), f.rail]) drive.TargetSpeed = 1000;
    expect(jog.startProfile([...MOVED, 900])).toBeUndefined();
    stepRobotManualMotions(10);
    expect(f.robot.getAxisDrives().map(d => d.currentPosition)).toEqual(MOVED);
    expect(f.rail.currentPosition).toBe(900);
    const args = { targetPath: f.targetPath };
    expect(commandRegistry.enabled('ik.target.teach', args, f.viewer)).toEqual({ reason: expect.stringContaining('Jog') });
    expect(await commandRegistry.execute('ik.target.teach', args, { viewer: f.viewer, origin: 'ui' }))
      .toMatchObject({ ok: false, kind: 'disabled', reason: expect.stringContaining('Jog') });
    expect(f.doc.document.opCount).toBe(0); expect(node.position.toArray()).toEqual(before);
    stopRobotManualMotion(f.robot); expect(robotJogOf(f.robot)).toBeNull();
    const snapshot = currentPose(f.robot)!;
    expect(snapshot).toEqual(aPose);
    const recorder = new MacroRecorder(), book = macroBookOf(f.doc.document);
    recorder.start(f.doc.document, book, 'Teach B', { id: f.doc.id, name: f.doc.name });
    const ctx: HoverMenuContext = { viewer: f.viewer, node, contentNode: node, nodeType: 'IKTarget', nodePath: f.targetPath,
      pointer: { x: 0, y: 0 }, mesh: node, hitPoint: null };
    const teach = hoverMenuFor(f.viewer).applicable(ctx).find(e => e.command.id === 'ik.target.teach')!;
    expect(teach).toBeDefined();
    expect(commandRegistry.enabled(teach.command.id, teach.command.args(ctx), f.viewer)).toBe(true);
    const step = await runCommandStep({ command: teach.command.id, args: teach.command.args(ctx),
      viewer: f.viewer, registry: commandRegistry, recorder, doc: f.doc.document });
    recorder.stop();
    const result = step.result;
    expect(book.macros.get('Teach B')!.steps).toHaveLength(1);
    const line = book.macros.get('Teach B')!.steps[0];
    expect(line).toMatchObject({ kind: 'command', command: 'ik.target.teach', args: { targetPath: f.registry.getAddressForNode(node), snapshotJson: JSON.stringify(snapshot) } });
    const resolved = line.args as { targetPath: string; snapshotJson: string };
    expect(result.ok).toBe(true); expect(f.doc.document.opCount).toBe(1);
    expect(f.registry.getNode(f.targetPath)).toBe(node);
    expect(f.target.AxisPos).toEqual(snapshot.axisPos); expect(f.target.ExternalAxisPos).toBe(snapshot.externalAxisPos);
    node.updateWorldMatrix(true, false);
    node.matrixWorld.elements.forEach((v, i) => expect(v).toBeCloseTo(snapshot.world[i], 6));
    const taught = node.position.toArray();
    await f.doc.undo(); expect(node.position.toArray()).toEqual(before); expect(f.target.AxisPos).toEqual(axisBefore); expect(f.target.ExternalAxisPos).toBe(railBefore);
    await f.doc.redo(); expect(node.position.toArray()).toEqual(taught);
    applyAnglesToDrives(f.robot, INITIAL, MOVED); f.rail.currentPosition = 500;
    const replay = await commandRegistry.execute('ik.target.teach', resolved, { viewer: f.viewer, origin: 'mcp' });
    expect(replay.ok).toBe(true); expect(node.position.toArray()).toEqual(taught); expect(f.target.AxisPos).toEqual(snapshot.axisPos); expect(f.target.ExternalAxisPos).toBe(snapshot.externalAxisPos);
  }, 180_000);
  it.each(['PointToPoint', 'PointToPointUnsynced', 'Linear'])('persists %s with one undo and redo', async mode => {
    const f = await fixture(), before = f.target.node.userData.realvirtual.IKTarget.InterpolationToTarget;
    const result = await commandRegistry.execute('ik.target.setInterpolation', { targetPath: f.targetPath, mode }, { viewer: f.viewer, origin: 'ui' });
    expect(result.ok).toBe(true); expect(f.doc.document.opCount).toBe(1);
    expect(f.target.node.userData.realvirtual.IKTarget.InterpolationToTarget).toBe(mode);
    await f.doc.undo(); expect(f.target.node.userData.realvirtual.IKTarget.InterpolationToTarget).toBe(before);
    await f.doc.redo(); expect(f.target.node.userData.realvirtual.IKTarget.InterpolationToTarget).toBe(mode);
  }, 180_000);
  it('set and reorder dispatch through the registry with one undo each and argument refusals', async () => {
    const f = await fixture(), p = new Vector3(), q = new Quaternion(), scale = new Vector3();
    // add is the existing MCP authoring command used to arrange this test's second
    // waypoint. The toolbar uses insert; feature activation does not register add.
    ensureIkCommandsRegistered();
    f.movedWorld.decompose(p, q, scale); const rotation = new Euler().setFromQuaternion(q, 'XYZ');
    const pathPath = f.registry.getPathForNode(f.path.node)!;
    const add = await commandRegistry.execute('ik.target.add', { pathPath, name: 'Second',
      positionJson: JSON.stringify(p.toArray()), rotationJson: JSON.stringify([rotation.x, rotation.y, rotation.z].map(n => n * 180 / Math.PI)) }, { viewer: f.viewer, origin: 'mcp' });
    expect(add).toMatchObject({ ok: true }); expect(f.path.targets).toHaveLength(2);
    const count = f.doc.document.opCount, before = f.target.WaitForSeconds;
    expect(await commandRegistry.execute('ik.target.set', { targetPath: f.targetPath, fieldsJson: '{"WaitForSeconds":7}' }, { viewer: f.viewer, origin: 'ui' })).toMatchObject({ ok: true });
    expect(f.target.WaitForSeconds).toBe(7); expect(f.doc.document.opCount).toBe(count + 1);
    await f.doc.undo(); expect(f.target.WaitForSeconds).toBe(before); await f.doc.redo();
    const order = f.path.targets.map(t => t.node);
    expect(await commandRegistry.execute('ik.target.reorder', { pathPath, fromIndex: 0, toIndex: 1 }, { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: true });
    expect(f.path.targets.map(t => t.node)).toEqual([...order].reverse()); expect(f.doc.document.opCount).toBe(count + 2);
    await f.doc.undo(); expect(f.path.targets.map(t => t.node)).toEqual(order);
    const args = { pathPath, fromIndex: 99, toIndex: 0 };
    expect(commandRegistry.enabled('ik.target.reorder', args, f.viewer)).toEqual({ reason: 'fromIndex / toIndex must lie in 0..1 (this path has 2 waypoint(s)).' });
    expect(await commandRegistry.execute('ik.target.reorder', args, { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: false, kind: 'threw', reason: 'fromIndex / toIndex must lie in 0..1 (this path has 2 waypoint(s)).',
      details: { tier: 'pro', maxLiveSolvingRobots: 8, canSolveCobot: true, canSolveChain: false } });
    expect(commandRegistry.enabled('ik.target.set', {}, f.viewer)).toEqual({ reason: 'targetPath is required' });
  }, 180_000);
  it('refuses Teach transforms into placed content at discovery and execution', async () => {
    const f = await fixture();
    // Use the real registry occurrence marker, rather than mocking the refusal predicate.
    f.target.node.parent!.userData._layoutId = 'placed-program';
    const args = { targetPath: f.targetPath };
    expect(pointTeach.enabled({ viewer: f.viewer } as CommandContext, args)).toEqual({ reason: expect.stringContaining('placed content') });
    const run = pointTeach.run;
    await expect(run({ viewer: f.viewer } as CommandContext, args)).rejects.toThrow('placed content');
    expect(f.doc.document.opCount).toBe(0);
  }, 180_000);

});


it('no-document viewers retain Set/Solve/Reorder and a point may belong to two paths', async () => {
  const r = robotEditorRig(); cleanup.push(r.dispose);
  const { robot, target, path } = r.robots[0];
  Object.assign(r.viewer, { currentModelRoot: r.scene, markRenderDirty() {}, markShadowsDirty() {} });
  const targetPath = r.registry.getPathForNode(target.node)!, pathPath = r.registry.getPathForNode(path.node)!;
  const node = new Object3D(); node.name = 'SharedPath'; setNodeId(node, 'shared-path'); r.scene.add(node);
  r.registry.registerNode('SharedPath', node);
  r.registry.registerNodeIdInParentDocument(node);
  node.userData.realvirtual = { IKPath: {
    RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: r.registry.getAddressForNode(robot.node) },
    Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: r.registry.getAddressForNode(target.node) }],
  } };
  const second = new RVIKPath(node); second.init({ registry: r.registry, scene: r.scene, root: r.scene, signalStore: r.signalStore, transportManager: new RVTransportManager() } as ComponentContext);
  r.registry.register('IKPath', 'SharedPath', second); cleanup.push(() => second.dispose());
  expect(second.targets).toContain(target);
  const commands = new CommandRegistry(); for (const d of robotPointCommandDescriptors()) commands.register(d);
  await commands.preload(['ik.target.set', 'ik.target.solve', 'ik.target.reorder']);
  expect(await commands.execute('ik.target.set', { targetPath, fieldsJson: '{"WaitForSeconds":7}' }, { viewer: r.viewer, origin: 'mcp' }))
    .toMatchObject({ ok: true, value: { persistence: 'none' } });
  expect(target.WaitForSeconds).toBe(7);
  for (const solutionIndex of [undefined, 0]) expect(await commands.execute('ik.target.solve', { targetPath, solutionIndex }, { viewer: r.viewer, origin: 'mcp' }))
    .toMatchObject({ ok: true, value: { reachable: true } });
  // Both memberships refer to one addressed point.
  const sharedArgs = { targetPath: r.registry.getAddressForNode(target.node)! };
  expect(commands.enabled('ik.target.set', sharedArgs, r.viewer)).toBe(true);
  expect(await commands.execute('ik.target.set', { ...sharedArgs, fieldsJson: '{"WaitForSeconds":8}' }, { viewer: r.viewer, origin: 'mcp' }))
    .toMatchObject({ ok: true, value: { persistence: 'none' } });
  expect(target.WaitForSeconds).toBe(8);
  expect(commands.enabled('ik.target.solve', sharedArgs, r.viewer)).toBe(true);
  expect(await commands.execute('ik.target.solve', sharedArgs, { viewer: r.viewer, origin: 'mcp' }))
    .toMatchObject({ ok: true, value: { reachable: true } });
  for (const acting of [pathPath, 'SharedPath']) expect(await commands.execute('ik.target.reorder', { pathPath: acting, fromIndex: 0, toIndex: 0 }, { viewer: r.viewer, origin: 'ui' }))
    .toMatchObject({ ok: true, value: { moved: false } });
  node.userData.realvirtual.IKPath.Path.push({ type: 'ComponentReference', componentType: 'IKTarget', address: '#missing' });
  expect(commands.enabled('ik.target.reorder', { pathPath: 'SharedPath', fromIndex: 0, toIndex: 0 }, r.viewer))
    .toEqual({ reason: expect.stringContaining('unresolved') });
  const unresolved = 'IKPath.Path carries 2 reference(s) but only 1 of them resolve to an IKTarget. '
    + 'Reordering by index would then move a different waypoint than the one named. Repair the unresolved '
    + 'references first — web_query("ik.path.inspect", {pathPath}) lists both counts.';
  expect(await commands.execute('ik.target.reorder', { pathPath: 'SharedPath', fromIndex: 0, toIndex: 0 }, { viewer: r.viewer, origin: 'mcp' }))
    .toEqual({ ok: false, kind: 'threw', reason: unresolved,
      details: { tier: 'pro', maxLiveSolvingRobots: 8, canSolveCobot: true, canSolveChain: false } });
  const negativeIndex = 'solutionIndex -1 is out of range: this pose has 1 reachable configuration(s) within the joint limits, indices 0..0.';
  expect(commands.enabled('ik.target.solve', { targetPath, solutionIndex: -1 }, r.viewer)).toEqual({ reason: negativeIndex });
  expect(await commands.execute('ik.target.solve', { targetPath, solutionIndex: -1 }, { viewer: r.viewer, origin: 'mcp' }))
    .toMatchObject({ ok: true, value: { ok: false, reachable: false, applied: false, refusal: negativeIndex,
      tier: 'pro', maxLiveSolvingRobots: 8, canSolveCobot: true, canSolveChain: false } });
  const tools = new McpRobotTools(() => r.viewer, { registerCommands: false });
  expect(JSON.parse(await tools.removeTarget('NoSuchTarget'))).toMatchObject({ error: expect.stringContaining('NoSuchTarget') });
});

it('feature-first and MCP-first registration expose the same mirrors and integer parameter types', () => {
  const feature = robotPointCommandDescriptors(), mcp = createIkCommandDescriptors();
  for (const descriptor of feature) {
    const twin = mcp.find(d => d.id === descriptor.id)!;
    expect(twin.mcp).toEqual(descriptor.mcp); expect(twin.argsSchema).toEqual(descriptor.argsSchema);
    expect(commandClassOf(twin)).toBe('edit');
    expect(commandClassOf(descriptor)).toBe(commandClassOf(twin));
    const { impl: featureLoader, eagerImpl: featureBody, ...metadata } = descriptor;
    const { impl: mcpLoader, eagerImpl: mcpBody, ...twinMetadata } = twin;
    expect(twinMetadata).toEqual(metadata);
    for (const ordered of [[descriptor, twin], [twin, descriptor]]) {
      const commands = new CommandRegistry(); ordered.forEach(d => commands.register(d));
      expect(commands.get(descriptor.id)!.mcp).toEqual(descriptor.mcp);
      const { impl, eagerImpl, ...registeredMetadata } = commands.get(descriptor.id)!;
      expect(registeredMetadata).toEqual(metadata);
      expect(commandClassOf(commands.get(descriptor.id)!)).toBe('edit');
    }
  }
  expect(feature.find(d => d.id === 'ik.target.reorder')!.mcp!.params.slice(0, 2).map(p => p.type)).toEqual(['integer', 'integer']);
  expect(feature.find(d => d.id === 'ik.target.solve')!.mcp!.params[1].type).toBe('integer');
});
