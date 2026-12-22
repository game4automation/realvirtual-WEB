// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Matrix4, Scene } from 'three';
import { SolutionPreviewController } from '../src/core/engine/rv-robot-solution-preview';
import { RVPoseGhost } from '../src/core/engine/rv-pose-ghost';
import { RVRobotGhost } from '../src/core/engine/rv-robot-ghost';
import { RobotSolutionMenuRuntime } from '../src/core/hmi/robot-solution-menu-runtime';
import { popoverContentRegistry, popoverStore } from '../src/core/hmi/popover-store';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { robotQuickDescriptors } from '../src/core/hmi/robot-command-descriptors';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotJogOf } from '../src/core/engine/rv-robot-jog';
import { stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
vi.mock('../src/core/engine/rv-transform-gizmo', () => ({ TransformGizmo: class {
  space = 'world'; isDragging = false; attach() {} detach() {} update() {} dispose() {}
} }));
const releases: Array<() => void> = [];
afterEach(() => { stopAllRobotManualMotions(); releases.splice(0).reverse().forEach(off => off());
  ikEditStore.clear(); releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture() {
  const r = robotEditorRig(); releases.push(r.dispose);
  const robot = r.robots[0].robot, created: RVRobotGhost[] = [], dirty = vi.fn();
  const create = vi.fn(() => { const ghost = new RVRobotGhost(r.scene); created.push(ghost); return ghost; });
  const controller = new SolutionPreviewController(robot, create, dirty); releases.push(() => controller.dispose());
  return { ...r, robot, created, create, controller, dirty };
}
describe('solution preview lifetime', () => {
  it('reuses one ghost, rejects an old row hide, follows the base per frame, and disposes clones', () => {
    const r = fixture(), angles = [10, 20, 30, 40, 50, 60];
    const before = JSON.stringify(r.robot.node.userData.realvirtual);
    const old = r.controller.show(angles), ghost = r.created[0];
    const hide = r.controller.show(angles.map(v => v + 1));
    old(); expect(ghost.state).toBe('reachable'); expect(r.create).toHaveBeenCalledOnce();
    r.robot.node.position.x += .25; r.scene.updateMatrixWorld(true); r.controller.frame();
    expect(ghost.root.matrixWorld.elements[12]).toBeCloseTo(r.robot.node.matrixWorld.elements[12]);
    expect(r.dirty).toHaveBeenCalled(); expect(JSON.stringify(r.robot.node.userData.realvirtual)).toBe(before);
    hide(); expect(ghost.state).toBe('hidden');
    r.controller.dispose(); expect(ghost.disposed).toBe(true); expect(ghost.root.parent).toBeNull();
    r.controller.show(angles); expect(r.create).toHaveBeenCalledOnce();
  });
  it('restores a point preview without reviving an explicitly ended preview', () => {
    const r = fixture(), prior = new RVRobotGhost(r.scene); releases.push(() => prior.dispose());
    prior.show(r.robot, [0, 0, 0, 0, 0, 0]);
    const hide = r.controller.show([20, 0, 0, 0, 0, 0]);
    expect(prior.root.visible).toBe(false); expect(prior.state).toBe('reachable');
    hide(); expect(prior.root.visible).toBe(true);
    r.controller.show([20, 0, 0, 0, 0, 0]); prior.hide(); r.controller.hide();
    expect(prior.state).toBe('hidden'); expect(prior.root.visible).toBe(false);
  });
  it('restores generic path point previews through the shared ghost slot', () => {
    const scene = new Scene(), source = new Group(); scene.add(source);
    const prior = new RVPoseGhost(scene), menu = new RVPoseGhost(scene);
    releases.push(() => prior.dispose(), () => menu.dispose());
    const poses = { links: () => [source], revision: () => 0, pose: (_i: number, out: Matrix4) => { out.identity(); return true; } };
    prior.showPoses(poses); const release = menu.takePriority(); menu.showPoses(poses);
    expect(prior.state).toBe('reachable'); expect(prior.root.visible).toBe(false);
    menu.hide(); release(); expect(prior.root.visible).toBe(true);
  });
  it('retains the real Jog preview index across multiple covered frames', async () => {
    const r = fixture(), commands = new CommandRegistry();
    Object.assign(r.viewer, { currentModelRoot: r.scene, runtime: { isAttached: true }, isSimulationPaused: false, markShadowsDirty() {} });
    for (const descriptor of robotQuickDescriptors()) commands.register(descriptor);
    const robotPath = r.registry.getPathForNode(r.robot.node)!;
    expect(await commands.execute('ik.robot.jog', { robotPath, on: true }, { viewer: r.viewer, origin: 'ui' })).toMatchObject({ ok: true });
    const jog = robotJogOf(r.robot)!;
    expect(jog.previewConfiguration(0)).not.toHaveProperty('reason'); expect(jog.previewedIndex).toBe(0);
    const hide = r.controller.show([20, 0, 0, 0, 0, 0]);
    jog.update(); jog.update(); r.controller.frame();
    expect(jog.previewedIndex).toBe(0);
    hide(); jog.update(); expect(jog.previewedIndex).toBe(0);
  });
  it.each(['onModelCleared', 'onDeactivate', 'dispose'] as const)('closes, unregisters and disposes at %s; reactivation registers again', hook => {
    const r = fixture(), runtime = r.viewer.getPlugin('robot-motion-runtime')!;
    const create = vi.spyOn(robotTools.current!, 'solutionGhost');
    robotTools.current!.previewPointSolution!(r.robot, [0, 0, 0, 0, 0, 0]);
    const ghost = create.mock.results[0].value as RVRobotGhost;
    popoverStore.show({ id: 'ik-solutions', anchor: 'toolbar' });
    if (hook === 'dispose') runtime.dispose!(); else runtime[hook]!(r.viewer);
    expect(ghost.disposed).toBe(true); expect(popoverStore.getSnapshot()).toBeNull();
    expect(popoverContentRegistry.get('ik-solutions')).toBeNull();
    if (hook === 'onModelCleared') runtime.onModelLoaded!({} as LoadResult, r.viewer);
    if (hook === 'onDeactivate') runtime.onActivate!(r.viewer);
    if (hook !== 'dispose') expect(popoverContentRegistry.get('ik-solutions')).not.toBeNull();
  });
  it('disposes and closes on removal even before another frame', () => {
    const r = fixture(), create = vi.spyOn(robotTools.current!, 'solutionGhost');
    robotTools.current!.previewPointSolution!(r.robot, [0, 0, 0, 0, 0, 0]);
    const ghost = create.mock.results[0].value as RVRobotGhost;
    popoverStore.show({ id: 'ik-solutions', anchor: 'toolbar' });
    robotTools.current!.removed(r.robot);
    expect(ghost.disposed).toBe(true); expect(popoverStore.getSnapshot()).toBeNull();
  });
  it('detects robot replacement in the frame hook and never recreates a stopped runtime', () => {
    const r = fixture(), runtime = new RobotSolutionMenuRuntime(r.viewer); runtime.start(); releases.push(() => runtime.stop());
    const create = vi.spyOn(robotTools.current!, 'solutionGhost'); runtime.show(r.robot, [0, 0, 0, 0, 0, 0]);
    const ghost = create.mock.results[0].value as RVRobotGhost;
    vi.spyOn(r.registry, 'getAll').mockReturnValue([]);
    runtime.frame(); expect(ghost.disposed).toBe(true);
    runtime.stop(); runtime.show(r.robot, [0, 0, 0, 0, 0, 0]); expect(create).toHaveBeenCalledOnce();
  });
});
