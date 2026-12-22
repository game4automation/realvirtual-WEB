// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Per-occurrence editor sessions and path handoff. Only the RobotIK feature imports this body. */
import type { RVRobotIK } from './rv-robot-ik';
import type { RVIKPath } from './rv-ik-path';
import type { RVDrive } from './rv-drive';
import type { RVViewer } from '../rv-viewer';
import { pointKindsFor } from './rv-robot-point-kinds';
import { robotHoverContextOf } from './rv-robot-hover-context';
import type { PointEditCandidate } from './rv-robot-tools-types';
import type { RVIKTarget } from './rv-ik-target';
import type { IKEditCandidate } from './rv-external-axis-types';
import type { SelectionSnapshot } from './rv-selection-manager';
import type { NodeRegistry } from './rv-node-registry';
import type { RobotMotionRefusal } from './rv-robot-tools-types';
import { robotsForIKSelection } from './rv-ik-path';
import { isSerialChain } from './rv-ik-solver';
import { externalAxisOf } from './rv-external-axis-link';
import { axisOwner, claimAxes, releaseAxes, AxisOwnershipError, type AxisOwner } from './rv-axis-ownership';
import { invalidateRobotAuthority, motionAuthorityOf, robotMotionDrives, robotMotionPaths } from './rv-robot-motion-authority';
import { acquireRobotMotion, releaseRobotMotion } from './rv-robot-motion-epoch';
export { robotMotionDrives } from './rv-robot-motion-authority';

/** plan-2404 Phase 2c (C1/K3): the posing session's claim is an editor motion for bound followers; a blocked session
 *  that only shows the ghost never claims and never acquires. The release covers exactly the drives acquired (fix round
 *  3: a RobotIK.Axis edit in between must not strand the owner on an old axis); a no-op for a non-owner. */
function releaseSession(session: Session): void {
  releaseAxes(session.owner);
  const acquired = session.motionDrives;
  session.motionDrives = null;
  if (acquired) releaseRobotMotion(acquired, session.owner);
}

interface Session { candidate?: PointEditCandidate; robot: RVRobotIK; editor: object; owner: AxisOwner; yieldMotion(robot: RVRobotIK): void; blocked: boolean; editBlocked: boolean; reason?: string; editReason?: string; motionReason?: RobotMotionRefusal;
  /** The exact drives this session acquired as robot-motion owner (null: none). */
  motionDrives: readonly RVDrive[] | null }
const sessions = new Map<object, Map<RVRobotIK, Session>>();
const byRobot = new WeakMap<RVRobotIK, Session>();
const manual = new WeakMap<RVRobotIK, RobotMotionRefusal>();
const manualOwners = new WeakMap<RVRobotIK, AxisOwner>();
const chains = new WeakMap<RVRobotIK, RobotMotionRefusal>();
const pathReasons = new WeakMap<RVIKPath, RobotMotionRefusal>();
const authorityReasons = new WeakMap<object, RobotMotionRefusal>();
const resumable = new WeakSet<object>();
/** plan-2404 Phase 2c (K4/R2-3): the named reason a posing session was ended with by a takeover. */
const endReasons = new WeakMap<RVRobotIK, string>();
/** The named reason the last posing point-editor session of `robot` was ended with (a takeover), or undefined. */
export function pointEditorEndReason(robot: RVRobotIK): string | undefined { return endReasons.get(robot); }

export function robotMotionRefusal(robot: RVRobotIK, self?: AxisOwner, continuing = false, handingOffManual = false, externalCarriage = false): string | undefined {
  return robotMotionBusy(robot, self, continuing, handingOffManual, externalCarriage)?.reason;
}

export function robotMotionBusy(robot: RVRobotIK, self?: AxisOwner, continuing = false, handingOffManual = false, externalCarriage = false): RobotMotionRefusal | undefined {
  const motion = manual.get(robot);
  // Our manual session claims its axes too. That claim is Jog, while live,
  // forced, group and another controller's claims retain their own authority.
  const ownMotion = motion && !handingOffManual ? manualOwners.get(robot) : undefined;
  const authority = motionAuthorityOf(robot, ownMotion ?? self, externalCarriage);
  if (authority.owner !== 'none') {
    let refusal = authorityReasons.get(authority);
    if (!refusal) {
      refusal = { kind: authority.owner === 'motion-group' ? 'group' : authority.owner === 'live' ? 'live' : 'foreign', reason: authority.reason };
      authorityReasons.set(authority, refusal);
    }
    return refusal;
  }
  if (motion && !handingOffManual) return motion;
  const paths = robotMotionPaths(robot);
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    if (!path.PathIsActive) continue;
    let reason = pathReasons.get(path);
    if (!reason) { reason = { kind: 'path', reason: `IKPath '${path.node.name}' is running` }; pathReasons.set(path, reason); }
    return reason;
  }
  if (!continuing) return chains.get(robot);
  return undefined;
}

/** The document layer installs its existing persistence query; Node engine use needs no UI import. */
export const pointEditorDocument = { refusal: (): string | undefined => 'The document is not saveable' };

/** An unresolved rail blocks even a cold display solve; document access does not. */
export function robotPointDisplayRefusal(robot: RVRobotIK): string | undefined {
  return robot.externalAxisDeclared() && !externalAxisOf(robot)
    ? robot.externalAxisRefusal() ?? 'External axis is unresolved' : undefined;
}

/** Shared UI/command authoring gate. An unresolved rig cannot be edited via a ghost. */
export function robotPointEditRefusal(robot: RVRobotIK): string | undefined {
  return robotPointDisplayRefusal(robot) ?? pointEditorDocument.refusal();
}

export function pointEditorRefusal(robot: RVRobotIK, editor: object): string | undefined {
  const session = sessions.get(editor)?.get(robot);
  if (!session || byRobot.get(robot) !== session) return 'Point editor session is no longer active';
  session.editReason = robotPointEditRefusal(robot) ?? (session.candidate?.adapter.editRefusal(session.candidate) ?? undefined);
  session.motionReason = robotPointDisplayRefusal(robot) ? undefined : robotMotionBusy(robot, session.owner);
  const owner = session.candidate?.adapter.motionOwner(session.candidate);
  if (owner && owner !== 'free') session.motionReason = { kind: owner === 'group' ? 'group' : 'foreign', reason: 'Robot motion is owned' };
  return session.editReason ?? session.motionReason?.reason;
}

/** Authoring needs document access and a usable rig; motion ownership only forbids real posing. */
export function pointEditorEditRefusal(robot: RVRobotIK, editor: object): string | undefined {
  const session = sessions.get(editor)?.get(robot);
  if (!session || byRobot.get(robot) !== session) return 'Point editor session is no longer active';
  pointEditorRefusal(robot, editor);
  return session.editReason;
}

/** Read the PRE/idle validation result without repeating authority work in render. */
export function pointEditorMotionRefusal(robot: RVRobotIK, editor: object): RobotMotionRefusal | undefined {
  return sessions.get(editor)?.get(robot)?.motionReason;
}

export function releasePointEditor(editor: object): void {
  resumable.delete(editor);
  const entries = sessions.get(editor);
  if (!entries) return;
  for (const session of entries.values()) {
    releaseSession(session);
    if (byRobot.get(session.robot) === session) byRobot.delete(session.robot);
  }
  sessions.delete(editor);
}

/** Read-only hover resolution: the same point kinds and IK priority, without acquiring motion. */
export function pointHoverCandidate(registry: NodeRegistry, node: import('three').Object3D, viewer: RVViewer): IKEditCandidate | null {
  const context = robotHoverContextOf(registry, { node }, undefined, viewer);
  if (context?.candidate) return context.candidate;
  const point = context?.point, robot = context?.robot;
  const path = point && robot?.getPaths().find(path => path.targets.includes(point));
  return point && robot && path ? { kind: 'ik-target', node: point.node, target: point, robot, ikPath: path,
    drives: robot.getAxisDrives(), params: robot.getOpwParams() } : null;
}

/** Selection collection moved from the eager editor alongside the new session state. */
export function pointEditorSelection(registry: NodeRegistry, snap: SelectionSnapshot, editor: object,
  yieldMotion: (robot: RVRobotIK) => void, viewer?: RVViewer): IKEditCandidate[] {
  releasePointEditor(editor);
  const entries = new Map<RVRobotIK, Session>(); sessions.set(editor, entries);
  const candidates: IKEditCandidate[] = [];
  for (const path of snap.selectedPaths) {
    const node = registry.getNode(path);
    if (!node) continue;
    const ikRobots = robotsForIKSelection(registry, node);
    const extension = viewer ? pointKindsFor(viewer).candidate(node, ikRobots.some(robot => robot.getPaths().some(path => path.targets.some(t => t.node === node)))) : null;
    if (extension) candidates.push(extension);
    for (const robot of extension ? [extension.robot] : ikRobots) {
      if (entries.has(robot)) continue;
      const params = robot.getOpwParams(), drives = robot.getAxisDrives();
      if (!isSerialChain(robot.getJointChain()) && ((!params && !(robot.WristType === 'NonSpherical' && robot.hasToolTcp()) && !robot.getOpwAdapter()) || drives.length !== 6)) continue;
      // `end`: a takeover (K4/R2-3, rv-robot-motion-epoch.ts) yields exactly this posing session synchronously - its
      // claim and robot-motion record go at once, with the named reason - also when no PRE validation follows.
      const owner = { label: 'ik-target-edit', name: `Point editor '${robot.node.name}'`, end(reason: string): void {
        if (byRobot.get(robot) !== session || session.blocked) return;
        endReasons.set(robot, reason); yieldRobotPointEditor(robot);
      } };
      const session: Session = { candidate: extension ?? undefined, robot, editor, owner, yieldMotion, blocked: false, editBlocked: false, motionDrives: null };
      // Only a free robot's posing session claims axes. Busy authoring uses
      // the ghost and never claims or writes the real robot's drives.
      entries.set(robot, session);
      const previous = byRobot.get(robot);
      if (previous) {
        previous.yieldMotion(robot); releaseSession(previous);
        sessions.get(previous.editor)?.delete(robot);
      }
      byRobot.set(robot, session);
      session.reason = pointEditorRefusal(robot, editor);
      session.editBlocked = !!session.editReason;
      session.blocked = !!session.reason;
      if (!session.blocked) {
        try {
          const motionDrives = robotMotionDrives(robot);
          claimAxes(motionDrives, session.owner);
          acquireRobotMotion(motionDrives, session.owner, 'editor');
          session.motionDrives = motionDrives;
        } catch (e) {
          if (!(e instanceof AxisOwnershipError)) throw e;
          session.blocked = true;
        }
      }
      // A shared point is one editor candidate even when several paths use it.
      const targets = new Set<RVIKTarget>();
      for (const p of robot.getPaths()) for (const t of p.targets) {
        if (targets.has(t)) continue;
        targets.add(t);
        candidates.push({ kind: 'ik-target', node: t.node, robot, params, drives, target: t, ikPath: p });
      }
    }
  }
  return candidates;
}

/** Stops only this robot's editor, before the new controller's first write. */
export function yieldRobotPointEditor(robot: RVRobotIK): void {
  const session = byRobot.get(robot);
  if (!session) return;
  session.blocked = true;
  session.yieldMotion(robot);
  releaseSession(session);
}

export function pointEditorFrame(editor: object, refresh: () => void, robot?: RVRobotIK): string | undefined {
  const entries = sessions.get(editor);
  if (!entries) { refresh(); return; }
  // Validation already ran in PRE (or the idle frame). Render only consumes it.
  if (resumable.delete(editor)) refresh();
  return robot ? sessions.get(editor)?.get(robot)?.editReason : undefined;
}

/** Runs after binding application and before drive consumers, including an authority change in this tick. */
function validateSession(session: Session): void {
  const wasEditBlocked = session.editBlocked;
  session.reason = pointEditorRefusal(session.robot, session.editor);
  session.editBlocked = !!session.editReason;
  if ((!session.blocked && session.reason) || (!wasEditBlocked && session.editBlocked)) yieldRobotPointEditor(session.robot);
  else if ((session.blocked && !session.reason) || (wasEditBlocked && !session.editBlocked)) resumable.add(session.editor);
}
function validateEntries(entries: Map<RVRobotIK, Session>): void { entries.forEach(validateSession); }
export function validatePointEditors(): void {
  sessions.forEach(validateEntries);
}

export function startRobotPath(path: RVIKPath): string | undefined {
  const robot = path.robot;
  if (!robot) return;
  invalidateRobotAuthority(robot);
  const reason = robotMotionRefusal(robot, byRobot.get(robot)?.owner, true, false, path.CarriageFollowMode === 'External');
  if (reason) return reason;
  yieldRobotPointEditor(robot);
  if (path.LoopPath || path.nextPath) {
    chains.set(robot, { kind: 'chain', reason: `Path loop/chain of '${robot.node.name}' has ended or is paused; press Stop to edit points` });
  }
}
export function resetRobotPath(path: RVIKPath): void {
  if (path.robot) chains.delete(path.robot);
}
export function clearRobotPathChain(robot: RVRobotIK): void { chains.delete(robot); }
export function robotPathChainActive(robot: RVRobotIK): boolean { return chains.has(robot); }
export function setRobotManualActive(robot: RVRobotIK, kind?: string, owner?: AxisOwner): void {
  if (kind) {
    manual.set(robot, { kind: 'jog', reason: `${kind} is active on '${robot.node.name}'` });
    if (owner) manualOwners.set(robot, owner);
  } else { manual.delete(robot); manualOwners.delete(robot); }
}
export function editorOwnerOf(robot: RVRobotIK): AxisOwner | undefined { return byRobot.get(robot)?.owner; }
export function removeRobotPointEditor(robot: RVRobotIK): void {
  yieldRobotPointEditor(robot);
  const session = byRobot.get(robot);
  if (session) { sessions.get(session.editor)?.delete(robot); byRobot.delete(robot); }
  chains.delete(robot); manual.delete(robot); manualOwners.delete(robot);
}

/** Used by Stop: path cancellation may only touch drives that have no foreign claim. */
export function hasForeignAxisClaim(robot: RVRobotIK, self?: AxisOwner): boolean {
  return robotMotionDrives(robot).some(d => axisOwner(d) !== null && axisOwner(d) !== self);
}
