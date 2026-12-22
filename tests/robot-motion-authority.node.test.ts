// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { invalidateRobotAuthority, motionAuthorityOf, robotAuthorityWork, robotMotionDrives } from '../src/core/engine/rv-robot-motion-authority';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { controlSlotAuthorityWork, controlSlotAuthorityAt } from '../src/core/engine/rv-control-slot-authority';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { axisOwner, claimAxes, releaseAllAxes, releaseAxes } from '../src/core/engine/rv-axis-ownership';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { makeSlotId, claimBound, claimForced, releaseBound, releaseForced, registerSlotWriteRole,
  resetSlotAuthority, setSignalLiveControlled, slotAuthorityRevision, clearSlotWriteRole } from '../src/core/engine/rv-slot-authority';
import { externalAxisHooks, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { RVDrive } from '../src/core/engine/rv-drive';
import { Object3D } from 'three';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off());
  releaseAllAxes(); resetSlotAuthority(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const rig = () => { const r = robotEditorRig(2); cleanup.push(r.dispose); return r; };

describe('read-only robot motion authority', () => {
  it('reuses drive paths, rail arrays, authority results and the claim index until metadata changes', () => {
    const r = rig(), a = r.robots[0], previous = externalAxisHooks();
    const railNode = new Object3D(); railNode.name = 'Rail'; r.scene.add(railNode);
    const rail = new RVDrive(railNode); rail.initDrive();
    const unused = () => { throw new Error('This authority probe must never solve or drive a rail'); };
    setExternalAxisHooks({ linkOf: robot => robot === a.robot ? { robot, drive: rail, unusable: null } : null,
      solve: unused, createPathDriver: unused, authoringSolve: unused, reach: unused });
    cleanup.push(() => { setExternalAxisHooks(previous); invalidateRobotAuthority(); });
    const paths = vi.spyOn(NodeRegistry, 'computeNodePath');
    const declared = vi.spyOn(a.robot, 'externalAxisDeclared');
    const drives = robotMotionDrives(a.robot), idle = motionAuthorityOf(a.robot);
    expect(drives).toEqual([...a.drives, rail]);
    const baseline = { ...robotAuthorityWork, ...controlSlotAuthorityWork }, pathCalls = paths.mock.calls.length, declaredCalls = declared.mock.calls.length;
    for (let i = 0; i < 100; i++) {
      expect(robotMotionDrives(a.robot)).toBe(drives);
      expect(motionAuthorityOf(a.robot)).toBe(idle);
    }
    expect(robotAuthorityWork.rigs).toBe(baseline.rigs);
    expect(controlSlotAuthorityWork.nodePaths).toBe(baseline.nodePaths);
    expect(controlSlotAuthorityWork.claimIndexes).toBe(baseline.claimIndexes);
    expect(paths).toHaveBeenCalledTimes(pathCalls); expect(declared).toHaveBeenCalledTimes(declaredCalls);
    const slot = makeSlotId('cell', NodeRegistry.computeNodePath(railNode), 'Drive', 'TargetPosition');
    claimBound(slot);
    const live = motionAuthorityOf(a.robot), indexed = controlSlotAuthorityWork.claimIndexes, revision = slotAuthorityRevision();
    claimBound(slot); expect(slotAuthorityRevision()).toBe(revision);
    for (let i = 0; i < 100; i++) expect(motionAuthorityOf(a.robot)).toBe(live);
    expect(live.owner).toBe('live'); expect(controlSlotAuthorityWork.claimIndexes).toBe(indexed);
    claimForced(slot); const forced = motionAuthorityOf(a.robot);
    expect(forced.owner).toBe('forced'); expect(motionAuthorityOf(a.robot)).toBe(forced);
    registerSlotWriteRole(slot, 'feedback'); expect(motionAuthorityOf(a.robot)).toBe(idle);
    clearSlotWriteRole(slot); expect(motionAuthorityOf(a.robot)).toBe(forced);
    resetSlotAuthority(); expect(motionAuthorityOf(a.robot)).toBe(idle);
  });

  it('invalidates cached occurrence paths on structure/component/model changes and rechecks replaced axes', () => {
    const r = rig(), a = r.robots[0], first = a.drives[0];
    const oldPath = NodeRegistry.computeNodePath(first.node);
    motionAuthorityOf(a.robot);
    first.node.name = 'RenamedJoint'; r.emit('editor-structure-changed');
    const newPath = NodeRegistry.computeNodePath(first.node);
    const slot = makeSlotId('cell', newPath, 'Drive_FollowPosition', 'Position'); claimForced(slot);
    expect(controlSlotAuthorityAt(oldPath)).toBe('local');
    expect(motionAuthorityOf(a.robot).owner).toBe('forced');
    const warmed = robotAuthorityWork.rigs;
    r.emit('component-reloaded'); motionAuthorityOf(a.robot);
    expect(robotAuthorityWork.rigs).toBe(warmed + 1);
    const replacement = new RVDrive(first.node); replacement.initDrive();
    vi.spyOn(a.robot, 'getAxisDrives').mockReturnValue([replacement, ...a.drives.slice(1)]);
    expect(robotMotionDrives(a.robot)[0]).toBe(replacement);
    const beforeClear = robotAuthorityWork.rigs;
    r.clear(); motionAuthorityOf(a.robot);
    expect(robotAuthorityWork.rigs).toBe(beforeClear + 1);
  });

  it('reports identified foreign claims and keeps the second occurrence independent', () => {
    const r = rig(), [a, b] = r.robots;
    const claimant = { name: 'Robot handling' }; claimAxes(a.drives, claimant);
    const before = a.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)]);
    expect(motionAuthorityOf(a.robot)).toMatchObject({ owner: 'claimed', claimant, reason: expect.stringContaining('Robot handling') });
    expect(motionAuthorityOf(a.robot, claimant).owner).toBe('none');
    expect(motionAuthorityOf(b.robot).owner).toBe('none');
    expect(a.drives.map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)])).toEqual(before);
    releaseAxes(claimant); expect(motionAuthorityOf(a.robot).owner).toBe('none');
  });

  it('reads live/force through valid follower paths; an unresolved path is never a channel name', () => {
    const r = rig(), a = r.robots[0], follower = new RVDriveFollowPosition(a.drives[0].node);
    r.signalStore.register('SetJ1', 'Signals/SetJ1', 0, 'REAL');
    follower.Position = r.signalStore.getPath('SetJ1')!;
    expect(r.signalStore.nameForPath(follower.Position)).toBe('SetJ1');
    follower.init({ registry: r.registry, signalStore: r.signalStore } as ComponentContext); cleanup.push(() => follower.dispose());
    expect(follower.motionInputAuthority()).toBe('local');
    setSignalLiveControlled('SetJ1', true); expect(motionAuthorityOf(a.robot).owner).toBe('live');
    r.signalStore.forceSignal('SetJ1', 42); expect(motionAuthorityOf(a.robot).owner).toBe('forced');
    r.signalStore.unforce('SetJ1'); expect(motionAuthorityOf(a.robot).owner).toBe('live');
    setSignalLiveControlled('SetJ1', false); expect(motionAuthorityOf(a.robot).owner).toBe('none');
    r.signalStore.register('Unresolved/Position', 'Signals/OtherPosition', 0, 'REAL');
    follower.Position = 'Unresolved/Position';
    expect(r.signalStore.nameForPath(follower.Position)).toBeUndefined();
    setSignalLiveControlled(follower.Position, true);
    r.signalStore.forceSignal(follower.Position, 12);
    expect(follower.motionInputAuthority()).toBe('local');
  });

  it('observes direct control claims without authored Position and ignores feedback', () => {
    const r = rig(), [a, b] = r.robots;
    const follower = new RVDriveFollowPosition(a.drives[0].node);
    follower.init({ registry: r.registry, signalStore: r.signalStore } as ComponentContext); cleanup.push(() => follower.dispose());
    const path = NodeRegistry.computeNodePath(follower.node);
    const slot = makeSlotId('placement-a', path, 'Drive_FollowPosition', 'Position');
    const feedback = makeSlotId('placement-a', path, 'Drive_FollowPosition', 'CurrentPosition');
    registerSlotWriteRole(feedback, 'feedback'); claimBound(feedback); claimForced(feedback);
    expect(motionAuthorityOf(a.robot).owner).toBe('none');
    claimBound(slot); claimForced(slot);
    expect(follower.Position).toBeNull();
    expect(follower.motionInputAuthority()).toBe('forced'); expect(motionAuthorityOf(a.robot).owner).toBe('forced');
    expect(motionAuthorityOf(b.robot).owner).toBe('none');
    releaseForced(slot); expect(follower.motionInputAuthority()).toBe('live'); expect(motionAuthorityOf(a.robot).owner).toBe('live');
    releaseBound(slot); expect(follower.motionInputAuthority()).toBe('local'); expect(motionAuthorityOf(a.robot).owner).toBe('none');
    expect(controlSlotAuthorityAt(path)).toBe('local'); // Neither bound nor forced claims command motion.
  });

  it('reports an unresolved declared external axis without claiming or posing any joint', () => {
    const r = rig(), a = r.robots[0];
    vi.spyOn(a.robot, 'externalAxisDeclared').mockReturnValue(true);
    vi.spyOn(a.robot, 'externalAxisRefusal').mockReturnValue('ExternalAxis drive is unresolved');
    expect(motionAuthorityOf(a.robot)).toEqual({ owner: 'unresolved', reason: 'ExternalAxis drive is unresolved' });
    expect(a.drives.every(d => axisOwner(d) === null && !d.positionOverwrite)).toBe(true);
  });

  it('queries the existing private lock table through the open hook without copying its state', () => {
    const r = rig(), [a, b] = r.robots, previous = robotTools.group;
    const lock = { runtimeKey: 'Cell.Group' };
    robotTools.group = { ownerOf: robot => robot === a.robot ? lock : null };
    cleanup.push(() => { robotTools.group = previous; });
    expect(motionAuthorityOf(a.robot)).toMatchObject({ owner: 'motion-group', groupId: 'Cell.Group' });
    expect(motionAuthorityOf(b.robot).owner).toBe('none');
  });
});
