// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotQuickDescriptors, robotStopDescriptor } from '../src/core/hmi/robot-command-descriptors';
import { robotManualMotionOf } from '../src/core/engine/rv-robot-manual-motion';
import { robotJogOf } from '../src/core/engine/rv-robot-jog';
import { claimAxes, axisOwner, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { getProblem } from '../src/core/hmi/problems-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import type { EditTarget } from '../src/core/hmi/rv-edit-target';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { robotPreview } from '../src/core/engine/rv-robot-preview-port';

// Node verifies command/lifecycle rules; the browser suite uses the real gizmo.
vi.mock('../src/core/engine/rv-transform-gizmo', () => ({ TransformGizmo: class {
  space = 'local'; isDragging = false; attach() {} detach() {} update() {} dispose() {}
} }));
const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(f => f()); releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); setActiveEditTarget(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function fixture() {
  const r = robotEditorRig(2); cleanup.push(r.dispose);
  Object.assign(r.viewer, { currentModelRoot: r.scene, runtime: { isAttached: true }, isSimulationPaused: false,
    markRenderDirty() {}, markShadowsDirty() {} });
  const commands = new CommandRegistry();
  for (const d of robotQuickDescriptors()) commands.register(d);
  commands.register(robotStopDescriptor());
  await commands.preload(['ik.robot.jog', 'ik.robot.goTo', 'ik.robot.stop']);
  const a = r.robots[0], robotPath = r.registry.getPathForNode(a.robot.node)!;
  const jog = (on: boolean, frame?: 'world' | 'tool') => commands.execute('ik.robot.jog', { robotPath, on, ...(frame ? { frame } : {}) }, { viewer: r.viewer, origin: 'mcp' });
  return { ...r, a, robotPath, commands, jog };
}
describe('ik.robot.jog runtime command', () => {
  it('reads defaults on each new session, preserving the previous session settings only while it is running', async () => {
    const r = await fixture();
    Object.assign(r.a.robot, { JogStepLinear: 100, JogStepAngular: 15, JogSpeed: 20 });
    expect((await r.jog(true)).ok).toBe(true);
    expect(robotJogOf(r.a.robot)!.settings).toEqual({ stepMm: 100, stepDeg: 15, speedPercent: 20 });
    await r.jog(false); r.a.robot.JogSpeed = 0;
    expect((await r.jog(true)).ok).toBe(true);
    expect(robotJogOf(r.a.robot)!.settings.speedPercent).toBeNull();
  });
  it('forwards step, speed and the Unlimited reset to the detached editor preview port', async () => {
    const r = await fixture(), previous = robotPreview.current, jog = vi.fn();
    robotPreview.current = { available: () => true, jog, goTo: () => undefined, stop() {}, reset() {} };
    cleanup.push(() => { robotPreview.current = previous; });
    setActiveEditTarget({ available: true, persistsTo: 'asset' } as EditTarget);
    Object.assign(r.viewer, { runtime: { isAttached: false } });
    for (const speedPercent of [25, null]) {
      const args = { robotPath: r.robotPath, on: true, frame: 'tool', stepMm: 10, stepDeg: 5, speedPercent };
      expect((await r.commands.execute('ik.robot.jog', args, { viewer: r.viewer, origin: 'mcp' })).ok).toBe(true);
      expect(jog).toHaveBeenLastCalledWith(r.a.robot, true, 'tool', args);
    }
  });
  it('changes step and speed only in the session and accepts explicit Unlimited', async () => {
    const r = await fixture(), raw = JSON.stringify(r.a.robot.node.userData);
    const send = (extra: object) => r.commands.execute('ik.robot.jog', { robotPath: r.robotPath, on: true, ...extra }, { viewer: r.viewer, origin: 'mcp' });
    expect((await send({ stepMm: 10, stepDeg: 5, speedPercent: 25 })).ok).toBe(true);
    const session = robotJogOf(r.a.robot)!;
    expect(session.settings).toEqual({ stepMm: 10, stepDeg: 5, speedPercent: 25 });
    expect((await send({ speedPercent: null })).ok).toBe(true);
    expect(session.settings.speedPercent).toBeNull();
    expect((await send({ speedPercent: 50, stepMm: 0 })).ok).toBe(true);
    expect(session.settings).toEqual({ stepMm: 0, stepDeg: 5, speedPercent: 50 });
    expect(JSON.stringify(r.a.robot.node.userData)).toBe(raw);
  });
  it.each([{ stepMm: 2 }, { stepDeg: 10 }, { speedPercent: 0 }, { speedPercent: 101 }, { speedPercent: NaN }])('refuses invalid session settings %j equally for UI and MCP', async extra => {
    const r = await fixture(), args = { robotPath: r.robotPath, on: true, ...extra };
    for (const origin of ['ui', 'mcp'] as const) expect((await r.commands.execute('ik.robot.jog', args, { viewer: r.viewer, origin })).ok).toBe(false);
    expect(robotJogOf(r.a.robot)).toBeNull();
  });
  it('refuses unknown robots and an unavailable solver before acquiring axes', async () => {
    const r = await fixture();
    expect(await r.commands.execute('ik.robot.jog', { robotPath: 'Missing', on: true }, { viewer: r.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, reason: expect.stringContaining('target-not-found') });
    ikSolverRegistry.register(null);
    expect(await r.jog(true)).toMatchObject({ ok: false, reason: 'No IK solver is loaded' });
    expect(r.a.drives.every(d => axisOwner(d) === null)).toBe(true);
  });
  it('menu enablement neither solves nor reserves a solver slot; Jog releases only its own reservation', async () => {
    const r = await fixture(), solve = vi.spyOn(ikSolverRegistry, 'solveCobot');
    const key = r.a.robot.node.uuid;
    expect(r.commands.enabled('ik.robot.jog', { robotPath: r.robotPath, on: true }, r.viewer)).toBe(true);
    expect(solve).not.toHaveBeenCalled(); expect(ikSolverRegistry.hasLiveSolveClaim(key)).toBe(false);
    expect((await r.jog(true)).ok).toBe(true); expect(ikSolverRegistry.hasLiveSolveClaim(key)).toBe(true);
    await r.jog(false); expect(ikSolverRegistry.hasLiveSolveClaim(key)).toBe(false);
    ikSolverRegistry.claimLiveSolve(key); expect((await r.jog(true)).ok).toBe(true); await r.jog(false);
    expect(ikSolverRegistry.hasLiveSolveClaim(key)).toBe(true);
  });
  it('keeps two robot sessions independent and stops only the named robot', async () => {
    const r = await fixture(), other = r.robots[1].robot, otherPath = r.registry.getPathForNode(other.node)!;
    expect((await r.jog(true)).ok).toBe(true);
    expect((await r.commands.execute('ik.robot.jog', { robotPath: otherPath, on: true, frame: 'tool' }, { viewer: r.viewer, origin: 'mcp' })).ok).toBe(true);
    expect(robotJogOf(r.a.robot)?.frame).toBe('world'); expect(robotJogOf(other)?.frame).toBe('tool');
    await r.jog(false); expect(robotJogOf(r.a.robot)).toBeNull(); expect(robotJogOf(other)).not.toBeNull();
  });
  it('is discoverable as sim, macro:false and starts/stops the single manual session', async () => {
    const r = await fixture();
    expect(r.commands.get('ik.robot.jog')).toMatchObject({ toolClass: 'sim', macro: false });
    expect((await r.jog(true)).ok).toBe(true);
    expect(robotManualMotionOf(r.a.robot)?.kind).toBe('Jog');
    expect((await r.jog(false)).ok).toBe(true);
    expect(robotManualMotionOf(r.a.robot)).toBeNull(); expect(r.a.drives.every(d => axisOwner(d) === null)).toBe(true);
  });
  it('refuses duplicate Jog, permits Home inside Jog and an explicit frame change', async () => {
    const r = await fixture(); expect((await r.jog(true)).ok).toBe(true);
    const duplicate = await r.jog(true); expect(duplicate).toMatchObject({ ok: false });
    expect(JSON.stringify(duplicate)).toContain(r.a.robot.node.name);
    expect((await r.commands.execute('ik.robot.goTo', { robotPath: r.robotPath, home: true }, { viewer: r.viewer, origin: 'ui' })).ok).toBe(true);
    expect(robotManualMotionOf(r.a.robot)?.kind).toBe('Jog');
    expect((await r.jog(true, 'tool')).ok).toBe(true); expect(robotJogOf(r.a.robot)?.frame).toBe('tool');
    expect((await r.commands.execute('ik.robot.stop', { robotPath: r.robotPath }, { viewer: r.viewer, origin: 'ui' })).ok).toBe(true);
    expect(robotJogOf(r.a.robot)).toBeNull();
  });
  it.each(['claim', 'group', 'path', 'asset', 'paused', 'invalid-on', 'invalid-frame'] as const)('refuses %s equally in UI and MCP without changing pose or claims', async kind => {
    const r = await fixture();
    if (kind === 'claim') claimAxes(r.a.drives, { name: 'Other controller' });
    if (kind === 'group') { const old = robotTools.group; robotTools.group = { ownerOf: () => ({ runtimeKey: 'Cell.Group' }) }; cleanup.push(() => { robotTools.group = old; }); }
    if (kind === 'path') r.a.path.startPath();
    if (kind === 'asset') setActiveEditTarget({ available: true, persistsTo: 'asset' } as EditTarget);
    if (kind === 'paused') Object.assign(r.viewer, { isSimulationPaused: true });
    const args = { robotPath: r.robotPath, on: kind === 'invalid-on' ? 'yes' : true, frame: kind === 'invalid-frame' ? 'base' : 'world' };
    const before = r.a.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)]);
    const enabled = r.commands.enabled('ik.robot.jog', args, r.viewer);
    expect(enabled).not.toBe(true);
    expect(await r.commands.execute('ik.robot.jog', args, { viewer: r.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, reason: enabled === true ? '' : enabled.reason });
    expect(r.a.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)])).toEqual(before);
  });
  it('refuses Jog while goTo owns the robot and on:false leaves that goTo running', async () => {
    const r = await fixture(); r.a.drives.forEach(d => { d.TargetSpeed = 30; });
    expect((await r.commands.execute('ik.robot.goTo', { robotPath: r.robotPath, targetPath: r.registry.getPathForNode(r.a.target.node)! }, { viewer: r.viewer, origin: 'ui' })).ok).toBe(true);
    expect((await r.jog(true)).ok).toBe(false); expect((await r.jog(false)).ok).toBe(true);
    expect(robotManualMotionOf(r.a.robot)?.kind).toBe('goTo');
  });
  it.each(['reset', 'model-clear', 'removal'] as const)('releases Jog resources and its diagnostic on %s', async end => {
    const r = await fixture(); expect((await r.jog(true)).ok).toBe(true);
    const session = robotJogOf(r.a.robot)!;
    // A non-finite requested pose must never reach the solver or a drive.
    session.target.position.x = NaN; session.target.updateMatrixWorld(true); session.requestPose(); r.tick(.01);
    expect(getProblem(`robot-jog-unreachable:${r.robotPath}`)?.code).toBe('robot-jog-unreachable');
    if (end === 'reset') r.emit('simulation-reset');
    if (end === 'model-clear') r.clear();
    if (end === 'removal') { r.registry.unregisterSubtree(r.a.robot.node); r.a.robot.node.removeFromParent(); r.frame(); }
    expect(robotJogOf(r.a.robot)).toBeNull(); expect(getProblem(`robot-jog-unreachable:${r.robotPath}`)).toBeUndefined();
  });
});
