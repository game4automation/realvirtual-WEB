// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { beginRobotManualMotion, robotManualMotionOf, stopRobotMotion } from '../src/core/engine/rv-robot-manual-motion';
import { axisOwner, claimAxes, releaseAllAxes, releaseAxes } from '../src/core/engine/rv-axis-ownership';
import { claimBound, claimForced, makeSlotId, resetSlotAuthority, setSignalLiveControlled } from '../src/core/engine/rv-slot-authority';
import { controlSlotAuthorityWork } from '../src/core/engine/rv-control-slot-authority';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotStopDescriptor } from '../src/core/hmi/robot-command-descriptors';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { motionAuthorityOf, robotAuthorityWork, robotMotionDrives } from '../src/core/engine/rv-robot-motion-authority';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off()); releaseAllAxes(); resetSlotAuthority();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function rig() { const r = robotEditorRig(2); cleanup.push(r.dispose); pointEditorDocument.refusal = () => undefined; return r; }

it('reuses manual drive arrays and cached paths with one check and one profile step per tick', () => {
  const r = rig(), a = r.robots[0], step = vi.fn(() => false);
  expect(beginRobotManualMotion(a.robot, { kind: 'Jog', present: () => true, step })).toBeUndefined();
  r.tick(.01); r.frame(); step.mockClear();
  const drives = robotMotionDrives(a.robot), baseline = { ...robotAuthorityWork, ...controlSlotAuthorityWork };
  const paths = vi.spyOn(NodeRegistry, 'computeNodePath');
  for (let i = 0; i < 60; i++) { r.tick(.01); r.frame(); expect(robotMotionDrives(a.robot)).toBe(drives); }
  expect(step).toHaveBeenCalledTimes(60);
  expect(robotAuthorityWork.checks - baseline.checks).toBe(60);
  expect(robotAuthorityWork.rigs).toBe(baseline.rigs);
  expect(controlSlotAuthorityWork.claimIndexes).toBe(baseline.claimIndexes);
  expect(paths).not.toHaveBeenCalled();
});

it.each(['live', 'forced', 'motion-group'] as const)('Stop clears its path drives under %s without writing controller values or touching foreign axes', authority => {
  const r = rig(), a = r.robots[0], foreign = { name: 'Foreign axis owner' };
  a.path.startPath(); expect(a.path.PathIsActive).toBe(true);
  const last = a.drives[a.drives.length - 1]; claimAxes([last], foreign);
  const foreignState = [last.currentPosition, last.targetPosition, last.positionOverwrite, last.isRunning, axisOwner(last)];
  for (const drive of a.drives.slice(0, -1)) {
    drive.positionOverwrite = true; drive.targetPosition = drive.currentPosition + 10;
    drive.isRunning = true; drive.currentSpeed = 5;
  }
  r.signalStore.register('JointSetpoint', 'Signals/JointSetpoint', 42, 'REAL');
  const follower = new RVDriveFollowPosition(a.drives[0].node);
  follower.Position = r.signalStore.getPath('JointSetpoint') ?? null;
  follower.init({ registry: r.registry, signalStore: r.signalStore } as ComponentContext);
  cleanup.push(() => follower.dispose());
  if (authority === 'live') setSignalLiveControlled('JointSetpoint', true);
  if (authority === 'forced') {
    const slot = makeSlotId('cell', NodeRegistry.computeNodePath(follower.node), 'Drive_FollowPosition', 'Position');
    claimBound(slot); claimForced(slot); r.signalStore.forceSignal('JointSetpoint', 99);
  }
  if (authority === 'motion-group') {
    const previous = robotTools.group;
    robotTools.group = { ownerOf: robot => robot === a.robot ? { runtimeKey: 'Cell.Group' } : null };
    cleanup.push(() => { robotTools.group = previous; });
  }
  expect(motionAuthorityOf(a.robot).owner).toBe(authority);
  const values = a.drives.map(drive => drive.currentPosition), signal = r.signalStore.get('JointSetpoint');
  const set = vi.spyOn(r.signalStore, 'set'), force = vi.spyOn(r.signalStore, 'forceSignal');
  stopRobotMotion(a.robot);
  expect(a.path.PathIsActive).toBe(false);
  for (const drive of a.drives.slice(0, -1)) {
    expect(drive.positionOverwrite).toBe(false); expect(drive.isRunning).toBe(false);
    expect(drive.currentSpeed).toBe(0); expect(drive.targetPosition).toBe(drive.currentPosition);
  }
  expect(a.drives.map(drive => drive.currentPosition)).toEqual(values);
  expect([last.currentPosition, last.targetPosition, last.positionOverwrite, last.isRunning, axisOwner(last)]).toEqual(foreignState);
  expect(r.signalStore.get('JointSetpoint')).toBe(signal);
  expect(set).not.toHaveBeenCalled(); expect(force).not.toHaveBeenCalled();
});

it('allows one manual session per robot, holds during pause, and releases only after real completion', () => {
  const r = rig(), [a, b] = r.robots, release = vi.fn(), step = vi.fn(() => false);
  r.select(r.registry.getPathForNode(a.target.node)!);
  expect(beginRobotManualMotion(a.robot, { kind: 'goTo', present: () => true, step, release })).toBeUndefined();
  expect(beginRobotManualMotion(a.robot, { kind: 'Jog', present: () => true })).toContain('goTo');
  expect(beginRobotManualMotion(b.robot, { kind: 'Jog', present: () => true })).toBeUndefined();
  r.setPaused(true); r.tick(1); r.frame(); expect(step).not.toHaveBeenCalled(); expect(robotManualMotionOf(a.robot)).not.toBeNull();
  r.setPaused(false); r.tick(.01); expect(step).toHaveBeenCalledTimes(1);
  step.mockReturnValueOnce(true); r.tick(.01);
  expect(robotManualMotionOf(a.robot)).toBeNull(); expect(release).toHaveBeenCalledTimes(1);
  expect(robotManualMotionOf(b.robot)?.kind).toBe('Jog');
});

it.each(['reset', 'model', 'removed', 'component'] as const)('releases a manual session on %s without another profile tick', reason => {
  const r = rig(), a = r.robots[0], step = vi.fn(() => false), release = vi.fn();
  let present = true;
  expect(beginRobotManualMotion(a.robot, { kind: 'Jog', present: () => present, step, release })).toBeUndefined();
  if (reason === 'reset') r.emit('simulation-reset');
  if (reason === 'model') r.clear();
  if (reason === 'removed') { present = false; r.scene.remove(a.robot.node); r.frame(); }
  if (reason === 'component') a.robot.dispose();
  expect(step).not.toHaveBeenCalled(); expect(release).toHaveBeenCalledOnce(); expect(robotManualMotionOf(a.robot)).toBeNull();
  expect(a.drives.every(d => axisOwner(d) === null && !d.positionOverwrite)).toBe(true);
});

it.each([false, true])('takes no further pose tick after a live slot takes over (paused=%s)', paused => {
  const r = rig(), a = r.robots[0], step = vi.fn(() => false);
  expect(beginRobotManualMotion(a.robot, { kind: 'Jog', present: () => true, step })).toBeUndefined();
  const pose = a.drives.map(d => d.currentPosition);
  claimBound(makeSlotId('placement', NodeRegistry.computeNodePath(a.drives[0].node), 'Drive_FollowPosition', 'Position'));
  r.setPaused(paused); if (paused) r.frame(); else r.tick(.01);
  expect(step).not.toHaveBeenCalled(); expect(robotManualMotionOf(a.robot)).toBeNull();
  expect(a.drives.map(d => d.currentPosition)).toEqual(pose);
  expect(a.drives.every(d => axisOwner(d) === null && !d.positionOverwrite)).toBe(true);
});

it('ends a manual session on an identified foreign axis claim without releasing the new owner', () => {
  const r = rig(), a = r.robots[0], step = vi.fn(() => false), foreign = { name: 'Handler' };
  expect(beginRobotManualMotion(a.robot, { kind: 'Jog', present: () => true, step })).toBeUndefined();
  releaseAxes(axisOwner(a.drives[0])!); claimAxes(a.drives, foreign);
  const before = a.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)]);
  r.tick(.01);
  expect(step).not.toHaveBeenCalled(); expect(robotManualMotionOf(a.robot)).toBeNull();
  expect(a.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)])).toEqual(before);
});

it('robot Stop never releases or changes a foreign axis owner', () => {
  const r = rig(), a = r.robots[0], owner = { name: 'External handler' };
  claimAxes(a.drives, owner);
  const before = a.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite, axisOwner(d)]);
  stopRobotMotion(a.robot);
  expect(a.drives.map(d => [d.currentPosition, d.targetPosition, d.positionOverwrite, axisOwner(d)])).toEqual(before);
});

it('dispatches ik.robot.stop through its descriptor and preserves another robot session', async () => {
  const r = rig(), [a, b] = r.robots;
  a.path.startPath();
  beginRobotManualMotion(b.robot, { kind: 'Jog', present: () => true });
  const ensure = vi.fn(async () => {});
  Object.assign(r.viewer, { features: { ensure } });
  const registry = new CommandRegistry(); registry.register(robotStopDescriptor());
  const result = await registry.execute('ik.robot.stop', { robotPath: r.registry.getPathForNode(a.robot.node)! }, { viewer: r.viewer, origin: 'mcp' });
  expect(result.ok).toBe(true); expect(a.path.PathIsActive).toBe(false);
  expect(ensure).toHaveBeenCalledWith('robot-quick-program', 'command:ik.robot.stop');
  expect(robotManualMotionOf(b.robot)?.kind).toBe('Jog');
  const invalid = await registry.execute('ik.robot.stop', { robotPath: 'Missing' }, { viewer: r.viewer, origin: 'ui' });
  expect(invalid.ok).toBe(false);
});
