// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVDrive } from '../src/core/engine/rv-drive';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import { axisOwner, claimAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { USER_PAUSE_REASON } from '../src/core/engine/rv-constants';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import { editorOwnerOf, pointEditorDocument, validatePointEditors } from '../src/core/engine/rv-robot-point-editor';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { setCommandStepHooks } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { setAiClicks } from '../src/core/hmi/ai-click-choreography-store';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer, dataUrlOf, referenceNode, type Booted } from './helpers/nested-placement-fixture';
import { group, withComponent } from './fixtures/bake-fixture';
import { debugDriveCommand, driveCommandBridge, driveCommandFixture } from './helpers/drive-command-fixture';

let booted: Booted | null = null;
let edit: IKTargetEditPlugin | null = null;
// The point editor edits only through the lazy robot tools (plan-2459 1a); load them like the other point-editor tests.
const refusalBefore = pointEditorDocument.refusal;
beforeAll(() => ensureSimCommandsRegistered());
beforeEach(() => setAiClicks(false));
afterEach(() => {
  edit?.dispose(); edit = null;
  booted?.h.dispose(); booted = null;
  robotTools.current = undefined; pointEditorDocument.refusal = refusalBefore;
  releaseAllAxes(); setCommandStepHooks(null); commandRegistry.attachViewer(undefined);
  setAiClicks(true); vi.restoreAllMocks();
});

/** Place actual GLB robot bytes, with a runnable path, through the real loader/instancer. */
async function placedRobot() {
  const tree = addressedRobotTree();
  const robotNode = tree.children[0];
  Object.assign(robotNode.userData.realvirtual.RobotIK, { a1: 0, a2: 0, b: 0, c1: .1, c2: .2, c3: .1, c4: .1 });
  tree.traverse(node => {
    if (node.userData.realvirtual?.Drive) Object.assign(node.userData.realvirtual.Drive, { TargetSpeed: 30, UseAcceleration: false });
  });
  const pathNode = robotNode.getObjectByName('ExistingPath')!;
  const target = withComponent(group('Target'), 'IKTarget', { AxisPos: [60, 0, 0, 0, 0, 0] });
  setNodeId(target, 'jog-test-target'); pathNode.add(target);
  pathNode.userData.realvirtual.IKPath.Path = [{ type: 'ComponentReference', address: '#jog-test-target', componentType: 'IKTarget' }];
  const asset = dataUrlOf(await exportAssetGlb(tree, tree.name));
  const document = group('Cell');
  document.add(referenceNode('RobotOne', 'robot-one', asset, true, [0, 0, 0], 'cat:jog-test-robot'));
  const independentNode = withComponent(group('IndependentAxis'), 'Drive', {
    Direction: 'RotationZ', TargetSpeed: 30, UseAcceleration: false,
  });
  setNodeId(independentNode, 'jog-test-independent-axis'); document.add(independentNode);
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  await viewer.loadModel('jog-axis-owner.glb', { data: await objectToGlb(document) });
  await viewer.whenSceneReady();
  // Keep scheduling deterministic while the runtime is running: only the test's explicit steps advance it.
  viewer.loop.stop();
  // Release the fixture's own hold, then resume through the same command as the Play button.
  // Time remains manual: driveCommandBridge uses withDriveSteps while a jog awaits motion.
  viewer.setSimulationPaused('nested-fixture', false);
  expect(await commandRegistry.execute('sim.playPause', { paused: false }, { viewer, origin: 'ui' }))
    .toMatchObject({ ok: true });
  expect(viewer.runtime.isAttached).toBe(true);
  expect(viewer.isSimulationPaused).toBe(false);
  const registry = viewer.registry!;
  const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
  const drive = robot.getAxisDrives()[0];
  const path = registry.getAll<RVIKPath>('IKPath')[0].instance;
  expect(drive).toBeDefined(); expect(drive.node.name).toBe('A1');
  // No scene store here, so the real document gate would refuse every edit; axis ownership is what this test covers.
  activateRobotTools(viewer); pointEditorDocument.refusal = () => undefined;
  edit = new IKTargetEditPlugin(); edit.init(viewer);
  viewer.selectionManager.clear();
  const independent = registry.getAll<RVDrive>('Drive').find(entry => entry.instance.node.name === 'IndependentAxis')!.instance;
  return { viewer, robot, drive, path, independent, drivePath: registry.getPathForNode(drive.node)! };
}

describe('drive Jog/Stop axis ownership (plan-2317 F-A)', () => {
  it.each([true, false])('paused simulation refuses jog with the exact UI/MCP reason and no armed motion (forward=%s)', async forward => {
    const f = await placedRobot();
    f.viewer.setSimulationPaused(USER_PAUSE_REASON, true);
    const reason = 'Simulation is paused - resume it before jogging';
    const args = { name: f.drivePath, forward };
    const before = [f.drive.currentPosition, f.drive.jogForward, f.drive.jogBackward];
    expect(commandRegistry.enabled('drive.jog', args, f.viewer)).toEqual({ reason });
    expect(await commandRegistry.execute('drive.jog', args, { viewer: f.viewer, origin: 'ui' }))
      .toMatchObject({ ok: false, kind: 'disabled', reason });
    expect(await driveCommandBridge(f.viewer)('drive.jog', args))
      .toMatchObject({ ok: false, kind: 'disabled', error: reason });
    expect([f.drive.currentPosition, f.drive.jogForward, f.drive.jogBackward]).toEqual(before);
    expect(axisOwner(f.drive)).toBeNull();
    expect(await commandRegistry.execute('sim.playPause', { paused: false }, { viewer: f.viewer, origin: 'ui' }))
      .toMatchObject({ ok: true });
    f.drive.update(1 / 60); f.drive.update(1 / 60);
    expect([f.drive.currentPosition, f.drive.jogForward, f.drive.jogBackward]).toEqual(before);
  }, 120_000);

  // LOP #588: written before the production fix; a path participates without claiming its axes.
  it.each([
    { selected: false, ending: 'cancel' }, { selected: true, ending: 'cancel' },
    { selected: false, ending: 'finish' }, { selected: true, ending: 'finish' },
  ])('running path refuses Jog/Stop in UI/MCP (selected=$selected, ending=$ending)', async ({ selected, ending }) => {
    const f = await placedRobot();
    const axes = f.robot.getAxisDrives();
    f.path.startPath();
    if (selected) f.viewer.selectionManager.select(f.drivePath);
    expect(f.path.PathIsActive).toBe(true); expect(f.drive.isRunning).toBe(true);
    expect(f.path.getLiveState().OwnershipPaused).toBe(false);
    expect(axes.every(axis => axisOwner(axis) === null)).toBe(true);
    const selection = f.viewer.selectionManager.getSnapshot().selectedPaths.slice();
    const positions = axes.map(axis => axis.currentPosition);
    const targets = axes.map(axis => axis.targetPosition);
    const poses = axes.map(axis => [...axis.node.position.toArray(), ...axis.node.quaternion.toArray()]);
    const flags = axes.map(axis => [axis.jogForward, axis.jogBackward, axis.isRunning]);
    const pathState = [f.path.PathIsActive, f.path.PathIsFinished, f.path.NumTarget, f.path.WaitForSignal];
    const currentTarget = f.path.CurrentTarget;
    const stops = axes.map(axis => vi.spyOn(axis, 'stop'));
    const cancel = vi.spyOn(f.path, 'cancel');
    const reason = `IKPath '${f.path.node.name}' is running`;
    const call = driveCommandBridge(f.viewer);
    for (const [command, args] of [
      ['drive.jog', { name: f.drivePath, forward: true }],
      ['drive.jog', { name: f.drivePath, forward: false }],
      ['drive.stop', { name: f.drivePath }],
    ] as const) {
      // This is the red-first assertion: without the fix enabled returns true (axisOwner is null).
      expect(commandRegistry.enabled(command, args, f.viewer)).toEqual({ reason });
      expect(await commandRegistry.execute(command, args, { viewer: f.viewer, origin: 'ui' }))
        .toMatchObject({ ok: false, kind: 'disabled', reason });
      expect(await call(command, args)).toMatchObject({ ok: false, kind: 'disabled', error: reason });
    }
    // A different drive in the same loaded scene remains usable while this path is active.
    expect(commandRegistry.enabled('drive.jog', { name: 'IndependentAxis' }, f.viewer)).toBe(true);
    expect(await call('drive.jog', { name: 'IndependentAxis' })).toMatchObject({ ok: true });
    f.independent.update(1 / 60); f.independent.update(1 / 60);
    expect(f.independent.currentPosition).toBeGreaterThan(0);
    expect(await call('drive.stop', { name: 'IndependentAxis' })).toMatchObject({ ok: true });
    expect(axisOwner(f.independent)).toBeNull();
    axes.forEach((axis, i) => {
      expect(axis.currentPosition).toBe(positions[i]); expect(axis.targetPosition).toBe(targets[i]);
      expect([...axis.node.position.toArray(), ...axis.node.quaternion.toArray()]).toEqual(poses[i]);
      expect([axis.jogForward, axis.jogBackward, axis.isRunning]).toEqual(flags[i]);
      expect(axisOwner(axis)).toBeNull(); expect(stops[i]).not.toHaveBeenCalled();
    });
    expect([f.path.PathIsActive, f.path.PathIsFinished, f.path.NumTarget, f.path.WaitForSignal]).toEqual(pathState);
    expect(f.path.CurrentTarget === currentTarget).toBe(true);
    expect(f.path.getLiveState().OwnershipPaused).toBe(false); expect(cancel).not.toHaveBeenCalled();
    expect(f.viewer.selectionManager.getSnapshot().selectedPaths).toEqual(selection);
    const step = () => { f.path.fixedUpdate(1 / 60); for (const axis of axes) axis.update(1 / 60); };
    step(); step();
    expect(f.drive.currentPosition).toBeGreaterThan(positions[0]);
    expect(f.path.PathIsActive).toBe(true);
    if (ending === 'cancel') f.path.cancel();
    else {
      for (let i = 0; i < 600 && f.path.PathIsActive; i++) step();
      expect(f.path.PathIsFinished).toBe(true);
    }
    expect(f.path.PathIsActive).toBe(false);
    validatePointEditors(); edit!.onRender();
    if (selected) {
      const owner = editorOwnerOf(f.robot);
      expect(owner !== undefined && axisOwner(f.drive) === owner).toBe(true);
      const hint = "Axis 'A1' is held by IK target editing - deselect the robot to jog";
      expect(commandRegistry.enabled('drive.jog', { name: f.drivePath }, f.viewer)).toEqual({ reason: hint });
      expect(await call('drive.jog', { name: f.drivePath })).toMatchObject({ ok: false, kind: 'disabled', error: hint });
      f.viewer.selectionManager.clear();
    }
    expect(axisOwner(f.drive)).toBeNull();
    expect(commandRegistry.enabled('drive.jog', { name: f.drivePath }, f.viewer)).toBe(true);
    expect(await call('drive.jog', { name: f.drivePath })).toMatchObject({ ok: true, value: { jogForward: true } });
  }, 120_000);

  it.each(['drive.jog', 'drive.stop'])('%s refuses a selected robot with the same UI/MCP reason and no mutation', async command => {
    const f = await placedRobot();
    f.viewer.selectionManager.select(f.drivePath);
    // Since plan-2459 1a each robot's point-editor session owns its axes (not the plugin); compare identity only, so a failure never serializes the objects.
    const owner = editorOwnerOf(f.robot);
    expect(owner !== undefined && axisOwner(f.drive) === owner).toBe(true);
    const before = { position: f.drive.currentPosition, forward: f.drive.jogForward, backward: f.drive.jogBackward };
    const stop = vi.spyOn(f.drive, 'stop');
    const reason = "Axis 'A1' is held by IK target editing - deselect the robot to jog";
    expect(commandRegistry.enabled(command, { name: 'A1' }, f.viewer)).toEqual({ reason });
    expect(await commandRegistry.execute(command, { name: 'A1' }, { viewer: f.viewer, origin: 'ui' }))
      .toMatchObject({ ok: false, kind: 'disabled', reason });
    expect(await driveCommandBridge(f.viewer)(command, { name: 'A1' }))
      .toMatchObject({ ok: false, kind: 'disabled', error: reason });
    f.drive.update(1 / 60); f.drive.update(1 / 60);
    expect(f.drive.currentPosition).toBe(before.position);
    expect(f.drive.jogForward).toBe(before.forward); expect(f.drive.jogBackward).toBe(before.backward);
    expect(stop).not.toHaveBeenCalled();
    expect(axisOwner(f.drive) === owner).toBe(true);
  }, 120_000);

  it('full web_execute choreography keeps an empty selection, creates no claim and jogs; stop succeeds too', async () => {
    const f = await placedRobot();
    expect(f.viewer.selectionManager.getSnapshot().selectedPaths).toEqual([]);
    const select = vi.spyOn(f.viewer.selectionManager, 'selectPaths');
    const call = driveCommandBridge(f.viewer);
    expect(await call('drive.jog', { name: 'A1' })).toMatchObject({ ok: true, value: { jogForward: true } });
    expect(select).not.toHaveBeenCalled();
    expect(f.viewer.selectionManager.getSnapshot().selectedPaths).toEqual([]);
    expect(axisOwner(f.drive)).toBeNull();
    f.drive.update(1 / 60); f.drive.update(1 / 60);
    expect(f.drive.currentPosition).toBeGreaterThan(0);
    expect(await call('drive.stop', { name: 'A1' })).toMatchObject({ ok: true, value: { stopped: true } });
    expect(f.drive.jogForward).toBe(false); expect(f.drive.jogBackward).toBe(false);
    expect(select).not.toHaveBeenCalled();
  }, 120_000);

  // plan-2459 2.8 E (gated; orchestrator decision 25.11.): a running path keeps its axes, the point editor waits.
  it('selecting keeps a running path running, locks the point editor with the path reason, and the editor takes the axes after Stop', async () => {
    const f = await placedRobot();
    const hint = "Axis 'A1' is held by IK target editing - deselect the robot to jog";
    const pathReason = `IKPath '${f.path.node.name}' is running`;
    f.path.startPath();
    expect(f.path.PathIsActive).toBe(true); expect(f.drive.isRunning).toBe(true);
    f.viewer.selectionManager.select(f.drivePath);
    // The path is not paused and no editor session holds the axes; the editor reports the path as the reason.
    expect(f.path.getLiveState().OwnershipPaused).toBe(false);
    expect(f.path.PathIsActive).toBe(true); expect(f.drive.isRunning).toBe(true);
    expect(axisOwner(f.drive) === null).toBe(true);
    expect(robotTools.current!.refusal(f.robot, edit!)).toBe(pathReason);
    // Stop: the path ends, the next validation tick lets the editor resume and its render pass re-claims the axes.
    f.path.cancel();
    expect(f.path.PathIsActive).toBe(false);
    validatePointEditors(); edit!.onRender();
    const owner = editorOwnerOf(f.robot);
    expect(owner !== undefined && axisOwner(f.drive) === owner).toBe(true);
    expect(commandRegistry.enabled('drive.jog', { name: 'A1' }, f.viewer)).toEqual({ reason: hint });
    f.viewer.selectionManager.clear();
    expect(axisOwner(f.drive) === null).toBe(true);
    expect(commandRegistry.enabled('drive.jog', { name: 'A1' }, f.viewer)).toBe(true);
  }, 120_000);

  it.each(['jogDrive', 'stopDrive'])('debug %s reports the registry refusal and mutates no flags', async cmd => {
    const f = driveCommandFixture();
    claimAxes(f.drives, { id: 'ik-target-edit' });
    // Snapshot after claiming: claimAxes itself legitimately stops an axis.
    const stop = vi.spyOn(f.drives[0], 'stop');
    const result = await debugDriveCommand(f.viewer, cmd, 'A1');
    expect(result).toMatchObject({ success: false,
      error: { reason: "Axis 'A1' is held by IK target editing - deselect the robot to jog" } });
    expect(f.drives[0].jogForward).toBe(false); expect(f.drives[0].jogBackward).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it.each(['path controller', 7, Symbol('policy controller'), { name: 'Motion controller' }])('reports a readable owner for %s', async owner => {
    const f = driveCommandFixture();
    claimAxes(f.drives as RVDrive[], owner);
    const expected = typeof owner === 'object' ? owner.name : typeof owner === 'symbol' ? owner.description : String(owner);
    expect(commandRegistry.enabled('drive.jog', { name: 'A1' }, f.viewer))
      .toEqual({ reason: `Axis 'A1' is held by ${expected}` });
  });
});
