// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Manual-motion lifecycle and authority gate. The lazy command supplies its existing profile driver. */
import type { RVRobotIK } from './rv-robot-ik';
import { axisOwner, claimAxes, releaseAxes } from './rv-axis-ownership';
import { motionAuthorityOf } from './rv-robot-motion-authority';
import { isRemoteOwnershipActive } from './rv-slot-authority';
import { acquireRobotMotion, releaseRobotMotion, ROBOT_MOTION_TAKEOVER, takeOverRobotMotion } from './rv-robot-motion-epoch';
import {
  clearRobotPathChain, editorOwnerOf, robotMotionDrives, robotMotionRefusal,
  setRobotManualActive, yieldRobotPointEditor,
} from './rv-robot-point-editor';

export interface RobotManualMotion {
  readonly kind: 'goTo' | 'Jog';
  /** Exact component/occurrence identity, checked before every tick, also while paused. */
  present(): boolean;
  /** Profile driver: true means the real motion has ended and its session may release the axes. */
  step?(dt: number): boolean;
  /** Releases visual/runtime resources; must never write a pose. */
  release?(): void;
}
interface Session { robot: RVRobotIK; owner: object; motion: RobotManualMotion; drives: ReturnType<typeof robotMotionDrives> }
const sessions = new Map<RVRobotIK, Session>();
/** plan-2404 Phase 2c (K4/R2-3): the named reason the last session of a robot ended with, when one was given. */
const endReasons = new WeakMap<RVRobotIK, string>();

export function robotManualMotionOf(robot: RVRobotIK): Readonly<RobotManualMotion> | null { return sessions.get(robot)?.motion ?? null; }
/** The named reason the last manual session of `robot` ended with (e.g. `robot-motion-takeover: ...`), or undefined. */
export function robotManualMotionEndReason(robot: RVRobotIK): string | undefined { return endReasons.get(robot); }

/** A path may take over Jog synchronously; enablement must remain read-only. */
export function robotPathMotionRefusal(robot: RVRobotIK): string | undefined {
  const session = sessions.get(robot);
  const jog = session?.motion.kind === 'Jog';
  return robotMotionRefusal(robot, jog ? session.owner : editorOwnerOf(robot), false, jog);
}

export function beginRobotManualMotion(robot: RVRobotIK, motion: RobotManualMotion): string | undefined {
  const active = sessions.get(robot);
  if (active) return `${active.motion.kind} is active on '${robot.node.name}'`;
  const reason = robotMotionRefusal(robot, editorOwnerOf(robot));
  if (reason) return reason;
  if (!motion.present()) return 'Robot is no longer present';
  yieldRobotPointEditor(robot);
  // `end` lets a takeover (K4/R2-3, rv-robot-motion-epoch.ts) stop exactly this session with a named reason.
  const owner = { name: `${motion.kind} '${robot.node.name}'`, end: (reason: string) => stopRobotManualMotion(robot, reason) };
  const drives = robotMotionDrives(robot);
  try { claimAxes(drives, owner); }
  catch (e) { return e instanceof Error ? e.message : String(e); }
  endReasons.delete(robot);
  sessions.set(robot, { robot, owner, motion, drives });
  // plan-2404 Phase 2c (K1): the session owns the robot axes for every bound position follower.
  acquireRobotMotion(drives, owner, 'editor');
  setRobotManualActive(robot, motion.kind, owner);
}

export function stopRobotManualMotion(robot: RVRobotIK, reason?: string): void {
  const session = sessions.get(robot);
  if (!session) return;
  // Remove first: cleanup may re-enter Stop, but cannot free a replacement session.
  sessions.delete(robot); setRobotManualActive(robot);
  if (reason) endReasons.set(robot, reason);
  for (const drive of session.drives) if (axisOwner(drive) === session.owner) {
    drive.stop(); drive.positionOverwrite = false; drive.targetPosition = drive.currentPosition;
  }
  releaseAxes(session.owner);
  // plan-2404 Phase 2c (K1): synchronous release; a follower holds the actual pose at its next update (C3).
  releaseRobotMotion(session.drives, session.owner);
  session.motion.release?.();
}

/** dt=null checks ownership/removal without advancing a paused motion. */
function stepSession(this: number | null, session: Session): void {
  const robot = session.robot, current = robotMotionDrives(robot), authority = motionAuthorityOf(robot, session.owner);
  // K4/R2-3: a live/force/remote acquisition ends the session with a named reason, in
  // this PRE pass before the drive loop; the reason string is built only on that event.
  if ((authority.owner === 'live' || authority.owner === 'forced')
    && takeOverRobotMotion(session.drives, ROBOT_MOTION_TAKEOVER + authority.reason, !isRemoteOwnershipActive())) return;
  let valid = session.motion.present() && authority.owner === 'none'
    && session.drives.length === current.length;
  if (valid) for (let i = 0; i < current.length; i++) {
    if (session.drives[i] !== current[i] || axisOwner(current[i]) !== session.owner) { valid = false; break; }
  }
  if (!valid || (this !== null && session.motion.step?.(this))) stopRobotManualMotion(robot);
}
export function stepRobotManualMotions(dt: number | null): void {
  // Map.forEach avoids iterator tuples; the primitive thisArg carries dt without a closure.
  sessions.forEach(stepSession, dt);
}

function validateSessionPresence(session: Session): void {
  if (!session.motion.present()) stopRobotManualMotion(session.robot);
}
/** Removal can happen after PRE; check presence again before rendering without another authority/profile tick. */
export function validateRobotManualMotionPresence(): void {
  sessions.forEach(validateSessionPresence);
}

export function stopAllRobotManualMotions(): void {
  for (const robot of sessions.keys()) stopRobotManualMotion(robot);
}

export function stopRobotMotion(robot: RVRobotIK): void {
  stopRobotManualMotion(robot);
  for (const path of robot.getPaths()) path.cancel();
  clearRobotPathChain(robot);
}
