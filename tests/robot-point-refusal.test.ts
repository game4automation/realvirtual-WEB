// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { pointCommandRefusal } from '../src/core/hmi/robot-point-refusal';
import { pointTeach } from '../src/core/hmi/robot-point-commands';
import { robotQuickCommands } from '../src/core/hmi/robot-quick-commands';
import { ikTargetSolve } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { robotQuickDescriptors } from '../src/core/hmi/robot-command-descriptors';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotJogCommand } from '../src/core/hmi/robot-jog-command';
import { robotJogOf } from '../src/core/engine/rv-robot-jog';
import { robotMotionBusy, startRobotPath, resetRobotPath } from '../src/core/engine/rv-robot-point-editor';
import { axisOwner, claimAxes, releaseAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { invalidateRobotAuthority } from '../src/core/engine/rv-robot-motion-authority';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import type { MotionGroupPort } from '../src/core/engine/rv-robot-tools-types';

vi.mock('../src/core/engine/rv-axis-ownership', { spy: true });
vi.mock('../src/core/engine/rv-transform-gizmo', () => ({ TransformGizmo: class {
  space = 'world'; isDragging = false; attach() {} detach() {} update() {} dispose() {}
} }));
const cleanup: Array<() => void> = [];
afterEach(() => {
  stopAllRobotManualMotions(); cleanup.splice(0).reverse().forEach(fn => fn()); releaseAllAxes();
  setActiveEditTarget(null); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  invalidateRobotAuthority(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
function fixture() {
  const r = robotEditorRig(); cleanup.push(r.dispose);
  Object.assign(r.viewer, { currentModelRoot: r.scene, runtime: { isAttached: true }, isSimulationPaused: false,
    markRenderDirty() {}, markShadowsDirty() {} });
  const { robot, target, path, drives } = r.robots[0];
  const robotPath = r.registry.getPathForNode(robot.node)!, targetPath = r.registry.getPathForNode(target.node)!;
  const ctx = { viewer: r.viewer } as CommandContext;
  return { ...r, robot, target, path, drives, robotPath, targetPath, ctx };
}
describe('point authority from actual motion state', () => {
  it.each(['path', 'jog', 'live', 'foreign', 'group', 'chain'] as const)(
    '%s refuses goTo and Teach but allows solve to store ghost angles without claims or drive writes', async kind => {
      const r = fixture();
      const commands = new CommandRegistry();
      for (const descriptor of [...robotPathCommandDescriptors(), ...robotQuickDescriptors()]) commands.register(descriptor);
      await commands.preload(['ik.target.teach', 'ik.target.solve', 'ik.robot.goTo']);
      if (kind === 'path') { r.path.startPath(); r.path.fixedUpdate(.01); expect(r.path.PathIsActive).toBe(true); }
      if (kind === 'jog') { await robotJogCommand.run(r.ctx, { robotPath: r.robotPath, on: true }); expect(robotJogOf(r.robot)).toBeDefined(); }
      if (kind === 'live') r.drives[0].liveControlled = true;
      if (kind === 'foreign') claimAxes(r.drives, { label: 'foreign', name: 'another controller' });
      if (kind === 'group') {
        const previous = robotTools.group;
        robotTools.group = { ownerOf: () => ({ runtimeKey: 'PLC group' }) } as unknown as MotionGroupPort;
        cleanup.push(() => { robotTools.group = previous; });
      }
      if (kind === 'chain') { r.path.LoopPath = true; expect(startRobotPath(r.path)).toBeUndefined(); cleanup.push(() => resetRobotPath(r.path)); }
      const busy = robotMotionBusy(r.robot)!;
      expect(busy.kind).toBe(kind);
      const before = JSON.stringify(r.target.node.userData.realvirtual), pose = r.target.node.matrix.toArray();
      const axes = r.drives.map(d => d.currentPosition);
      const args = { targetPath: r.targetPath };
      expect(pointTeach.enabled(r.ctx, args)).toEqual({ reason: busy.reason });
      expect(robotQuickCommands.goTo.enabled(r.ctx, { ...args, robotPath: r.robotPath })).toEqual({ reason: busy.reason });
      await expect(pointTeach.run(r.ctx, args)).rejects.toThrow(busy.reason);
      await expect(robotQuickCommands.goTo.run(r.ctx, { ...args, robotPath: r.robotPath })).rejects.toThrow(busy.reason);
      for (const origin of ['ui', 'mcp'] as const) {
        for (const id of ['ik.target.teach', 'ik.robot.goTo']) {
          const input = { ...args, robotPath: r.robotPath };
          expect(commands.enabled(id, input, r.viewer)).toEqual({ reason: busy.reason });
          expect(await commands.execute(id, input, { viewer: r.viewer, origin }))
            .toEqual({ ok: false, kind: 'disabled', reason: busy.reason });
        }
      }
      expect(JSON.stringify(r.target.node.userData.realvirtual)).toBe(before);
      expect(r.target.node.matrix.toArray()).toEqual(pose);
      const owners = r.drives.map(axisOwner), ghostAngles = [370, -365, 373, -374, 375, -376];
      vi.spyOn(ikSolverRegistry, 'solveCobot').mockReturnValue([{ angles: ghostAngles, reachable: true }]);
      const claim = vi.mocked(claimAxes), licence = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
      claim.mockClear();
      const writes = r.drives.map(d => vi.spyOn(d, 'applyToNode'));
      expect(ikTargetSolve.enabled(r.ctx, args)).toBe(true);
      await expect(ikTargetSolve.run(r.ctx, args)).resolves.toMatchObject({ ok: true, reachable: true, applied: false });
      for (const origin of ['ui', 'mcp'] as const) {
        expect(commands.enabled('ik.target.solve', args, r.viewer)).toBe(true);
        expect(await commands.execute('ik.target.solve', args, { viewer: r.viewer, origin }))
          .toMatchObject({ ok: true, value: { reachable: true, applied: false } });
      }
      const nearest = [10, -5, 13, -14, 15, -16];
      expect(r.target.AxisPos).toEqual(nearest);
      expect(r.target.node.userData.realvirtual.IKTarget.AxisPos).toEqual(nearest);
      expect(r.target.node.matrix.toArray()).toEqual(pose);
      expect(r.drives.map(d => d.currentPosition)).toEqual(axes);
      expect(r.drives.map(axisOwner)).toEqual(owners);
      writes.forEach(write => expect(write).not.toHaveBeenCalled());
      // No axis ownership for a busy robot; the free-tier licence slot is still reserved (authoring).
      expect(claim).not.toHaveBeenCalled(); expect(licence).toHaveBeenCalled();
    });
  it('uses the real solution inspection for one solution, auto and index zero', () => {
    const r = fixture();
    for (const index of [undefined, 0]) expect(pointCommandRefusal(r.viewer, { targetPath: r.targetPath, need: 'solve', index })).toBeNull();
    for (const index of [-1, 1, .5]) expect(pointCommandRefusal(r.viewer, { targetPath: r.targetPath, need: 'solve', index })).toMatch(/range/);
  });
  it('keeps live, group and foreign authority ahead of an existing local jog session', async () => {
    const r = fixture();
    await robotJogCommand.run(r.ctx, { robotPath: r.robotPath, on: true });
    expect(robotMotionBusy(r.robot)?.kind).toBe('jog');
    r.drives[0].liveControlled = true;
    expect(robotMotionBusy(r.robot)?.kind).toBe('live');
    r.drives[0].liveControlled = false;
    const previous = robotTools.group;
    robotTools.group = { ownerOf: () => ({ runtimeKey: 'PLC group' }) } as unknown as MotionGroupPort;
    cleanup.push(() => { robotTools.group = previous; });
    expect(robotMotionBusy(r.robot)?.kind).toBe('group');
    robotTools.group = previous;
    // Retain local claims before a foreign claim in drive order. The manual
    // presence marker must not hide the other controller on the last axis.
    const local = axisOwner(r.drives[0])!;
    releaseAxes(local);
    claimAxes(r.drives.slice(0, -1), local);
    const foreign = { name: 'another controller' };
    claimAxes(r.drives.slice(-1), foreign);
    expect(robotMotionBusy(r.robot)?.kind).toBe('foreign');
    releaseAxes(foreign);
  });
  it('caches discovery until the target, limits or solver revision change', () => {
    const r = fixture(), solve = vi.spyOn(ikSolverRegistry, 'solveCobot');
    const args = { targetPath: r.targetPath, solutionIndex: 0 };
    expect(ikTargetSolve.enabled(r.ctx, args)).toBe(true);
    const calls = solve.mock.calls.length; expect(calls).toBeGreaterThan(0);
    for (let i = 0; i < 10; i++) expect(ikTargetSolve.enabled(r.ctx, args)).toBe(true);
    expect(solve).toHaveBeenCalledTimes(calls);
    r.target.node.position.x += .01; r.target.node.updateMatrixWorld(true);
    expect(ikTargetSolve.enabled(r.ctx, args)).toBe(true); expect(solve).toHaveBeenCalledTimes(calls + 1);
    r.drives[0].UseLimits = true; r.drives[0].LowerLimit = 100; r.drives[0].UpperLimit = 110;
    expect(ikTargetSolve.enabled(r.ctx, args)).not.toBe(true); expect(solve).toHaveBeenCalledTimes(calls + 2);
    Object.assign(r.robot.node.userData.realvirtual.RobotIK, { WristType: 'NonSpherical', a1: .25 });
    const revision = r.robot.kinematicsRevision;
    r.robot.reapplyConfig();
    expect(r.robot.kinematicsRevision).toBeGreaterThan(revision);
    expect(ikTargetSolve.enabled(r.ctx, args)).not.toBe(true); expect(solve).toHaveBeenCalledTimes(calls + 3);
    expect(ikTargetSolve.enabled(r.ctx, args)).not.toBe(true); expect(solve).toHaveBeenCalledTimes(calls + 3);
  });
});
