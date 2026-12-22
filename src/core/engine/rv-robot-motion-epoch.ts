// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2404 Phase 2c: robot-motion handover between IK/editor motion and a bound Drive_FollowPosition.
 *
 * Lifecycle (K1), recorded SYNCHRONOUSLY at every acquisition and release on the drives themselves
 * (`RVDrive.robotMotion`, type in rv-robot-tools-types.ts):
 * - `epoch` rises on acquisition AND release, so a follower that never ran while the robot owned the axis (the
 *   overwrite branch of RVDrive.update() skips behaviors, a manual claim ends between two updates) still sees at its
 *   next update that a robot motion happened, and holds the actual pose (C3).
 * - `retired` marks transitions that must not start a hold: the end of a simulation reset transaction (R2-1) and a
 *   DES restore (R2-2). Active owners are untouched, so an acquisition of the restart stays an owner.
 * - A release records the K6 settings baseline (Scale, Offset) on the drive's followers, so a settings change
 *   between the release and the follower's next update is still a resume.
 *
 * Owners include IK paths, editor sessions (goTo, Jog, moveTcp, the posing point editor), virtual PLC groups
 * (`plc`) and DES RobotHandling cycles (`des`). A live, forced or remote acquisition of an owned axis ends path and editor motions with a
 * named reason (takeOverRobotMotion, K4/R2-3); leaving a remote session rebases (rebaseRobotMotion).
 *
 * Follower decisions (C3/K6) and the DES helpers (R2-2) live here as well. The state lives on the per-viewer drives
 * and followers, never in this module (tier-boundary 5/7, plugins 4). Loaded with component:RobotIK (feature body,
 * lazy manual motion) or with the lazy DES drive state; the eager core reaches the decisions only through the
 * stateless seam `robotTools.handover` (installFollowerHandover).
 */
import type { RVDrive } from './rv-drive';
import type { RVIKPath } from './rv-ik-path';
import type { FollowerHandoverPort, RobotMotionOwnerKind } from './rv-robot-tools-types';
import { RVDriveFollowPosition } from './rv-drive-follow-position';
import { robotTools } from './rv-robot-tools-port';
import { axisOwner, isAnyAxisOwned } from './rv-axis-ownership';

/** K6: the settings a transition hands over with (set at acquisition and again at release); checked when the follower
 *  consumes the transition, so a change between the release and that update is still seen. */
function recordSettingsBaseline(drive: RVDrive): void {
  const behaviors = drive.driveBehaviors;
  for (let i = 0; i < behaviors.length; i++) {
    const behavior = behaviors[i];
    if (!(behavior instanceof RVDriveFollowPosition)) continue;
    behavior.handoverScale = behavior.Scale;
    behavior.handoverOffset = behavior.Offset;
  }
}

/** `owner` starts moving these axes; idempotent per owner and drive. Whoever owns an axis also brings the follower
 *  decisions: the stateless seam is installed here (stage 2: the DES RobotHandling acquires without RobotIK tools). */
export function acquireRobotMotion(drives: readonly RVDrive[], owner: unknown, kind: RobotMotionOwnerKind): void {
  installFollowerHandover();
  for (let i = 0; i < drives.length; i++) {
    const drive = drives[i], motion = drive.robotMotion ??= { epoch: 0, retired: 0, owners: new Map() };
    if (motion.owners.has(owner)) continue;
    motion.owners.set(owner, kind);
    motion.epoch++;
    recordSettingsBaseline(drive);
  }
}

/** `owner` stops moving these axes (finished, stopped, failed, reset, cancelled); a no-op for a non-owner. */
export function releaseRobotMotion(drives: readonly RVDrive[], owner: unknown): void {
  for (let i = 0; i < drives.length; i++) {
    const drive = drives[i], motion = drive.robotMotion;
    if (!motion || !motion.owners.delete(owner)) continue;
    motion.epoch++;
    recordSettingsBaseline(drive);
  }
}

/** Every transition recorded so far is retired: it starts no follower hold. Active owners stay owners. */
export function retireRobotMotion(drives: readonly RVDrive[]): void {
  for (let i = 0; i < drives.length; i++) {
    const motion = drives[i].robotMotion;
    // Narrow hosts may pass drive-like fakes without the field: absent and null both mean "never moved".
    if (motion) motion.retired = motion.epoch;
  }
}

// ── IK path runs (K1) ────────────────────────────────────────────────────────────────────────────────────────────

/** An IK path run owns `drives` (RobotIK.Axis drives + rail, K2) or released what it held (null). */
export function setPathMotion(path: RVIKPath, drives: readonly RVDrive[] | null): void {
  if (drives !== null) {
    if (path.motionDrives !== null) return;
    path.motionDrives = drives;
    acquireRobotMotion(drives, path, 'path');
  } else if (path.motionDrives !== null) {
    const held = path.motionDrives;
    path.motionDrives = null;
    releaseRobotMotion(held, path);
  }
}

/** R2-2: a DES restore (core.ik) wrote PathIsActive directly. Align the owner with it and retire the change - a
 *  restore is no handover; the followers carry their own restored handover state. */
export function reconcilePathMotion(path: RVIKPath, ownedDrives: readonly RVDrive[]): void {
  path.reportPause(path.PathIsActive && isAnyAxisOwned(ownedDrives));
  const before = path.motionDrives;
  setPathMotion(path, path.PathIsActive ? ownedDrives : null);
  if (before && before !== ownedDrives) retireRobotMotion(before);
  retireRobotMotion(ownedDrives);
}

// ── Follower decisions (C3/K6) ───────────────────────────────────────────────────────────────────────────────────

function endHold(f: RVDriveFollowPosition): void {
  if (!f.handoverHold) return;
  f.handoverHold = false;
  f.holdPosition = null;
}

function settingsChanged(f: RVDriveFollowPosition): boolean {
  return f.Scale !== f.handoverScale || f.Offset !== f.handoverOffset;
}

/**
 * In the follower's update; true while a robot motion owns the axis. A release since the last consumed epoch, seen or
 * not, starts a hold at the ACTUAL pose (C3) unless the settings changed against the release baseline (K6); retired
 * transitions start none. Live/force keep their precedence and clear the handover.
 */
function followerUpdate(f: RVDriveFollowPosition, drive: RVDrive, external: boolean): boolean {
  const motion = drive.robotMotion, epoch = motion?.epoch ?? 0;
  if (motion !== null && f.handoverSeen < motion.retired) f.handoverSeen = motion.retired;
  if (external || (motion !== null && motion.owners.size > 0)) {
    f.handoverSeen = epoch;
    f.handoverPending = false;
    endHold(f);
    return !external;
  }
  if (f.handoverPending || f.handoverSeen !== epoch) {
    f.handoverSeen = epoch;
    f.handoverPending = false;
    // A transition always replaces an earlier hold: a motion started FROM a hold under positionOverwrite never ran
    // this update, so that old hold and its pose are still set here. Unchanged settings hold the new actual pose,
    // changed settings resume (K6) - never the old held pose.
    endHold(f);
    if (!settingsChanged(f)) {
      f.handoverHold = true;
      f.holdPosition = drive.currentPosition;
      f.resumeOnLocalWrite = false;
    }
  } else if (f.handoverHold && settingsChanged(f)) endHold(f);
  return false;
}

/** K6: an accepted write on Position, or Enable false -> true, after a release resumes; a write while a robot motion
 *  still owns the axis is no resume edge. Also consumes a release the follower has not seen yet. */
function followerResume(f: RVDriveFollowPosition): void {
  const motion = f.followedDrive?.robotMotion ?? null;
  if (motion === null && !f.handoverHold && !f.handoverPending) return;
  if (motion !== null && motion.owners.size > 0) return;
  f.handoverSeen = Math.max(f.handoverSeen, motion?.epoch ?? 0);
  f.handoverPending = false;
  endHold(f);
}

// ── Takeover by an external authority (K4 live/force, R2-3 remote session) ───────────────────────────────────────────

/** The named reason prefix of a motion ended by a takeover (run event / manual end reason). */
export const ROBOT_MOTION_TAKEOVER = 'robot-motion-takeover: ';

/** R2-3: a new base on these axes - every recorded transition retired, no follower hold or pending release left. */
export function rebaseRobotMotion(drives: readonly RVDrive[]): void {
  retireRobotMotion(drives);
  for (let i = 0; i < drives.length; i++) {
    // Narrow hosts (multiuser test doubles) may pass drive-like objects without behaviors.
    const drive = drives[i], behaviors = drive.driveBehaviors ?? [];
    for (let j = 0; j < behaviors.length; j++) {
      const f = behaviors[j];
      if (!(f instanceof RVDriveFollowPosition)) continue;
      f.handoverPending = false;
      endHold(f);
      f.handoverSeen = drive.robotMotion?.epoch ?? 0;
    }
  }
}

/**
 * K4/R2-3: an external authority acquired one of these axes while a path or an editor motion owns it. Each such owner
 * ends with the named `reason` (a path through cancelWithReason, which keeps live/forced commands; an editor session
 * through its own `end`), the kinematic overwrite it left on an unclaimed axis is freed at once - the caller runs
 * before the drive loop, so the slot's simulation consumer sees the external value in this tick (signals 5) - and the
 * transitions are retired: a takeover is no handover, the follower continues with its existing live logic. A DES
 * RobotHandling owner is DES state and stays. Event-time only (never in an idle tick).
 */
export function takeOverRobotMotion(drives: readonly RVDrive[], reason: string, preservePlc = false): boolean {
  if (preservePlc) for (const drive of drives) {
    const owners = drive.robotMotion?.owners;
    if (owners) for (const kind of owners.values()) if (kind === 'plc') return false;
  }
  const ended: Array<[unknown, RobotMotionOwnerKind]> = [], touched: RVDrive[] = [];
  for (let i = 0; i < drives.length; i++) {
    const owners = drives[i].robotMotion?.owners;
    if (!owners) continue;
    let mine = false;
    for (const entry of owners) {
      if (entry[1] === 'des') continue;
      mine = true;
      if (!ended.some(e => e[0] === entry[0])) ended.push(entry);
    }
    if (mine) touched.push(drives[i]);
  }
  if (ended.length === 0) return false;
  for (const [owner, kind] of ended) {
    if (kind === 'path') {
      const path = owner as RVIKPath, held = path.motionDrives;
      path.cancelWithReason(reason, true);
      // Without the RobotIK tools port the reset cannot reach pathMotion; release here (idempotent).
      if (held) setPathMotion(path, null);
    } else {
      (owner as { end?(reason: string): void }).end?.(reason);
    }
  }
  for (const drive of touched) if (!drive.dynamicAxis && axisOwner(drive) === null) drive.positionOverwrite = false;
  rebaseRobotMotion(drives);
  return true;
}

export const followerHandoverPort: FollowerHandoverPort = {
  update: followerUpdate, resume: followerResume, takeover: takeOverRobotMotion, rebase: rebaseRobotMotion,
};

/**
 * Installs the stateless handover decisions on their own seam `robotTools.handover`, independent of the RobotIK tools
 * port. Called by the RobotIK feature activation AND by every DES restore of follower state (rv-des-drive-state.ts
 * imports this module statically, so there is no async gap): a restored hold/pending works without RobotIK and across
 * a RobotIK deactivate/activate. Idempotent; the seam carries no state, so it is never cleared (plugins 3/4).
 */
export function installFollowerHandover(): void {
  robotTools.handover ??= followerHandoverPort;
}

// ── DES snapshot helpers (R2-2), used by the lazy DES drive participant ─────────────────────────────────────────────

/** Capture: a release this follower has not consumed yet completes the epoch-free `handoverPending`. */
export function followerReleasePending(f: RVDriveFollowPosition): boolean {
  const motion = f.followedDrive?.robotMotion ?? null;
  return motion !== null && motion.owners.size === 0 && Math.max(f.handoverSeen, motion.retired) !== motion.epoch;
}

/** Restore: the restored epoch-free state stays (pending, hold, baseline); the consumed epoch follows the live
 *  authoritative counter, so intervening robot motions of the live run are never replayed as a handover. */
export function rebaseFollowerMotion(f: RVDriveFollowPosition): void {
  f.handoverSeen = f.followedDrive?.robotMotion?.epoch ?? 0;
}

/** The first editor owner (goTo/Jog session) of any of these drives, or null. */
/** Fix round 3: the name of the first editor owner of `drive` (goTo/Jog session, posing point editor), for the named
 *  snapshot refusal; undefined without one. */
export function editorMotionOwnerName(drive: RVDrive): string | undefined {
  const motion = drive.robotMotion;
  if (motion) for (const [owner, kind] of motion.owners) {
    if (kind === 'editor') return String((owner as { name?: unknown } | null)?.name ?? 'an editor motion');
  }
  return undefined;
}

export function editorMotionDrive(drives: Iterable<RVDrive>): RVDrive | null {
  for (const drive of drives) {
    const motion = drive.robotMotion;
    if (motion && motion.owners.size > 0) for (const kind of motion.owners.values()) if (kind === 'editor') return drive;
  }
  return null;
}
