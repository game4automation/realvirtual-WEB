// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotQuickDescriptors, robotStopDescriptor } from '../src/core/hmi/robot-command-descriptors';
import { robotManualMotionOf } from '../src/core/engine/rv-robot-manual-motion';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { axisOwner, releaseAllAxes, claimAxes } from '../src/core/engine/rv-axis-ownership';
import { resetSlotAuthority, makeSlotId, claimForced, claimBound } from '../src/core/engine/rv-slot-authority';
import { externalAxisHooks, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import type { RVDynamicAxis } from '../src/core/engine/rv-dynamic-axis';
import type { ExternalAxisLink } from '../src/core/engine/rv-external-axis-types';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { ExternalProfile } from '../src/core/engine/rv-ik-external-profile';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { getProblem, clearProblem } from '../src/core/hmi/problems-store';

const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(f => f()); releaseAllAxes(); resetSlotAuthority(); vi.restoreAllMocks(); });
async function rig() {
  const r = robotEditorRig(2); cleanup.push(r.dispose); pointEditorDocument.refusal = () => undefined;
  Object.assign(r.viewer, { currentModelRoot: r.scene, runtime: { isAttached: true }, isSimulationPaused: false, markRenderDirty() {} });
  const commands = new CommandRegistry(); for (const d of robotQuickDescriptors()) commands.register(d); commands.register(robotStopDescriptor());
  await commands.preload(['ik.robot.goTo', 'ik.robot.stop']);
  const a = r.robots[0], robotPath = r.registry.getPathForNode(a.robot.node)!, targetPath = r.registry.getPathForNode(a.target.node)!;
  for (const d of a.drives) { d.TargetSpeed = 30; d.Acceleration = 15; d.UseAcceleration = true; }
  const go = (args = { robotPath, targetPath }) => commands.execute('ik.robot.goTo', args, { viewer: r.viewer, origin: 'mcp' });
  return { ...r, commands, a, robotPath, targetPath, go };
}

describe('goTo uses the existing motion profile and manual lifecycle', () => {
  it('R3-1 warns on unresolved bound followers for path start and goTo, without changing either start', async () => {
    const r = await rig();
    const follower = { node: r.a.drives[0].node, Position: 'Robot.J1.Setpoint' };
    r.registry.register('Drive_FollowPosition', r.registry.getPathForNode(follower.node)!, follower);
    const id = `robot-follower-handover:${r.registry.getAddressForNode(r.a.robot.node)}`;
    r.a.path.startPath();
    expect(r.a.path.PathIsActive).toBe(true);
    expect(getProblem(id)).toMatchObject({ severity: 'warning', code: 'robot-follower-handover' });
    expect(getProblem(id)?.detail).toContain(r.a.robot.node.name);
    expect(getProblem(id)?.detail).toContain(follower.node.name);
    expect(getProblem(id)?.detail).toBe(`Robot '${r.a.robot.node.name}' has bound Drive_FollowPosition followers '${follower.node.name}' (${follower.Position}). Their drive is unresolved, so robot motion cannot hand over from them.`);
    r.a.path.cancel();
    clearProblem(id);
    expect((await r.go()).ok).toBe(true);
    expect(getProblem(id)?.detail).toContain('Robot.J1.Setpoint');
    r.clear(); expect(getProblem(id)).toBeUndefined();
  });
  it.each(['finish', 'stop', 'reset', 'model-clear', 'takeover', 'target-removal'] as const)('retires the profile finding on %s', async end => {
    const r = await rig();
    vi.spyOn(smoothMotionRegistry, 'provider', 'get').mockReturnValue(null);
    r.a.drives.forEach(d => { d.SmoothAcceleration = true; d.Jerk = 300; });
    const id = `robot-goto-profile:${r.robotPath}`;
    expect((await r.go()).ok).toBe(true); expect(getProblem(id)?.code).toBe('robot-goto-profile');
    if (end === 'finish') for (let i = 0; i < 4000 && robotManualMotionOf(r.a.robot); i++) r.tick(.01);
    if (end === 'stop') await r.commands.execute('ik.robot.stop', { robotPath: r.robotPath }, { viewer: r.viewer, origin: 'mcp' });
    if (end === 'reset') r.emit('simulation-reset');
    if (end === 'model-clear') r.clear();
    if (end === 'takeover') { const old = robotTools.group; robotTools.group = { ownerOf: () => ({ runtimeKey: 'New.Group' }) }; cleanup.push(() => { robotTools.group = old; }); r.tick(.01); }
    if (end === 'target-removal') { r.registry.unregisterSubtree(r.a.target.node); r.a.target.node.removeFromParent(); r.frame(); }
    expect(robotManualMotionOf(r.a.robot)).toBeNull(); expect(getProblem(id)).toBeUndefined();
  });
  it('passes drive acceleration and jerk to the existing common profile', async () => {
    const r = await rig(), start = vi.spyOn(ExternalProfile.prototype, 'start');
    r.a.drives.forEach(d => { d.SmoothAcceleration = true; d.Jerk = 300; });
    expect((await r.go()).ok).toBe(true);
    expect(start).toHaveBeenCalledWith({ vmax: 5, amax: 2.5, jerk: 50 });
  });
  it('ramps to saved axes, without solving, document edits or an instantaneous pose jump', async () => {
    const r = await rig(), before = r.a.drives.map(d => d.currentPosition);
    expect((await r.go()).ok).toBe(true); expect(r.a.drives.map(d => d.currentPosition)).toEqual(before);
    r.tick(.01); const first = r.a.drives[5].currentPosition;
    r.tick(.01); const second = r.a.drives[5].currentPosition - first;
    expect(first).toBeGreaterThan(0); expect(second).toBeGreaterThan(first * 2);
    for (let i = 0; i < 4000 && robotManualMotionOf(r.a.robot); i++) r.tick(.01);
    expect(robotManualMotionOf(r.a.robot)).toBeNull();
    expect(r.a.drives.map(d => d.currentPosition)).toEqual(r.a.target.AxisPos);
    expect(r.a.drives.every(d => axisOwner(d) === null && !d.positionOverwrite)).toBe(true);
  });
  it('returns every joint and the external rail to StartPosition with one synchronized profile', async () => {
    const r = await rig(); const rail = new RVDrive(new Object3D()); rail.Direction = DriveDirection.LinearX; rail.initDrive();
    rail.currentPosition = 80; rail.StartPosition = 12; rail.TargetSpeed = 100; rail.UseAcceleration = true; rail.Acceleration = 50;
    const original = externalAxisHooks();
    setExternalAxisHooks({ ...original, linkOf: robot => robot === r.a.robot ? { robot, drive: rail } as ExternalAxisLink : null } as NonNullable<typeof original>);
    cleanup.push(() => { setExternalAxisHooks(original); });
    r.a.drives.forEach((d, i) => { d.currentPosition = 20; d.StartPosition = i + 2; });
    const result = await r.commands.execute('ik.robot.goTo', { robotPath: r.robotPath, home: true }, { viewer: r.viewer, origin: 'ui' });
    expect(result.ok).toBe(true); r.tick(.1); expect(rail.currentPosition).toBeLessThan(80); expect(rail.currentPosition).toBeGreaterThan(12);
    for (let i = 0; i < 4000 && robotManualMotionOf(r.a.robot); i++) r.tick(.01);
    expect(rail.currentPosition).toBe(12); expect(r.a.drives.map(d => d.currentPosition)).toEqual([2, 3, 4, 5, 6, 7]);
    r.a.target.ExternalAxisPos = 120;
    expect((await r.go()).ok).toBe(true);
    for (let i = 0; i < 4000 && robotManualMotionOf(r.a.robot); i++) r.tick(.01);
    expect(rail.currentPosition).toBe(120);
  });
  it.each(['path', 'claim', 'group', 'dynamic', 'no-angles', 'wrong-robot'] as const)('refuses %s with identical UI and MCP reason and no pose/claim change', async kind => {
    const r = await rig();
    if (kind === 'path') r.a.path.startPath();
    if (kind === 'claim') claimAxes(r.a.drives, { name: 'Other owner' });
    if (kind === 'group') { const old = robotTools.group; robotTools.group = { ownerOf: () => ({ runtimeKey: 'Cell.Group' }) }; cleanup.push(() => { robotTools.group = old; }); }
    if (kind === 'dynamic') r.a.drives[0].dynamicAxis = {} as RVDynamicAxis;
    if (kind === 'no-angles') r.a.target.AxisPos = [];
    const args = { robotPath: r.robotPath, targetPath: kind === 'wrong-robot' ? r.registry.getPathForNode(r.robots[1].target.node)! : r.targetPath };
    const state = r.a.drives.map(d => [d.currentPosition, axisOwner(d), d.positionOverwrite]);
    const enabled = r.commands.enabled('ik.robot.goTo', args, r.viewer);
    const result = await r.commands.execute('ik.robot.goTo', args, { viewer: r.viewer, origin: 'mcp' });
    expect(enabled).not.toBe(true); expect(result).toMatchObject({ ok: false, reason: enabled !== true ? enabled.reason : '' });
    expect(r.a.drives.map(d => [d.currentPosition, axisOwner(d), d.positionOverwrite])).toEqual(state);
  });
  it('yields a selected point, refuses a second move, pauses, stops, and aborts before a takeover tick', async () => {
    const r = await rig(); r.select(r.robotPath);
    // Selection previews the saved point. Move to a different pose so this
    // actually exercises a running profile rather than an already reached target.
    const selected = r.a.drives.map(d => d.currentPosition);
    r.a.target.AxisPos = selected.map(value => value + 20);
    expect((await r.go()).ok).toBe(true); expect((await r.go()).ok).toBe(false);
    r.setPaused(true); r.tick(.1); r.frame(); expect(r.a.drives.map(d => d.currentPosition)).toEqual(selected);
    r.setPaused(false); r.tick(.1); const before = r.a.drives.map(d => d.currentPosition);
    expect(before[0]).toBeGreaterThan(selected[0]);
    const slot = makeSlotId('project', r.registry.getPathForNode(r.a.drives[0].node)!, 'Drive_FollowPosition', 'Position');
    claimBound(slot); claimForced(slot); r.tick(.1);
    expect(robotManualMotionOf(r.a.robot)).toBeNull(); expect(r.a.drives.map(d => d.currentPosition)).toEqual(before);
    resetSlotAuthority();
    expect((await r.go()).ok).toBe(true);
    await r.commands.execute('ik.robot.stop', { robotPath: r.robotPath }, { viewer: r.viewer, origin: 'ui' });
    expect(robotManualMotionOf(r.a.robot)).toBeNull();
    expect((await r.go()).ok).toBe(true); r.emit('simulation-reset'); expect(robotManualMotionOf(r.a.robot)).toBeNull();
  });
});
