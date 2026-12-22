// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVDrive, IDriveBehavior } from '../../core/engine/rv-drive';

import { getComponentInstances } from '../../core/engine/rv-component-registry';
import { RVDriveDestinationMotor } from '../../core/engine/rv-drive-destination-motor';
import { RVDriveSimple } from '../../core/engine/rv-drive-simple';
import { RVDriveSpeed } from '../../core/engine/rv-drive-speed';
import { RVDriveCylinder } from '../../core/engine/rv-drive-cylinder';
import { RVDriveGear } from '../../core/engine/rv-drive-gear';
import { RVDriveFollowPosition } from '../../core/engine/rv-drive-follow-position';
import { RVErraticDriver } from '../../core/engine/rv-erratic';
import { RVDriveContinousDestination } from '../../core/engine/rv-drive-continous-destination';
import { RVDrivePositionSwitch } from '../../core/engine/rv-drive-position-switch';
import { axesOf, axisOwner, releaseAxes, type AxisOwner } from '../../core/engine/rv-axis-ownership';
import { editorMotionDrive, editorMotionOwnerName, followerReleasePending, installFollowerHandover, rebaseFollowerMotion } from '../../core/engine/rv-robot-motion-epoch';

export type DriveRunState = Record<string, boolean | number | null>;

/** Declared primitive state only; preserve NaN, infinities and signed zero. */
export function captureKeys(owner: object, keys: readonly string[]): DriveRunState {
  const state: DriveRunState = {};
  for (const key of keys) {
    const value = (owner as Record<string, unknown>)[key];
    if (value !== null && typeof value !== 'boolean' && typeof value !== 'number') {
      throw new Error(`Non-primitive run state: ${key}`);
    }
    state[key] = value;
  }
  return state;
}

export function restoreKeys(owner: object, keys: readonly string[], state: DriveRunState): void {
  const copy = captureKeys(state, keys);
  for (const key of keys) (owner as DriveRunState)[key] = copy[key];
}

export interface DriveStateDeclaration {
  readonly stateKeys: readonly string[];
  readonly services: readonly string[];
}

/** Epoch-free follower state. Older v2 records omit all four fields. */
export const FOLLOWER_HANDOVER_KEYS = ['handoverPending', 'handoverHold', 'handoverScale', 'handoverOffset'] as const;

// Tick claims/change/arrival are transient; other services are config, refs and scratch.
export const DRIVE_STATE: Readonly<Record<string, DriveStateDeclaration>> = {
  'Drive': {
    stateKeys: [
      'TargetSpeed', 'Acceleration', 'UseAcceleration', 'liveControlled', 'currentPosition', 'currentSpeed',
      'targetPosition', 'targetSpeed', 'isRunning', '_moveSign', 'jogForward', 'jogBackward',
      'positionOverwrite', '_prevOverwritePos', '_overwritePrimed', 'commandedPosition', 'followingError', 'actualTorque',
      'saturated', 'stepTravel', 'travelOdometer', 'discontinuityRev', '_motionLastPos', '_stepWrap',
      '_wasJogging', '_stoppingJog', '_smoothPlanned', '_smoothPlanTarget', '_smoothEffectiveTarget',
      '_smoothLimitsDirty', '_smoothJogDir', '_smoothRebasePending', '_smoothJogBlocked', '_smoothRejected',
    ],
    services: [
      // Loader readiness and the diagnostic step counter are live services, never restored simulation state.
      'initialized', 'updateCount',
      'node', 'name', 'isOwner', 'eventDrivenFeedback', 'onCommand', 'arrivedThisUpdate', '_initialConfig', 'Direction',
      'ReverseDirection', 'Offset', 'StartPosition', 'UseLimits', 'LowerLimit', 'UpperLimit', 'JogForward',
      'JogBackward', 'SmoothAcceleration', 'Jerk', 'SpeedOverride', 'JumpToLowerLimitOnUpperLimit', 'Behaviors',
      'BehaviorExtras', 'isRotary', 'basePosition', 'baseQuaternion', '_isTransportSurface',
      'positionClaimedThisTick', 'arrivalTolerance', 'dynamicAxis', '_smoothHandle', '_smoothSnapshot',
      '_smoothState', 'driveBehaviors', 'afterUpdateCallbacks', 'behaviorChangedThisTick', 'axis',
      'controllerScale', '_motionBlocks',
      // plan-2561: owner-scoped IKPath playback holds. core.ik refuses Hold
      // bindings until their complete snapshot DTO is supplied in R3.
      '_motionHolds',
      // plan-2404 Phase 2c (R2-2): the authoritative robot-motion counter is never restored. A restore rebases the
      // follower onto it (rebaseFollowerMotion, rv-robot-motion-epoch.ts) and core.ik retires its own owner changes.
      'robotMotion',
    ],
  },
  'Drive_DestinationMotor': {
    stateKeys: ['startDriveValue'],
    services: [
      'initialRunState', 'node', 'isOwner', 'liveControlled', 'StartDrive', 'Destination', 'TargetSpeed',
      'Acceleration', 'IsAtPosition', 'IsAtSpeed', 'IsAtDestination', 'IsDriving', 'CurrentPositionScale',
      'CurrentPositionOffset', 'ScaleFeedbackPosition', 'feedbackCb', 'drive', 'feedbackListeners',
      'inputUnsubs',
    ],
  },
  'Drive_Simple': {
    stateKeys: ['_enabled', '_forward', '_backward'],
    services: [
      'initialRunState', 'node', 'isOwner', 'Speed', 'Accelaration', 'Forward', 'Backward', 'IsAtPosition',
      'IsAtSpeed', 'IsDriving', 'Enable', 'ScaleSpeed', 'CurrentPositionScale', 'CurrentPositionOffset',
      'ScaleFeedbackPosition', 'liveControlled', 'feedbackCb', 'drive', 'feedbackListeners', 'inputUnsubs',
    ],
  },
  'Drive_Speed': {
    stateKeys: ['TargetSpeed', 'Acceleration'],
    services: [
      'node', 'isOwner', 'SignalTargetSpeed', 'SignalAcceleration', 'SignalCurrentSpeed',
      'SignalCurrentPosition', 'SignalIsDriving', 'CurrentPositionScale', 'CurrentPositionOffset',
      'ScaleFeedbackPosition', 'drive', 'signalStore', 'signalWriter', 'initialRunState', 'feedbackCb',
    ],
  },
  'Drive_Cylinder': {
    stateKeys: [
      '_enabled', '_pendingTarget', '_pendingTime', '_outLevel', '_inLevel', 'previousOut', 'previousIn',
    ],
    services: [
      'initialRunState', 'node', 'isOwner', 'liveControlled', 'MinPos', 'MaxPos', 'TimeOut', 'TimeIn',
      'OneBitCylinder', 'InvertOutputLogic', 'Mode', 'Out', 'In', 'IsOut', 'IsIn', 'IsMax', 'IsMin',
      'IsMovingOut', 'IsMovingIn', 'Enable', 'drive', '_home', 'writeMovingFeedback', '_writeAllFeedback',
      '_offSimStart', 'feedbackCb', 'feedbackListeners', 'inputUnsubs', 'forceEndpointFeedback',
      // plan-2590: the behaviour modifier belongs to its owner (training plugin), which
      // reinstalls it on scenario activation; a reset keeps it, a snapshot never carries it.
      // The flags and the frozen valve position derive from it and are re-captured on
      // every modifier change; the per-slot write cache is re-seeded by the full
      // feedback write that each modifier change performs. `_modifierClosed` is lifecycle
      // (set by dispose), never run state.
      '_modifier', '_appliedFreeze', '_appliedGateOut', '_appliedGateIn', '_frozenOut', '_frozenIn',
      '_previousSlot', '_modifierClosed',
    ],
  },
  'Drive_Gear': {
    stateKeys: [],
    services: [
      'node', 'isOwner', 'MasterDrive', 'GearFactor', 'Offset', 'drive', 'master',
    ],
  },
  'Drive_FollowPosition': {
    // v2 continuation state includes direct-command usage even after neutralization.
    stateKeys: ['directPosition', 'holdPosition', 'wasLive', 'resumeOnLocalWrite', 'enabled', 'hasDirectCommand',
      ...FOLLOWER_HANDOVER_KEYS],
    services: [
      'node', 'isOwner', 'Position', 'CurrentPosition', 'InHome', 'InWork', 'Enable', 'Offset', 'Scale',
      'CurrentPositionScale', 'ScaleFeedbackPosition', 'HomePosition', 'WorkPosition', 'PositionTolerance',
      'drive', 'signalStore', 'signalWriter', 'positionSignalName', 'unsubscribeEnable', 'feedbackCb', 'feedbackListeners',
      'liveControlled', 'controlUnsubs',
      // plan-2404 Phase 2c: the consumed epoch is never snapshotted (rebased on the live counter after restore).
      'handoverSeen',
    ],
  },
  'Drive_ErraticPosition': {
    stateKeys: ['driving', 'destPos', 'movingToZero'],
    services: [
      'node', 'isOwner', 'MinPos', 'MaxPos', 'Speed', 'IterateBetweenMaxAndMin',
      'SignalEnable', 'drive', 'signalStore', 'random', 'tolerance',
    ],
  },
  'Drive_ContinousDestination': {
    stateKeys: ['Destination', 'TargetSpeed', 'Acceleration', 'destinationBefore'],
    services: [
      'initialRunState', 'node', 'isOwner', 'SignalDestination', 'SignalAcceleration', 'SignalTargetSpeed',
      'SignalIsAtPosition', 'SignalIsAtSpeed', 'SignalIsAtDestination', 'SignalIsDriving',
      'CurrentPositionScale', 'CurrentPositionOffset', 'ScaleFeedbackPosition', 'drive', 'signalStore',
      'signalWriter',
    ],
  },
  'Drive_PositionSwitch': {
    stateKeys: [],
    services: [
      'node', 'isOwner', 'OutputSignal', 'InvertAreas', 'PositionOffset', 'drive', 'signalWriter', 'areas',
      'feedbackCb',
    ],
  },
};

export const RUN_STATE_KEYS = DRIVE_STATE.Drive.stateKeys;
export const RUN_STATE_SERVICES = DRIVE_STATE.Drive.services;

const behaviorTypes = [
  [RVDriveDestinationMotor, 'Drive_DestinationMotor'], [RVDriveSimple, 'Drive_Simple'],
  [RVDriveSpeed, 'Drive_Speed'], [RVDriveCylinder, 'Drive_Cylinder'], [RVDriveGear, 'Drive_Gear'],
  [RVDriveFollowPosition, 'Drive_FollowPosition'], [RVErraticDriver, 'Drive_ErraticPosition'],
  [RVDriveContinousDestination, 'Drive_ContinousDestination'], [RVDrivePositionSwitch, 'Drive_PositionSwitch'],
] as const;

/** Snapshot knowledge stays in the lazy DES graph. */
export function behaviorSnapshotType(owner: object): string | undefined {
  return behaviorTypes.find(([Type]) => owner instanceof Type)?.[1];
}

/** Functions attached by bind contexts/decorators are services, never state. */
function withOwnServices(owner: object, declaration: DriveStateDeclaration, config: readonly string[] = []): DriveStateDeclaration {
  const services = new Set(declaration.services);
  for (const key of Object.getOwnPropertyNames(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key)!;
    if (!declaration.stateKeys.includes(key) && (typeof descriptor.value === 'function' || config.includes(key))) services.add(key);
  }
  return { stateKeys: declaration.stateKeys, services: [...services] };
}

export function driveRunStateDeclaration(drive: RVDrive): DriveStateDeclaration {
  // applySchema copies this authored field; commands/live edits write targetPosition.
  return withOwnServices(drive, DRIVE_STATE.Drive, ['TargetPosition']);
}

export function runStateDeclaration(owner: object): DriveStateDeclaration {
  const type = behaviorSnapshotType(owner);
  if (!type) throw new Error('drive behavior without snapshot state: ' + owner.constructor.name);
  return withOwnServices(owner, DRIVE_STATE[type]);
}

/** Older v2 followers have no direct-command history. Records without
 *  handover keys also migrate to "no handover in progress" at the current settings.
 *  All other missing/extra keys and malformed values still fail exact validation. */
export function migrateBehaviorState(owner: object, state: DriveRunState): DriveRunState {
  if (!(owner instanceof RVDriveFollowPosition) || !state || typeof state !== 'object' || Array.isArray(state)) return state;
  if (!Object.hasOwn(state, 'hasDirectCommand')) state = { ...state, hasDirectCommand: false };
  if (FOLLOWER_HANDOVER_KEYS.some(k => Object.hasOwn(state, k))) return state;
  return { ...state, handoverPending: false, handoverHold: false, handoverScale: owner.Scale, handoverOffset: owner.Offset };
}

/** Stable node registration order; adapters never enter the motion behavior loop. */
export function driveSignalAdapters(drive: { readonly node?: RVDrive['node'] }): IDriveBehavior[] {
  return drive.node ? getComponentInstances(drive.node).filter((owner): owner is RVDriveDestinationMotor | RVDriveSimple | RVDriveCylinder =>
    owner instanceof RVDriveDestinationMotor || owner instanceof RVDriveSimple || owner instanceof RVDriveCylinder) : [];
}

export function driveStateOwners(drive: RVDrive): readonly IDriveBehavior[] {
  return [...drive.driveBehaviors, ...driveSignalAdapters(drive)];
}

/** plan-2404 Phase 2c (K7): the named refusal of a snapshot while an editor motion (goTo, Jog) owns a robot axis. */
export const ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED = 'ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED';

/**
 * The named refusal of a capture OR a restore while an editor motion (goTo/Jog session) owns a robot axis. An editor
 * session is not simulation state (its profile and claim live outside every participant) and a restore would release
 * its claim under it (the owners holding one of the viewer's drives) while the session and its epoch owner stay alive.
 * Editor sessions in another viewer are outside that scope and keep their claims. Checked before any mutation
 * (DESRunner._robotEditorMotionGate) and again per drive at capture. An IK path owner is carried by core.ik.
 */
export function robotEditorMotionRefusal(drives: Iterable<RVDrive>): string | null {
  const drive = editorMotionDrive(drives);
  // Fix round 3: the refusal names the owner (Jog/goTo session or the posing point editor); it reaches the Problems
  // list through DESRunner._snapshotFailure (code des-snapshot-unsupported-component, detail with this text).
  return drive ? `${ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED}: robot axis '${drive.name || drive.node.name}' is moved by `
    + `${editorMotionOwnerName(drive)}; stop it first (end the goTo/Jog or deselect the point)` : null;
}

/** plan-2404 Phase 2c: every drive a DES run of one viewer can touch (its collected, topology-host, core.desHost and
 *  cycle-claimed drives) - the scope of the capture/restore entry gate and of the restore-time axis release. */
export function snapshotScopeDrives(...lists: ReadonlyArray<Iterable<object> | undefined>): Set<RVDrive> {
  const scope = new Set<RVDrive>();
  for (const list of lists) for (const drive of list ?? []) scope.add(drive as RVDrive);
  return scope;
}

/** An axis owner of `scope` that also holds a drive outside it (another viewer on the page), named; else null. The
 *  restore releases owners whole, so such an owner would lose its foreign claim. */
function foreignAxisClaim(scope: ReadonlySet<RVDrive>): string | null {
  const seen = new Set<AxisOwner>();
  for (const drive of scope) {
    const owner = axisOwner(drive);
    if (owner === null || seen.has(owner)) continue;
    seen.add(owner);
    for (const other of axesOf(owner) ?? []) {
      if (scope.has(other)) continue;
      const label = typeof owner === 'object' && 'name' in owner ? String((owner as { name: unknown }).name) : String(owner);
      return `axis owner '${label}' also holds '${other.name || other.node.name}' outside this run (another viewer); `
        + 'a capture or restore would release it - release that owner first';
    }
  }
  return null;
}

/** The entry refusal of capture and restore (DESRunner._robotEditorMotionGate), read-only: an editor motion in scope
 *  (robotEditorMotionRefusal), or an axis owner reaching outside the scope (foreignAxisClaim). */
export function snapshotEntryRefusal(scope: ReadonlySet<RVDrive>): string | null {
  return robotEditorMotionRefusal(scope) ?? foreignAxisClaim(scope);
}

/** Restore: release the owners holding one of `scope`, each with all its axes (the entry gate refused owners that
 *  also hold a foreign drive). Never the module-global releaseAllAxes: an editor session in another viewer keeps its
 *  axes. */
export function releaseScopeOwners(scope: ReadonlySet<RVDrive>): void {
  const owners = new Set<AxisOwner>();
  for (const drive of scope) {
    const owner = axisOwner(drive);
    if (owner !== null) owners.add(owner);
  }
  for (const owner of owners) releaseAxes(owner);
}

export function captureRunState(drive: RVDrive): DriveRunState {
  if (drive.usesSmoothCore()) throw new Error('smooth-motion drive ' + drive.name);
  const refusal = robotEditorMotionRefusal([drive]);
  if (refusal) throw Object.assign(new Error(refusal), { code: ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED });
  return captureKeys(drive, RUN_STATE_KEYS);
}

/** Declared behavior state. A follower's pending flag is completed from the live epoch (R2-2). */
export function captureBehaviorState(owner: IDriveBehavior): DriveRunState {
  const state = captureKeys(owner, runStateDeclaration(owner).stateKeys);
  if (owner instanceof RVDriveFollowPosition && followerReleasePending(owner)) {
    state.handoverPending = true;
  }
  return state;
}

/** After the declared keys were restored, rebase the follower on the live authoritative counter (R2-2) and
 *  install the handover seam, so the restored hold/pending is processed even when RobotIK never activated here. */
export function restoreBehaviorState(owner: IDriveBehavior, state: DriveRunState): void {
  restoreKeys(owner, runStateDeclaration(owner).stateKeys, state);
  if (owner instanceof RVDriveFollowPosition) {
    rebaseFollowerMotion(owner);
    installFollowerHandover();
  }
}

export function restoreRunState(drive: RVDrive, state: DriveRunState): void {
  restoreKeys(drive, RUN_STATE_KEYS, state);
  drive.applyToNode();
}
