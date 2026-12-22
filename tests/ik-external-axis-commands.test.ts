// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Browser integration: the real loader, component lifecycle, editor ops and MCP command door.
 * create-test-viewer (used by bootRealLoaderViewer) needs DOM/WebGL, hence no .node suffix.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Object3D } from 'three';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroJobs, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { replayMacro } from '../src/plugins/mcp-bridge/rv-mcp-macro-replay';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { SET_EXTERNAL_AXIS as SET, CLEAR_EXTERNAL_AXIS as CLEAR } from '../src/plugins/mcp-bridge/rv-mcp-external-axis-commands';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer, dataUrlOf, referenceNode, type Booted } from './helpers/nested-placement-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { executeValue } from './helpers/execute-value';
import { group, withComponent } from './fixtures/bake-fixture';

let booted: Booted | null = null;
let doc: AssetDocument | null = null;
afterEach(() => {
  macroRecorder._resetForTest(); macroJobs._resetForTest();
  setActiveAssetContext(null);
  doc?.dispose(); doc = null;
  booted?.h.dispose(); booted = null;
  resetProblemsForTests();
  vi.restoreAllMocks();
});

const ref = (address: string) => ({ type: 'ComponentReference', componentType: 'RobotIK', address });
interface Options {
  carried?: boolean; linked?: boolean; duplicate?: boolean; baked?: boolean;
  direction?: string; placedRobot?: boolean; placedDrive?: boolean;
}

async function load(o: Options = {}) {
  ensureIkCommandsRegistered();
  const tree = addressedRobotTree();
  tree.name = 'Cell';
  const robot = tree.children[0];
  robot.position.set(0.3, 0.4, 0.5);
  robot.rotation.set(0.2, -0.3, 0.1);
  const rail = withComponent(group('Rail'), 'Drive', {
    Direction: o.direction ?? 'LinearX', UseLimits: true, LowerLimit: 0, UpperLimit: 3000,
  });
  setNodeId(rail, 'nid-rail');
  rail.position.set(1, 0.3, -0.5);
  rail.rotation.set(0.1, 0.6, -0.2);
  tree.add(rail);
  if (o.carried !== false) rail.add(robot);
  const otherRail = withComponent(group('OtherRail'), 'Drive', { Direction: 'LinearZ' });
  setNodeId(otherRail, 'nid-other-rail'); tree.add(otherRail);
  const otherRobot = withComponent(group('OtherRobot'), 'RobotIK', { Axis: [] });
  setNodeId(otherRobot, 'nid-other-robot'); tree.add(otherRobot);
  if (o.linked) withComponent(rail, 'ExternalAxis', { Robot: ref('#nid-addressed-robot'), Role: 'RobotBase' });
  if (o.duplicate) withComponent(otherRail, 'ExternalAxis', { Robot: ref('#nid-addressed-robot'), Role: 'RobotBase' });
  if (o.placedRobot) {
    robot.removeFromParent();
    const robotTree = addressedRobotTree();
    const placement = referenceNode('RobotPlacement', 'nid-placement', dataUrlOf(await exportAssetGlb(robotTree, robotTree.name)),
      true, [0, 0, 0], 'cat:rail-test-robot');
    (o.carried !== false ? rail : tree).add(placement);
  }
  if (o.placedDrive) {
    rail.removeFromParent();
    tree.add(referenceNode('RailPlacement', 'nid-rail-placement', dataUrlOf(await exportAssetGlb(
      group('RailAsset').add(rail), 'RailAsset')), true, [0, 0, 0], 'cat:rail-test-drive'));
  }
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  await viewer.loadModel('rail-commands.glb', { data: await exportAssetGlb(tree, tree.name), preserveHierarchy: !o.baked });
  await viewer.whenSceneReady();
  vi.spyOn(viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
  doc = scratchAssetDocument(viewer, 'Rail commands');
  setActiveAssetContext({ viewer, doc });
  const registry = viewer.registry!;
  const robotAddress = o.placedRobot ? 'nid-placement#nid-addressed-robot'
    : o.placedDrive && o.carried !== false ? 'nid-rail-placement#nid-addressed-robot' : '#nid-addressed-robot';
  const driveAddress = o.placedDrive ? 'nid-rail-placement#nid-rail' : '#nid-rail';
  const nodeAt = (address: string) => {
    const [occ, id] = address.split('#');
    return registry.getNodeByAddress(id, occ)!;
  };
  const robotNode = nodeAt(robotAddress);
  const driveNode = nodeAt(driveAddress);
  const path = (node: Object3D) => registry.getPathForNode(node)!;
  const run = async (command: string, args: Record<string, unknown>) => JSON.parse(await executeValue(viewer, command, args));
  return { viewer, registry, robot: robotNode, drive: driveNode, robotAddress, driveAddress, path, run, doc };
}

/** Compare authored state and the complete history, not just the command's result. */
function snapshot(e: Awaited<ReturnType<typeof load>>) {
  const nodes: unknown[] = [];
  e.viewer.currentModelRoot!.traverse(node => nodes.push({ path: e.path(node), parent: node.parent?.uuid,
    position: node.position.toArray(), rotation: node.quaternion.toArray(), scale: node.scale.toArray(),
    extras: JSON.parse(JSON.stringify(node.userData.realvirtual ?? {})) }));
  return { nodes, history: e.doc.document.captureHistory() };
}

async function refused(e: Awaited<ReturnType<typeof load>>, code: string, args: Record<string, unknown>, command = SET) {
  const before = snapshot(e);
  const result = await e.run(command, args);
  expect(result).toMatchObject({ code, error: expect.stringContaining(code) });
  expect(snapshot(e)).toEqual(before);
  return result;
}

describe('external axis commands through web_execute', () => {
  it.each([SET, CLEAR])('keeps parallel %s calls on different robots as separate undo steps', async command => {
    // Mutations: remove enqueueDocumentEdit around setImpl / clearImpl. Overlapping
    // withTransaction calls then share the document depth and merge into one undo step.
    const e = await load({ carried: false });
    const otherDrive = e.registry.getNodeByAddress('nid-other-rail')!;
    const otherRobot = e.registry.getNodeByAddress('nid-other-robot')!;
    const first = { robot: e.robotAddress, drive: e.driveAddress, mount: true };
    const second = { robot: '#nid-other-robot', drive: '#nid-other-rail', mount: true };
    await e.viewer.features.ensure('external-axis', `command:${command}`);
    if (command === CLEAR) {
      expect(await e.run(SET, first)).toMatchObject({ ok: true });
      expect(await e.run(SET, second)).toMatchObject({ ok: true });
    }
    const before = e.doc.document.ops.length;
    const parents = [e.robot.parent, otherRobot.parent];
    const results = await Promise.all([e.run(command, first), e.run(command, second)]);
    expect(results).toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true })]);
    expect(e.doc.document.ops).toHaveLength(before + 2);
    await e.doc.undo();
    if (command === SET) {
      expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref(e.robotAddress));
      expect(otherDrive.userData.realvirtual.ExternalAxis).toBeUndefined();
      expect(e.robot.parent).toBe(e.drive);
      expect(otherRobot.parent).toBe(parents[1]);
    } else {
      expect(e.drive.userData.realvirtual.ExternalAxis).toBeUndefined();
      expect(otherDrive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref('#nid-other-robot'));
      expect([e.robot.parent, otherRobot.parent]).toEqual(parents);
    }
    expect(e.doc.document.ops).toHaveLength(before + 1);
  });

  it('revalidates a competing assignment after the preceding queued set has committed', async () => {
    // Mutation: move setPlan outside enqueueDocumentEdit. Both callers then accept
    // the same unassigned robot and the second writes an invalid second rail.
    const e = await load({ carried: false });
    await e.viewer.features.ensure('external-axis', `command:${SET}`);
    const results = await Promise.all([
      e.run(SET, { robot: e.robotAddress, drive: e.driveAddress, mount: true }),
      e.run(SET, { robot: e.robotAddress, drive: '#nid-other-rail', mount: true }),
    ]);
    expect(results[0]).toMatchObject({ ok: true });
    expect(results[1]).toMatchObject({ code: 'robot-already-has-external-axis' });
    expect(e.doc.document.ops).toHaveLength(1);
    expect(e.robot.parent).toBe(e.drive);
    expect(e.registry.getNodeByAddress('nid-other-rail')!.userData.realvirtual.ExternalAxis).toBeUndefined();
  });

  it('adds an addressed component, ensures its feature, updates state, and undo/redo rebuild the live link', async () => {
    const e = await load();
    const ensure = vi.spyOn(e.viewer.features, 'ensure');
    expect(e.doc.document.ops).toHaveLength(0);
    expect(await e.run(SET, { robot: e.path(e.robot), drive: e.path(e.drive) }))
      .toMatchObject({ ok: true, robot: e.path(e.robot), drive: e.path(e.drive), mounted: false });
    expect(ensure).toHaveBeenCalledWith('external-axis', `command:${SET}`);
    expect(e.drive.userData.realvirtual.ExternalAxis).toEqual({ Robot: ref(e.robotAddress), Role: 'RobotBase' });
    expect(e.doc.document.ops).toHaveLength(1);
    const robot = e.registry.componentOn<RVRobotIK>(e.robot, 'RobotIK')!;
    expect(externalAxisOf(robot)?.drive.node).toBe(e.drive);
    expect(await commandRegistry.execute('ik.robot.state', { path: e.path(e.robot) }, { viewer: e.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: true, value: { externalAxis: { drive: e.path(e.drive), positionMm: 0, role: 'RobotBase' } } });
    await e.doc.undo();
    expect(e.drive.userData.realvirtual.ExternalAxis).toBeUndefined();
    expect(externalAxisOf(robot)).toBeNull();
    expect(e.doc.document.canUndo()).toBe(false);
    await e.doc.redo();
    expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref(e.robotAddress));
    expect(externalAxisOf(robot)?.drive.node).toBe(e.drive);
  });

  it('updates an existing assignment as one step and restores its old reference on undo', async () => {
    const e = await load({ linked: true });
    // Use an existing loaded RobotIK for the update, moved by the same editor operation first.
    const other = e.registry.getNodeByAddress('nid-other-robot')!;
    await e.doc.reparentNodesDetailed([e.path(other)], e.path(e.drive));
    const before = e.doc.document.ops.length;
    expect(await e.run(SET, { drive: e.driveAddress, robot: '#nid-other-robot' })).toMatchObject({ ok: true });
    expect(e.doc.document.ops).toHaveLength(before + 1);
    expect(Object.keys(e.drive.userData.realvirtual).filter(k => k.startsWith('ExternalAxis'))).toEqual(['ExternalAxis']);
    expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref('#nid-other-robot'));
    await e.doc.undo();
    expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref(e.robotAddress));
  });

  it('refuses a missing robot or a node without RobotIK without any edits', async () => {
    const e = await load();
    await refused(e, 'target-not-found', { robot: 'missing', drive: e.driveAddress });
    await refused(e, 'target-not-found', { robot: e.driveAddress, drive: e.driveAddress });
  });

  it.each(['RotationX', 'RotationY', 'RotationZ', 'Virtual'])('refuses %s as a rail', async direction => {
    const e = await load({ direction });
    await refused(e, 'drive-not-linear', { robot: e.robotAddress, drive: e.driveAddress });
  });

  it('refuses an absent drive or a node without Drive', async () => {
    const e = await load();
    await refused(e, 'target-not-found', { robot: e.robotAddress, drive: 'missing' });
    await refused(e, 'target-not-found', { robot: e.robotAddress, drive: e.robotAddress });
  });

  it('refuses an uncarried robot with the mounting hint', async () => {
    const e = await load({ carried: false });
    const result = await refused(e, 'robot-not-carried', { robot: e.robotAddress, drive: e.driveAddress });
    expect(result.error).toContain('Mount the robot under the drive (mount: true, asset editor only) or move it there in the hierarchy');
  });

  it.each([false, true])('refuses a second drive even when the existing link is unusable (mount: %s)', async mount => {
    const e = await load({ duplicate: true, carried: !mount });
    await refused(e, 'robot-already-has-external-axis', { robot: e.robotAddress, drive: e.driveAddress, mount });
  });

  it('does not mount or record any edit when feature activation fails', async () => {
    const e = await load({ carried: false });
    const before = snapshot(e);
    vi.spyOn(e.viewer.features, 'ensure').mockRejectedValueOnce(new Error('feature load failed'));
    expect(await e.run(SET, { robot: e.robotAddress, drive: e.driveAddress, mount: true }))
      .toMatchObject({ error: expect.stringContaining('feature load failed') });
    expect(snapshot(e)).toEqual(before);
  });

  it('mounts through the editor operation, preserves world pose to 1e-6, and undoes/redoes both changes in one step', async () => {
    const e = await load({ carried: false });
    e.robot.updateWorldMatrix(true, false);
    const world = e.robot.matrixWorld.clone();
    const parent = e.robot.parent;
    const reparent = vi.spyOn(e.doc, 'reparentNodesDetailed');
    expect(await e.run(SET, { robot: e.robotAddress, drive: e.driveAddress, mount: true })).toMatchObject({ ok: true, mounted: true });
    expect(reparent).toHaveBeenCalledTimes(1);
    expect(e.robot.parent).toBe(e.drive);
    expect(e.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    e.robot.updateWorldMatrix(true, false);
    e.robot.matrixWorld.elements.forEach((value, i) => expect(Math.abs(value - world.elements[i])).toBeLessThan(1e-6));
    expect(e.doc.document.ops).toHaveLength(1);
    await e.doc.undo();
    expect(e.robot.parent).toBe(parent);
    expect(e.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(e.drive.userData.realvirtual.ExternalAxis).toBeUndefined();
    expect(e.doc.document.canUndo()).toBe(false);
    await e.doc.redo();
    expect(e.robot.parent).toBe(e.drive);
    expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref(e.robotAddress));
    e.robot.updateWorldMatrix(true, false);
    e.robot.matrixWorld.elements.forEach((value, i) => expect(Math.abs(value - world.elements[i])).toBeLessThan(1e-6));
  });

  it('refuses mounting a baked main document even with an editor context', async () => {
    const e = await load({ carried: false, baked: true });
    expect(e.viewer.lastLoadResult?.bakedAsset).toBeTruthy();
    await refused(e, 'mount-not-allowed', { robot: e.robotAddress, drive: e.driveAddress, mount: true });
  });

  it('assigns an owned rail to a carried robot inside a placement with a compound address', async () => {
    const e = await load({ placedRobot: true });
    expect(await e.run(SET, { robot: e.robotAddress, drive: e.driveAddress })).toMatchObject({ ok: true, mounted: false });
    expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref(e.robotAddress));
    expect(externalAxisOf(e.registry.componentOn<RVRobotIK>(e.robot, 'RobotIK'))?.drive.node).toBe(e.drive);
    await e.doc.undo();
    expect(e.drive.userData.realvirtual.ExternalAxis).toBeUndefined();
    await e.doc.redo();
    expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref(e.robotAddress));
  });

  it('can assign and remove on a baked document in HMI without reparenting', async () => {
    const e = await load({ baked: true });
    vi.spyOn(e.viewer.modes, 'activeMode', 'get').mockReturnValue('hmi');
    e.doc.document.setProjection('scene');
    const parent = e.robot.parent;
    const reparent = vi.spyOn(e.doc, 'reparentNodesDetailed');
    expect(await e.run(SET, { robot: e.robotAddress, drive: e.driveAddress })).toMatchObject({ ok: true, mounted: false });
    expect(e.robot.parent).toBe(parent);
    expect(reparent).not.toHaveBeenCalled();
    expect(await e.run(CLEAR, { drive: e.driveAddress })).toMatchObject({ ok: true });
    expect(e.robot.parent).toBe(parent);
    expect(e.doc.document.ops).toHaveLength(2);
  });

  it.each([{ placedRobot: true }, { placedDrive: true }])('refuses mounting placed content: %j', async placement => {
    const e = await load({ ...placement, carried: false });
    expect(e.robot).toBeTruthy(); expect(e.drive).toBeTruthy();
    await refused(e, 'mount-not-allowed', { robot: e.robotAddress, drive: e.driveAddress, mount: true });
  });

  it('refuses to (re)assign an ExternalAxis inside placed content, also when it already exists (node-identity 9)', async () => {
    for (const linked of [false, true]) {
      const e = await load({ placedDrive: true, linked });
      await refused(e, 'placed-content', { robot: e.robotAddress, drive: e.driveAddress });
      setActiveAssetContext(null);
      doc?.dispose(); doc = null;
      booted?.h.dispose(); booted = null;
    }
  });

  it.each(['hmi', 'viewer'])('refuses mounting in %s without an editor document', async mode => {
    const e = await load({ carried: false });
    vi.spyOn(e.viewer.modes, 'activeMode', 'get').mockReturnValue(mode);
    setActiveAssetContext(null);
    await refused(e, 'mount-not-allowed', { robot: e.robotAddress, drive: e.driveAddress, mount: true });
  });

  it('rejects cyclic mounting without history or hierarchy changes', async () => {
    const e = await load();
    const joint = e.registry.getNodeByAddress('nid-addressed-axis-1')!;
    // OtherRail is linear; moving it under the robot makes mounting cyclic.
    const rail = e.registry.getNodeByAddress('nid-other-rail')!;
    await e.doc.reparentNodesDetailed([e.path(rail)], e.path(joint));
    await refused(e, 'mount-not-allowed', { robot: e.robotAddress, drive: '#nid-other-rail', mount: true });
  });

  it.each(['drive', 'robot'])('clears by %s without moving anything; undo/redo restore/remove the link', async by => {
    const e = await load({ linked: true });
    const parent = e.robot.parent;
    expect(await e.run(CLEAR, { [by]: by === 'drive' ? e.driveAddress : e.robotAddress })).toMatchObject({ ok: true, mounted: false });
    expect(e.robot.parent).toBe(parent);
    expect(e.drive.userData.realvirtual.ExternalAxis).toBeUndefined();
    expect(e.doc.document.ops).toHaveLength(1);
    await e.doc.undo();
    expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref(e.robotAddress));
    await e.doc.redo();
    expect(e.robot.parent).toBe(parent);
    expect(e.drive.userData.realvirtual.ExternalAxis).toBeUndefined();
  });

  it('refuses contradictory clear targets, missing arguments, and absent assignments without side effects', async () => {
    const e = await load({ linked: true });
    await refused(e, 'external-axis-target-mismatch', { drive: e.driveAddress, robot: '#nid-other-robot' }, CLEAR);
    await refused(e, 'external-axis-target-required', {}, CLEAR);
    await refused(e, 'external-axis-not-found', { drive: '#nid-other-rail' }, CLEAR);
  });

  it('records resolved macro values and replays set/clear through the real command implementations', async () => {
    const e = await load({ carried: false });
    const macros = new McpMacroTools(() => e.viewer);
    expect(JSON.parse(await macros.webMacroRecordStart('rail'))).toMatchObject({ recording: 'rail' });
    expect(await e.run(SET, { robot: e.path(e.robot), drive: e.path(e.drive), mount: true })).toMatchObject({ ok: true });
    expect(await e.run(CLEAR, { robot: e.path(e.robot) })).toMatchObject({ ok: true });
    expect(JSON.parse(await macros.webMacroRecordStop())).toMatchObject({ steps: 2 });
    const lines = macroBookOf(e.doc.document).macros.get('rail')!.steps;
    expect(lines[0]).toMatchObject({ kind: 'command', command: SET,
      args: { robot: e.robotAddress, drive: e.driveAddress, mount: true }, result: { status: 'ok' } });
    expect(lines[1]).toMatchObject({ kind: 'command', command: CLEAR, args: { robot: e.robotAddress, drive: e.driveAddress } });
    await e.doc.undo(); await e.doc.undo();
    expect(e.robot.parent).not.toBe(e.drive);
    expect(await replayMacro(e.viewer, 'rail', { signal: new AbortController().signal })).toMatchObject({ ok: true });
    expect(e.robot.parent).toBe(e.drive);
    expect(e.drive.userData.realvirtual.ExternalAxis).toBeUndefined();
    expect(e.doc.document.ops).toHaveLength(2);
  });

  it('resolves omitted mount to false and exposes both commands as recorded edits', async () => {
    const e = await load();
    for (const command of [SET, CLEAR]) {
      const descriptor = commandRegistry.get(command)!;
      expect(descriptor).toMatchObject({ macro: true, readOnly: false });
      expect(commandClassOf(descriptor)).toBe('edit');
    }
    const prepared = await commandRegistry.prepare(SET, commandRegistry.captureContext(e.viewer), {
      robot: e.path(e.robot), drive: e.path(e.drive),
    }, e.viewer);
    expect(prepared).toMatchObject({ ok: true, args: { robot: e.robotAddress, drive: e.driveAddress, mount: false } });
  });
});

describe.runIf(__RV_HAS_PRIVATE__)('editor.reparent keeps external axis assignment explicit', () => {
  it('does not create an ExternalAxis when a robot is moved under a drive', async () => {
    const e = await load({ carried: false });
    ensureEditorCommandsRegistered();
    expect(await e.run('editor.reparent', { paths: e.path(e.robot), newParentPath: e.path(e.drive) })).toMatchObject({ ok: true });
    expect(e.robot.parent).toBe(e.drive);
    expect(e.drive.userData.realvirtual.ExternalAxis).toBeUndefined();
    expect(e.registry.getAll('ExternalAxis')).toHaveLength(0);
  });

  it('keeps the component and reports robot-not-carried when moving an ancestor away; undo restores the link', async () => {
    const e = await load({ linked: true });
    ensureEditorCommandsRegistered();
    const carrier = await e.doc.createEmptyNode(e.path(e.drive), 'RobotMount');
    await e.doc.reparentNodesDetailed([e.path(e.robot)], carrier);
    expect(await e.run('editor.reparent', { paths: carrier, newParentPath: e.path(e.viewer.currentModelRoot!) })).toMatchObject({ ok: true });
    expect(e.drive.userData.realvirtual.ExternalAxis.Robot).toEqual(ref(e.robotAddress));
    expect(getProblems().some(problem => problem.componentType === 'ExternalAxis' && problem.detail?.includes('robot-not-carried'))).toBe(true);
    await e.doc.undo();
    const robot = e.registry.componentOn<RVRobotIK>(e.robot, 'RobotIK')!;
    expect(externalAxisOf(robot)?.drive.node).toBe(e.drive);
    expect(getProblems().some(problem => problem.componentType === 'ExternalAxis' && problem.detail?.includes('robot-not-carried'))).toBe(false);
  });
});
