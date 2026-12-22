// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Read-only motion ownership. Loaded with component:RobotIK, never at boot. */
import type { RVRobotIK } from './rv-robot-ik';
import type { RVDrive } from './rv-drive';
import type { RVIKPath } from './rv-ik-path';
import type { RobotMotionAuthority } from './rv-robot-tools-types';
import { robotTools } from './rv-robot-tools-port';
import { axisOwner, axisOwnerLabel, type AxisOwner } from './rv-axis-ownership';
import { externalAxisOf } from './rv-external-axis-link';
import { isRemoteOwnershipActive, isSignalLiveControlled } from './rv-slot-authority';
import { controlSlotAuthorityAt, invalidateControlSlotPaths, slotPathOf } from './rv-control-slot-authority';
import type { SignalStore } from './rv-signal-store';
import type { Object3D } from 'three';

export type { RobotMotionAuthority } from './rv-robot-tools-types';
type InputAuthority = 'local' | 'live' | 'forced';
/** Diagnostics: monotonic work counters, without allocating snapshots in the tick. */
export const robotAuthorityWork = {
  rigs: 0, checks: 0,
};
let rigs = new WeakMap<RVRobotIK, MotionRig>();
const IDLE: RobotMotionAuthority = { owner: 'none', reason: 'Robot is idle' };
const REMOTE: RobotMotionAuthority = { owner: 'forced', reason: 'Remote session owns motion' };

interface DriveAuthority {
  path: string;
  forcedSlot: RobotMotionAuthority;
  live: RobotMotionAuthority;
  liveInput: RobotMotionAuthority;
  forcedInput: RobotMotionAuthority;
  claimant?: AxisOwner;
  claimed?: RobotMotionAuthority;
}
interface MotionRig {
  axes: readonly RVDrive[];
  rail: RVDrive | undefined;
  drives: readonly RVDrive[];
  authorities: DriveAuthority[];
  externalDeclared: boolean;
  paths?: RVIKPath[];
  groupId?: string;
  group?: RobotMotionAuthority;
  unresolved?: RobotMotionAuthority;
}

/** Structural events and RobotIK's own configuration invalidation discard derived paths. */
export function invalidateRobotAuthority(robot?: RVRobotIK): void {
  if (robot) rigs.delete(robot); else rigs = new WeakMap();
  invalidateControlSlotPaths();
}
export function followerInputAuthority(node: Object3D, store: SignalStore | null, position: string | null): InputAuthority {
  const slot = controlSlotAuthorityAt(slotPathOf(node), 'Drive_FollowPosition');
  const channel = position ? store?.nameForPath(position) : null;
  if (slot === 'forced' || (channel && store?.isForced(channel))) return 'forced';
  return slot === 'live' || (channel && isSignalLiveControlled(channel)) ? 'live' : 'local';
}
function rigOf(robot: RVRobotIK): MotionRig {
  const axes = robot.getAxisDrives(), rail = externalAxisOf(robot)?.drive;
  let rig = rigs.get(robot);
  let unchanged = rig?.axes === axes && rig.rail === rail && rig.drives.length === axes.length + (rail ? 1 : 0);
  if (unchanged && rig) for (let i = 0; i < axes.length; i++) if (axes[i] !== rig.drives[i]) { unchanged = false; break; }
  if (unchanged && rig) return rig;
  const drives = rail ? [...axes, rail] : axes.slice();
  rig = { axes, rail, drives, externalDeclared: robot.externalAxisDeclared(), authorities: drives.map(drive => {
    const name = drive.name || drive.node.name;
    return { path: slotPathOf(drive.node),
      forcedSlot: { owner: 'forced', reason: `Forced control slot on '${name}'` },
      live: { owner: 'live', reason: `Live controller owns '${name}'` },
      liveInput: { owner: 'live', reason: `Live motion input on '${name}'` },
      forcedInput: { owner: 'forced', reason: `Forced motion input on '${name}'` } };
  }) };
  rigs.set(robot, rig); robotAuthorityWork.rigs++;
  return rig;
}
/** Stable arrays until axes/rail/configuration change, shared by editor and manual lifecycle. */
export function robotMotionDrives(robot: RVRobotIK): readonly RVDrive[] { return rigOf(robot).drives; }
export function robotMotionPaths(robot: RVRobotIK): readonly RVIKPath[] {
  const rig = rigOf(robot);
  return rig.paths ??= robot.getPaths();
}
/** A caller may exempt its own axis claim only, never another controller's. */
export function motionAuthorityOf(robot: RVRobotIK, self?: AxisOwner, externalCarriage = false): RobotMotionAuthority {
  robotAuthorityWork.checks++;
  if (isRemoteOwnershipActive()) return REMOTE;
  const rig = rigOf(robot);
  if (rig.externalDeclared && !rig.rail) {
    const reason = robot.externalAxisRefusal() ?? 'External axis is unresolved';
    if (rig.unresolved?.reason !== reason) rig.unresolved = { owner: 'unresolved', reason };
    return rig.unresolved;
  }
  const drives = rig.drives;
  let live: RobotMotionAuthority | undefined;
  for (let i = 0; i < drives.length; i++) {
    const drive = drives[i];
    if (externalCarriage && drive === rig.rail) continue;
    const cached = rig.authorities[i];
    const slot = controlSlotAuthorityAt(cached.path);
    if (slot === 'forced') return cached.forcedSlot;
    if (slot === 'live' || drive.liveControlled) live = cached.live;
    for (let j = 0; j < drive.driveBehaviors.length; j++) {
      const behavior = drive.driveBehaviors[j] as { motionInputAuthority?(): InputAuthority };
      const authority = behavior.motionInputAuthority?.();
      if (authority === 'forced') return cached.forcedInput;
      if (authority === 'live') live = cached.liveInput;
    }
  }
  if (live) return live;
  const group = robotTools.group?.ownerOf(robot);
  const groupId = group ? String((group as { runtimeKey?: string }).runtimeKey ?? 'MotionGroup') : undefined;
  for (let i = 0; i < drives.length; i++) {
    const drive = drives[i];
    if (externalCarriage && drive === rig.rail) continue;
    const owner = axisOwner(drive), cached = rig.authorities[i];
    if (owner === null || owner === self) continue;
    const kind = group ? 'motion-group' : 'claimed';
    if (cached.claimant !== owner || cached.claimed?.owner !== kind || cached.claimed?.groupId !== groupId) {
      const label = axisOwnerLabel(drive);
      cached.claimant = owner;
      cached.claimed = { owner: kind, groupId, claimant: owner, reason: `Axis '${drive.name || drive.node.name}' is claimed by '${label}'` };
    }
    return cached.claimed!;
  }
  if (group) {
    if (rig.groupId !== groupId) {
      rig.groupId = groupId;
      rig.group = { owner: 'motion-group', groupId, reason: `MotionGroup '${groupId}' owns the robot` };
    }
    return rig.group!;
  }
  return IDLE;
}
