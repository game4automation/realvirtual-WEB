// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotQuickDescriptors, robotStopDescriptor } from '../src/core/hmi/robot-command-descriptors';
import { robotJogOf } from '../src/core/engine/rv-robot-jog';
import { stepRobotManualMotions, stopAllRobotManualMotions, robotManualMotionOf } from '../src/core/engine/rv-robot-manual-motion';
import { currentRobotToolWorld } from '../src/core/engine/rv-robot-tool-pose';
import { RVRobotGhost } from '../src/core/engine/rv-robot-ghost';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { axisOwner, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { getProblem } from '../src/core/hmi/problems-store';

vi.mock('../src/core/engine/rv-transform-gizmo', () => ({ TransformGizmo: class {
  space = 'world'; isDragging = false; attach() {} detach() {} update() {} dispose() {}
} }));
const dispose: Array<() => void> = [];
afterEach(() => {
  stopAllRobotManualMotions(); dispose.splice(0).reverse().forEach(f => f()); releaseAllAxes();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); setDriveSpeedOverride(1);
  setActiveEditTarget(null); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
async function fixture() {
  const r = robotEditorRig(); dispose.push(r.dispose);
  const { robot, drives } = r.robots[0];
  drives.forEach(d => { d.TargetSpeed = 20; });
  // Synthetic branches exercise listing/selection; the profile case below uses a physical planar pair.
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => [[0, 0, 0, 0, 0, 0], [20, -20, 0, 0, 0, 0], [90, -90, 0, 0, 0, 0]]
      .map(angles => ({ angles, reachable: true })) });
  Object.assign(r.viewer, { currentModelRoot: r.scene, runtime: { isAttached: true }, isSimulationPaused: false,
    markRenderDirty() {}, markShadowsDirty() {} });
  const commands = new CommandRegistry();
  for (const d of robotQuickDescriptors()) commands.register(d);
  commands.register(robotStopDescriptor());
  await commands.preload(['ik.robot.jog', 'ik.robot.goTo', 'ik.robot.stop', 'ik.robot.configurations',
    'ik.robot.previewConfiguration', 'ik.robot.switchConfiguration']);
  const robotPath = r.registry.getPathForNode(robot.node)!;
  const send = (verb: string, args: object = {}, origin: 'ui' | 'mcp' = 'mcp') =>
    commands.execute(`ik.robot.${verb}`, { robotPath, ...args }, { viewer: r.viewer, origin });
  return { ...r, robot, drives, commands, robotPath, send };
}

describe('Jog configuration enumeration, preview and motion', () => {
  it('enumerates a cold, limit-filtered set at the current TCP with n/m and no writes', async () => {
    const r = await fixture(); await r.send('jog', { on: true });
    Object.assign(r.drives[0], { UseLimits: true, LowerLimit: -30, UpperLimit: 30 });
    const before = r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite]);
    const result = await r.send('configurations');
    expect(result).toMatchObject({ ok: true, value: { solutionIndex: 0, solutionCount: 2, label: '1/2' } });
    expect(r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite])).toEqual(before);
  });
  it('previews through the existing ghost without writing drives; cancellation and Stop hide it', async () => {
    const r = await fixture(); await r.send('jog', { on: true });
    const show = vi.spyOn(RVRobotGhost.prototype, 'show'), hide = vi.spyOn(RVRobotGhost.prototype, 'hide');
    const before = r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite]);
    expect(await r.send('previewConfiguration', { solutionIndex: 1 }))
      .toMatchObject({ ok: true, value: { expected: robotJogOf(r.robot)!.configurations().expected } });
    expect(show).toHaveBeenCalledWith(r.robot, [20, -20, 0, 0, 0, 0], undefined, 'reachable');
    expect(r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite])).toEqual(before);
    await r.send('previewConfiguration'); expect(hide).toHaveBeenCalled();
    await r.send('previewConfiguration', { solutionIndex: 1 }); await r.send('stop');
    expect(r.scene.getObjectByName('__rvRobotGhost')).toBeUndefined();
  });
  it.each(['limits', 'order', 'angles'] as const)('refuses a stale query/preview token after %s change, with UI/MCP parity', async change => {
    const r = await fixture(); await r.send('jog', { on: true }); stepRobotManualMotions(0);
    const query = await r.send('configurations');
    expect(query).toMatchObject({ ok: true, value: { expected: expect.any(String), solutionCount: 3 } });
    const expected = (query as { value: { expected: string } }).value.expected;
    expect(await r.send('configurations')).toMatchObject({ ok: true, value: { expected } });
    expect(await r.send('previewConfiguration', { solutionIndex: 1, expected }, 'ui'))
      .toMatchObject({ ok: true, value: { previewed: true, expected } });
    if (change === 'limits') Object.assign(r.drives[0], { UseLimits: true, LowerLimit: 10, UpperLimit: 100 });
    else vi.spyOn(ikSolverRegistry, 'solveCobot').mockImplementation(() => (change === 'order'
      ? [[0, 0, 0, 0, 0, 0], [90, -90, 0, 0, 0, 0], [20, -20, 0, 0, 0, 0]]
      : [[0, 0, 0, 0, 0, 0], [25, -25, 0, 0, 0, 0], [90, -90, 0, 0, 0, 0]])
      .map(angles => ({ angles, reachable: true })));
    // Index 1 is still valid, but now commands different angles (including at equal solution count).
    const fresh = robotJogOf(r.robot)!.configurations();
    expect(fresh.solutions[1]).not.toEqual([20, -20, 0, 0, 0, 0]);
    expect(fresh.expected).not.toBe(expected);
    const before = r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite]);
    const refusal = { ok: false, reason: 'Configurations changed since the preview: query ik.robot.configurations again and pass its expected token to ik.robot.switchConfiguration' };
    for (const verb of ['previewConfiguration', 'switchConfiguration']) {
      const ui = await r.send(verb, { solutionIndex: 1, expected }, 'ui');
      expect(ui).toMatchObject(refusal);
      expect(await r.send(verb, { solutionIndex: 1, expected })).toEqual(ui);
    }
    expect(robotJogOf(r.robot)!.profileActive).toBe(false);
    expect(r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite])).toEqual(before);
    expect((await r.send('switchConfiguration', { solutionIndex: 1, expected: fresh.expected }, 'ui')).ok).toBe(true);
    stepRobotManualMotions(10);
    expect(r.drives.map(d => d.currentPosition)).toEqual(fresh.solutions[1]);
  });
  it.each(['previewConfiguration', 'switchConfiguration'] as const)('uses the bake-aware ghost factory for %s', async verb => {
    const r = await fixture(), bake = { revision: 0 };
    Object.assign(r.viewer, { bakeRegistry: bake });
    const factory = vi.spyOn(robotTools.current!, 'solutionGhost');
    await r.send('jog', { on: true });
    const expected = robotJogOf(r.robot)!.configurations().expected;
    expect((await r.send(verb, { solutionIndex: 1, expected })).ok).toBe(true);
    expect(factory).toHaveBeenCalledExactlyOnceWith(r.scene);
    const ghost = r.scene.getObjectByName('__rvRobotGhost')!, first = ghost.getObjectByName(r.drives[0].node.name);
    expect(first).toBeDefined();
    if (verb === 'switchConfiguration') stepRobotManualMotions(10);
    bake.revision++;
    const nextExpected = robotJogOf(r.robot)!.configurations().expected;
    expect((await r.send('previewConfiguration', { solutionIndex: 1, expected: nextExpected })).ok).toBe(true);
    expect(ghost.getObjectByName(r.drives[0].node.name)).not.toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
  });
  it.each(['previewConfiguration', 'switchConfiguration'] as const)('rechecks the snapshot after awaiting robot tools for %s', async verb => {
    const r = await fixture(); await r.send('jog', { on: true }); stepRobotManualMotions(0);
    const expected = robotJogOf(r.robot)!.configurations().expected;
    const before = r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite]);
    vi.spyOn(r.viewer.features, 'ensure').mockImplementationOnce(async () => {
      Object.assign(r.drives[0], { UseLimits: true, LowerLimit: 10, UpperLimit: 100 });
    });
    expect(await r.send(verb, { solutionIndex: 1, expected }, 'ui'))
      .toMatchObject({ ok: false, reason: 'Configurations changed since the preview: query ik.robot.configurations again and pass its expected token to ik.robot.switchConfiguration' });
    expect(robotJogOf(r.robot)!.profileActive).toBe(false);
    expect(r.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite])).toEqual(before);
    expect(r.scene.getObjectByName('__rvRobotGhost')).toBeUndefined();
  });
  it.each(['switch', 'Home'] as const)('names %s when a moving axis loses TargetSpeed during its profile', async motion => {
    const r = await fixture(); await r.send('jog', { on: true });
    if (motion === 'Home') r.drives[0].StartPosition = 20;
    const result = motion === 'Home' ? await r.send('goTo', { home: true })
      : await r.send('switchConfiguration', { solutionIndex: 1, expected: robotJogOf(r.robot)!.configurations().expected });
    expect(result.ok).toBe(true); stepRobotManualMotions(.25);
    const before = r.drives.map(d => d.currentPosition);
    r.drives[0].TargetSpeed = NaN; stepRobotManualMotions(.25);
    expect(r.drives.map(d => d.currentPosition)).toEqual(before);
    expect(getProblem(`robot-jog-speed:${r.robotPath}`)?.detail).toContain('configuration switch/Home');
    expect(getProblem(`robot-jog-speed:${r.robotPath}`)?.detail).not.toContain('limited Jog');
  });
  it.each(['ui', 'mcp'] as const)('profiles the switch synchronously, suspends gestures and resumes Jog (%s)', async origin => {
    const r = await fixture();
    // Equal-length planar links: mirror the elbow while preserving TCP position and orientation.
    const initial = [0, 60, -120, 60, 0, 0], destination = [0, -60, 120, -60, 0, 0];
    applyAnglesToDrives(r.robot, initial);
    Object.assign(r.drives[2], { UseLimits: true, LowerLimit: -180, UpperLimit: 180 });
    r.drives[1].TargetSpeed = 120; r.drives[2].TargetSpeed = 240; r.drives[3].TargetSpeed = 120;
    vi.spyOn(ikSolverRegistry, 'solveCobot').mockImplementation(() => [initial, destination, [90, -90, 0, 0, 0, 0]]
      .map(angles => ({ angles: [...angles], reachable: true })));
    await r.send('jog', { on: true, speedPercent: 50 });
    const session = robotJogOf(r.robot)!, tcp = currentRobotToolWorld(r.robot)!.clone();
    const raw = JSON.stringify(r.robot.node.userData);
    expect(r.commands.get('ik.robot.switchConfiguration')).toMatchObject({ toolClass: 'sim', macro: false });
    expect(r.commands.get('ik.robot.switchConfiguration')!.undoLabel).toBeUndefined();
    const expected = session.configurations().expected;
    expect((await r.send('switchConfiguration', { solutionIndex: 1, expected }, origin)).ok).toBe(true);
    stepRobotManualMotions(0); expect(r.drives.map(d => d.currentPosition)).toEqual(initial);
    expect(session.profileActive).toBe(true);
    session.target.position.x += 5; session.target.updateMatrixWorld(true); session.requestPose();
    // plan-2676 D5: the global factor (0.5) is more/fewer steps per frame - a step stays nominal.
    setDriveSpeedOverride(.5); stepRobotManualMotions(.5);
    expect(r.drives.map(d => d.currentPosition)).toEqual([0, 30, -60, 30, 0, 0]);
    expect(currentRobotToolWorld(r.robot)!.elements).not.toEqual(tcp.elements);
    stepRobotManualMotions(0); // no sim time, no motion
    expect(r.drives[1].currentPosition).toBe(30);
    setDriveSpeedOverride(1); stepRobotManualMotions(1.5);
    expect(r.drives.map(d => d.currentPosition)).toEqual(destination);
    currentRobotToolWorld(r.robot)!.elements.forEach((v, i) => expect(v).toBeCloseTo(tcp.elements[i], 8));
    expect(robotJogOf(r.robot)).toBe(session); expect(session.profileActive).toBe(false);
    session.target.matrixWorld.elements.forEach((v, i) => expect(v).toBeCloseTo(currentRobotToolWorld(r.robot)!.elements[i], 8));
    expect(JSON.stringify(r.robot.node.userData)).toBe(raw);
    expect(await r.send('configurations')).toMatchObject({ ok: true, value: { solutionIndex: 1, label: '2/3' } });
  });
  it('uses a finite 100% profile when Jog has no speed setting and permits invalid stationary channels', async () => {
    const r = await fixture(); await r.send('jog', { on: true }); r.drives[5].TargetSpeed = 0;
    expect((await r.send('switchConfiguration', { solutionIndex: 1 })).ok).toBe(true);
    stepRobotManualMotions(.25); expect(r.drives[0].currentPosition).toBe(5);
    stepRobotManualMotions(.75); expect(r.drives[0].currentPosition).toBe(20);
  });
  it.each(['ui', 'mcp'] as const)('completes stationary switch and Home immediately without a PRE tick (%s)', async origin => {
    const r = await fixture(); await r.send('jog', { on: true, speedPercent: 50 });
    const session = robotJogOf(r.robot)!, before = r.drives.map(d => d.currentPosition);
    const configurations = session.configurations();
    expect(configurations).toMatchObject({ solutionIndex: 0 });
    expect(configurations.solutions[0]).toEqual(before);
    r.drives.forEach(d => { d.TargetSpeed = NaN; });
    setDriveSpeedOverride(0);
    expect((await r.send('previewConfiguration', { solutionIndex: 1, expected: configurations.expected }, origin)).ok).toBe(true);
    expect(r.scene.getObjectByName('__rvRobotGhost')!.visible).toBe(true);
    expect((await r.send('switchConfiguration', { solutionIndex: 0, expected: configurations.expected }, origin)).ok).toBe(true);
    expect(session.profileActive).toBe(false);
    expect(r.scene.getObjectByName('__rvRobotGhost')!.visible).toBe(false);
    expect((await r.send('goTo', { home: true }, origin)).ok).toBe(true);
    expect(session.profileActive).toBe(false);
    stepRobotManualMotions(0);
    expect(session.profileActive).toBe(false);
    expect(r.drives.map(d => d.currentPosition)).toEqual(before);
    expect(robotJogOf(r.robot)).toBe(session);
    session.target.matrixWorld.elements.forEach((v, i) => expect(v).toBeCloseTo(currentRobotToolWorld(r.robot)!.elements[i], 8));
  });
  it.each(['no-jog', 'index', 'authority', 'speed', 'busy'] as const)('refuses %s with the same named reason for UI and MCP', async kind => {
    const r = await fixture(); if (kind !== 'no-jog') await r.send('jog', { on: true });
    if (kind === 'authority') r.drives[0].liveControlled = true;
    if (kind === 'speed') r.drives[0].TargetSpeed = NaN;
    if (kind === 'busy') await r.send('switchConfiguration', { solutionIndex: 1 });
    const args = { solutionIndex: kind === 'index' ? 99 : 1 };
    const before = r.drives.map(d => d.currentPosition);
    const ui = await r.send('switchConfiguration', args, 'ui'), mcp = await r.send('switchConfiguration', args);
    expect(ui).toMatchObject({ ok: false }); expect(mcp).toMatchObject(ui);
    expect(JSON.stringify(ui)).toMatch(/Jog|solutionIndex|Live|TargetSpeed|motion/i);
    expect(r.drives.map(d => d.currentPosition)).toEqual(before);
  });
  it.each(['stop', 'takeover'] as const)('ends the switch and releases the session on %s', async end => {
    const r = await fixture(); await r.send('jog', { on: true }); await r.send('switchConfiguration', { solutionIndex: 1 });
    stepRobotManualMotions(.25); const before = r.drives.map(d => d.currentPosition);
    if (end === 'stop') await r.send('stop'); else { r.drives[0].liveControlled = true; stepRobotManualMotions(.25); }
    expect(robotJogOf(r.robot)).toBeNull(); expect(r.drives.every(d => axisOwner(d) === null)).toBe(true);
    expect(r.drives.map(d => d.currentPosition)).toEqual(before);
    expect(r.scene.getObjectByName('__rvRobotGhost')).toBeUndefined();
  });
  it('routes Home through the Jog profile and keeps Jog running', async () => {
    const r = await fixture(); r.drives[0].StartPosition = 20; r.drives[1].StartPosition = -20;
    await r.send('jog', { on: true }); const session = robotJogOf(r.robot)!;
    expect((await r.send('goTo', { home: true })).ok).toBe(true);
    stepRobotManualMotions(0); expect(r.drives[0].currentPosition).toBe(0);
    expect(session.profileActive).toBe(true);
    stepRobotManualMotions(.25); expect(r.drives[0].currentPosition).toBe(5);
    stepRobotManualMotions(.75); expect(r.drives[0].currentPosition).toBe(20);
    expect(robotJogOf(r.robot)).toBe(session); expect(session.profileActive).toBe(false);
  });
  it('keeps Home outside Jog on the existing standalone goTo lifecycle', async () => {
    const r = await fixture(); r.drives[0].StartPosition = 20;
    expect((await r.send('goTo', { home: true })).ok).toBe(true);
    expect(robotManualMotionOf(r.robot)?.kind).toBe('goTo'); expect(robotJogOf(r.robot)).toBeNull();
    stepRobotManualMotions(1);
    expect(r.drives[0].currentPosition).toBe(20); expect(robotManualMotionOf(r.robot)).toBeNull();
  });
});
