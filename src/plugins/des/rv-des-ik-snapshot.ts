// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D, Quaternion, Vector3 } from 'three';
import { Matrix4 } from 'three';
import { IKPathMotionSnapshot, linAvailable, type IKPathTargetCursor, type RVIKPath } from '../../core/engine/rv-ik-path';
import type { RVRobotIK } from '../../core/engine/rv-robot-ik';
import type { NodeRegistry } from '../../core/engine/rv-node-registry';
import type { RVIKTarget } from '../../core/engine/rv-ik-target';
import type { RVDrive } from '../../core/engine/rv-drive';
import type { PathBlendRun } from '../../core/engine/rv-path-blend-port';
import { isDynamicAxis } from '../../core/engine/rv-axis-contract';
import { ikSolverRegistry } from '../../core/engine/rv-ik-solver';
import { slotBound } from '../../core/engine/rv-slot-io';
import type { Snapshottable, SnapshotJson, SnapshotSchema } from '../../core/sdk/rv-snapshot-contract-types';
import { fromSnapshotData } from './rv-snapshot-contract';
import { reconcilePathMotion } from '../../core/engine/rv-robot-motion-epoch';

type AddressOf = (node: Object3D) => string | null;
type Fields = Record<string, unknown>;
type FieldType = 'boolean' | 'integer' | 'number' | 'target' | 'observed' | 'wait' | 'reset' | 'vec3' | 'quat' | 'axes' | 'segment' | 'cursor';

const segmentKeys = ['AxisPos', 'ExternalAxisPos', 'InterpolationToTarget', 'SpeedToTarget',
  'LinearSpeedToTarget', 'LinearAcceleration', 'matrixWorld', 'ToolChange', 'ExpectedTool',
  'hasExpectedTool', 'dispatchToolRevision'] as const;
type SegmentData = Pick<RVIKTarget, 'AxisPos' | 'ExternalAxisPos' | 'InterpolationToTarget'
  | 'SpeedToTarget' | 'LinearSpeedToTarget' | 'LinearAcceleration' | 'ToolChange'> & {
    matrixWorld: number[]; ExpectedTool: string | null; hasExpectedTool: boolean; dispatchToolRevision: number | null;
  };

function captureSegment(motion: IKPathMotionSnapshot | null, path: RVIKPath): SegmentData | null {
  if (motion === null) return null;
  const registry = fieldsOf(path)._registry as NodeRegistry | null;
  const expected = motion.ExpectedTool && registry?.getAddressForNode(motion.ExpectedTool);
  if (motion.ExpectedTool && !expected) contract('frozen ExpectedTool is unaddressable');
  return {
    AxisPos: [...motion.AxisPos], ExternalAxisPos: motion.ExternalAxisPos,
    InterpolationToTarget: motion.InterpolationToTarget, SpeedToTarget: motion.SpeedToTarget,
    LinearSpeedToTarget: motion.LinearSpeedToTarget, LinearAcceleration: motion.LinearAcceleration,
    matrixWorld: motion.matrixWorld.toArray(), ToolChange: motion.ToolChange,
    ExpectedTool: expected || null, hasExpectedTool: motion.hasExpectedTool,
    dispatchToolRevision: motion.dispatchToolRevision,
  };
}

function restoreSegment(data: SegmentData | null, path: RVIKPath): IKPathMotionSnapshot | null {
  if (data === null) return null;
  if (data.ExpectedTool !== null && !data.ExpectedTool)
    contract('frozen ExpectedTool address is invalid');
  const registry = fieldsOf(path)._registry as NodeRegistry | null;
  // Snapshot addresses are full scene addresses, not references relative to an
  // authored document. Resolve explicitly from the root occurrence, without guessing.
  const resolution = data.ExpectedTool !== null ? registry?.resolveRefInOccurrence('', { address: data.ExpectedTool }) : null;
  if (resolution?.status === 'resolved' && resolution.address !== data.ExpectedTool)
    contract('frozen ExpectedTool address is invalid');
  const expected = resolution?.status === 'resolved' ? resolution.node : null;
  if (data.ExpectedTool !== null && !expected) contract('frozen ExpectedTool is unresolved');
  const motion = new IKPathMotionSnapshot({ ...data, ExpectedTool: expected ?? null,
    node: { matrixWorld: new Matrix4().fromArray(data.matrixWorld), userData: {} } });
  motion.dispatchToolRevision = data.dispatchToolRevision;
  return motion;
}

const pathFields = {
  PathIsActive: 'boolean', PathIsFinished: 'boolean', WaitForSignal: 'boolean',
  _railWait: 'boolean', _startSignalValue: 'boolean', _startBefore: 'boolean', _activeMoving: 'boolean',
  _ownershipPaused: 'boolean', _linActive: 'boolean', _linDecel: 'boolean', _ptpRampActive: 'boolean',
  // plan-2585: the start cause (StartPath/SignalStart vs. manual) and the sample start release are run state.
  _autoStarted: 'boolean', _autoStartAllowedBefore: 'boolean',
  NumTarget: 'integer', _runSeq: 'integer',
  _simTime: 'number', _waitForStartTimer: 'number', _checkNextTargetTimer: 'number',
  _linDist: 'number', _linPos: 'number', _linSpeed: 'number',
  CurrentTarget: 'target', LastTarget: 'target', _linTarget: 'target',
  _observedTarget: 'observed', _waitSignalAddr: 'wait', _pendingReset: 'reset',
  _linStartPos: 'vec3', _linEndPos: 'vec3', _linStartQuat: 'quat', _linEndQuat: 'quat',
  _ptpDest: 'axes', _ptpRampSpeed: 'axes',
  // Restore continues the segment without replanning; LIN profile/fallback must retain J0's frozen inputs.
  _activeSegment: 'segment',
  _segmentStart: 'segment',
  _targetCursor: 'cursor',
} as const satisfies Record<string, FieldType>;

export const ikPathKeyTable = {
  fields: pathFields, stateKeys: Object.keys(pathFields),
  services: [
    'node', 'isOwner', 'SpeedOverride', 'SetNewTCP', 'DrawPath', 'DrawTargets', 'DebugPath',
    'DebugBlending', 'StartPath', 'LoopPath', 'SignalStart', 'SignalIsStarted', 'SignalEnded',
    // plan-2561 R1: additive authored fields; coupling and DES arrive in later
    // rounds. Hold bindings are refused explicitly below, so no held state is
    // silently classified as reconstructible and then lost on restore.
    'SignalHold', 'WorkObjectX', 'WorkObjectY', 'WorkObjectZ', 'WorkObjectA',
    'WorkObjectB', 'WorkObjectC', 'WorkObjectValid', 'WorkObjectHomePos', 'WorkObjectHomeRot',
    'TrackJumpLimit', 'TrackJumpLimitRot', 'InSyncTolerance', 'InSyncToleranceRot',
    'CarriageFollowMode', 'CarriageFollowRatio', 'CarriageLag', 'CarriageReserve', 'TrackFault', 'InSync',
    '_signalHoldAddr', '_unsubHold', '_holdSignalValue', '_signalHeld', '_heldDrives',
    '_holdAxisWentExternal', '_autoStartPending', '_resumeAfterHold',
    // plan-2585: Role is an authored field (Program/Sample); _autoCall is set and consumed within one start call.
    'Role', '_autoCall',
    // The schema mapper adds this authoring list; motion uses resolved _path.
    'Path',
    // plan-2306: the authored robot reference and its resolved binding; rebound on load, not motion state.
    'RobotIK', '_robotNode', '_unbindEvents',
    // Visual notification wiring and cache are not simulation state.
    '_pathEvents', '_notifiedTargets',
    // Event-driven ownership notices and blocked starts are transient (plan-2693 D13).
    // Restore drops the request and reconciles the notice against the restored run and live claims.
    'claimPaused', 'pausedBy', '_claimStart',
    '_path', '_targetCursors', '_startNextPath', '_axisDrives', '_robot', '_registry', '_nodePath', '_store', '_writer',
    '_signalStartAddr', '_signalIsStartedAddr', '_signalEndedAddr',
    // plan-2520: signal-slot replay wiring (reapply hook, init flag, authored slots); rebuilt on load, not motion state.
    '_context', '_signalsInitialized', '_authoredSignalSlots',
    '_unsubStart', '_ownershipUnregister', '_runListeners',
    // Warn-once diagnostics do not affect motion.
    '_warnedNoDrives',
    // Every solve overwrites warm/seed from the axis positions saved by des.drives.
    '_warm', '_seed',
    // Pose buffers are overwritten before every solver call or interpolation step.
    '_p3', '_q4', '_stepPos', '_stepQuat',
    // The profile output is overwritten from the saved scalar segment state each step.
    '_linProfile',
    // LOP #521: the resume pose is filled and consumed inside one synchronous resume call (null at every snapshot).
    '_linResume',
    // plan-2397 2.7a F: the rail branch. The binding (_ext, _extUnsubscribe, _ownedDrives) is resolved on load, like _robot.
    // Its segment state lives in _extDriver and is idle at every snapshot: a snapshot taken while a segment with
    // an external axis moves is refused by name (EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED, ikSnapshotBlockerReason and
    // capture) until Phase 7 gives that state a DTO, so none of it is persisted and none of it can be lost.
    '_ext', '_extUnsubscribe',
    // Resolved binding, including the rail unless coupled External follow omits it.
    '_ownedDrives',
    '_extDriver', '_cancelReason',
    // plan-2404 Phase 2c (R2-2): the run's robot-motion ownership follows PathIsActive; commit reconciles it below.
    'motionDrives',
    // plan-2389 P1: the LIN blend chain controller (a service; idle at rest). Phase 2 adds the named blocker for a running chain.
    // Running chains are now refused by ik-blend-chain-active below.
    '_blend',
    // Solver options are populated before every solve; the provider is stateless per call.
    '_cobotOpts',
    // plan-2461 stage A: the tool-change run state. A tool change is refused in DES mode
    // (tool-change-des-unsupported), so the tool revision never moves past its baseline there; a
    // snapshot while a path holds at a change point or after a change is refused by name
    // (TOOL_CHANGE_SNAPSHOT_UNSUPPORTED) until plan-2547 gives this state a DTO (core.toolchange).
    '_toolBaselines', '_toolHold',
    // Diagnostic planning inventory, rebuilt on restore; no authored data or signal authority.
    '_plannedTools', '_deferredToolChanges',
  ],
};

const fieldsOf = (owner: object): Fields => owner as Fields;
const targetsOf = (path: RVIKPath) => fieldsOf(path)._path as RVIKTarget[];
const axesOf = (path: RVIKPath) => fieldsOf(path)._axisDrives as RVDrive[];
const robotOf = (path: RVIKPath) => fieldsOf(path)._robot as RVRobotIK | null;
const robotKey = (path: RVIKPath) => robotOf(path)?.node.uuid;
function contract(reason: string): never { throw new Error(`des-snapshot-contract: core.ik: ${reason}`); }
function address(path: RVIKPath, addressOf: AddressOf): string {
  const id = addressOf(path.node);
  if (!id) throw Object.assign(new Error('des-snapshot-unaddressable: core.ik owner'), { code: 'des-snapshot-unaddressable' });
  return id;
}

/** plan-2397 2.7a F: the named refusal of a snapshot while a segment with an external axis moves (until Phase 7). */
export const EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED = 'EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED';
/** plan-2461 stage A: the named refusal of a snapshot with live tool-change run state (until plan-2547). */
export const TOOL_CHANGE_SNAPSHOT_UNSUPPORTED = 'TOOL_CHANGE_SNAPSHOT_UNSUPPORTED';
/** plan-2561 R1: the full hold snapshot lifecycle is reserved for R3. */
export const IKPATH_HOLD_SNAPSHOT_UNSUPPORTED = 'IKPATH_HOLD_SNAPSHOT_UNSUPPORTED';
/** Coupled predictor/sequencer state is continuous-only and is never serialized. */
export const IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED = 'IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED';
const holdSnapshotUnsupported = (path: RVIKPath): boolean => {
  const state = fieldsOf(path);
  // A direct SlotIO binding counts even while its level is FALSE (slotBound: address OR direct value).
  return !!state._signalHoldAddr || slotBound(path, 'SignalHold', null)
    || state._holdSignalValue === true || state._signalHeld === true;
};
const toolChangeActive = (path: RVIKPath): boolean => path.toolChangeFailure != null || (path.toolChangedSinceStart?.() ?? false);

export function ikSnapshotBlockerReason(paths: readonly RVIKPath[], addressOf: AddressOf): string | null {
  const reasons: string[] = [];
  for (const path of paths) {
    if (path.workObjectBound) reasons.push(`${IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED}: IK path ${address(path, addressOf)} has WorkObject bindings`);
    if (holdSnapshotUnsupported(path)) reasons.push(`${IKPATH_HOLD_SNAPSHOT_UNSUPPORTED}: IK path ${address(path, addressOf)} has a Hold binding or state`);
    if (toolChangeActive(path)) reasons.push(`${TOOL_CHANGE_SNAPSHOT_UNSUPPORTED}: IK path ${address(path, addressOf)} carries tool-change state`);
    if (!path.PathIsActive) continue;
    if (fieldsOf(path)._ownershipPaused) reasons.push(`IK path ${address(path, addressOf)} is paused by an axis owner`);
    if (axesOf(path).some(isDynamicAxis)) reasons.push(`IK path ${address(path, addressOf)} drives dynamic axes`);
    if (path.externalAxisMotionActive) reasons.push(`${EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED}: IK path ${address(path, addressOf)} is moving with an external axis`);
    if ((fieldsOf(path)._blend as PathBlendRun | null)?.active) reasons.push(`ik-blend-chain-active: IK path ${address(path, addressOf)} is blending`);
  }
  return reasons.sort().join('; ') || null;
}

const schema: SnapshotSchema = { codecs: {
  'paths[].pathLength': 'number-tags', 'paths[].axisCount': 'number-tags',
  ...Object.fromEntries(Object.entries(pathFields).flatMap(([key, type]) => {
    const prefix = `paths[].state.${key}`;
    return type === 'integer' || type === 'number' || type === 'target' ? [[prefix, 'number-tags']]
      : type === 'vec3' || type === 'quat' || type === 'axes' ? [[`${prefix}[]`, 'number-tags']]
        : type === 'reset' ? [[`${prefix}.at`, 'number-tags']]
          : type === 'cursor' ? [[`${prefix}.index`, 'number-tags'], [`${prefix}.runIndex`, 'number-tags']]
            : type === 'segment' ? segmentKeys.filter(key => !['InterpolationToTarget', 'ToolChange', 'ExpectedTool', 'hasExpectedTool'].includes(key)).map(key =>
              [`${prefix}.${key}${key === 'AxisPos' || key === 'matrixWorld' ? '[]' : ''}`, 'number-tags']) : [];
  })),
} };

function keys(value: unknown, expected: readonly string[], path: string): asserts value is Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== expected.length || expected.some(key => !Object.hasOwn(value, key)))
    contract(`${path}: key set mismatch`);
}
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function numbers(v: unknown, length?: number): boolean {
  return Array.isArray(v) && (length === undefined || v.length === length) && Array.from(v).every(finite);
}
function checkState(value: unknown, path: RVIKPath, label: string, checkAxisCount = true): asserts value is Fields {
  keys(value, ikPathKeyTable.stateKeys, label);
  const targets = targetsOf(path), axisCount = axesOf(path).length;
  for (const [key, type] of Object.entries(pathFields)) {
    const v = value[key];
    let valid: boolean;
    switch (type) {
      case 'boolean': valid = typeof v === 'boolean'; break;
      case 'integer': valid = integer(v) && (key !== 'NumTarget' || v <= targets.length); break;
      case 'number': valid = finite(v); break;
      case 'target': valid = v === null || integer(v) && v < targets.length; break;
      case 'observed': valid = v === null || v === 'moved' || v === 'skipped-no-angles'; break;
      case 'wait': valid = v === null || typeof v === 'string' && targets.some(t => t.waitForSignalAddr === v); break;
      case 'reset':
        if (v === null) { valid = true; break; }
        keys(v, ['addr', 'at'], `${label}.${key}`);
        valid = typeof v.addr === 'string' && finite(v.at) && targets.some(t => t.setSignalAddr === v.addr);
        break;
      case 'cursor':
        if (v === null) { valid = true; break; }
        keys(v, ['index', 'runIndex', 'removed'], `${label}.${key}`);
        valid = integer(v.index) && v.index <= targets.length && integer(v.runIndex)
          && typeof v.removed === 'boolean' && (v.removed || v.index < targets.length);
        break;
      case 'vec3': valid = numbers(v, 3); break;
      case 'quat': valid = numbers(v, 4); break;
      case 'axes': valid = numbers(v, 0) || numbers(v, axisCount); break;
      case 'segment':
        if (v === null) { valid = true; break; }
        keys(v, segmentKeys, `${label}.${key}`);
        valid = numbers(v.AxisPos)
          && finite(v.ExternalAxisPos) && finite(v.SpeedToTarget)
          && finite(v.LinearSpeedToTarget) && finite(v.LinearAcceleration)
          && ['PointToPoint', 'PointToPointUnsynced', 'Linear'].includes(v.InterpolationToTarget as string)
          && numbers(v.matrixWorld, 16)
          && ['None', 'Release', 'Take'].includes(v.ToolChange as string)
          && (v.ExpectedTool === null || typeof v.ExpectedTool === 'string')
          && typeof v.hasExpectedTool === 'boolean' && (v.hasExpectedTool || v.ExpectedTool === null)
          && (v.dispatchToolRevision === null || integer(v.dispatchToolRevision));
        // Resolve before any commit writes, never reconstruct assertions from authored targets.
        if (valid) restoreSegment(v as SegmentData, path);
        break;
    }
    if (!valid) contract(`${label}.${key}: invalid ${type}`);
  }
  const cursor = value._targetCursor as IKPathTargetCursor | null;
  // Structural edits mirror the active cursor into NumTarget. A removed
  // occurrence may point at the end; its immutable runIndex need not match.
  if (cursor && cursor.index !== value.NumTarget)
    contract(`${label}._targetCursor: index differs from NumTarget`);
  if (value._linActive && (!value.PathIsActive || value._linTarget === null))
    contract(`${label}: active LIN requires active path and target`);
  if (!value._linActive && value._linTarget !== null)
    contract(`${label}: inactive LIN must have no target`);
  if (value._ptpRampActive && (value._ptpDest as number[]).length !== axisCount)
    contract(`${label}: active PTP ramp requires axis destinations`);
  if (value.PathIsActive && value.CurrentTarget !== null && value._activeSegment === null)
    contract(`${label}: active target requires frozen segment`);
  if (checkAxisCount) checkSegmentAxisCounts(value, axisCount, label);
}

function checkSegmentAxisCounts(state: Fields, axisCount: number, label: string): void {
  for (const key of ['_activeSegment', '_segmentStart'] as const) {
    const segment = state[key] as SegmentData | null;
    if (segment && segment.AxisPos.length !== 0 && segment.AxisPos.length !== axisCount)
      contract(`${label}.${key}: invalid segment`);
  }
}

export function ikSnapshotParticipant(host: { paths(): readonly RVIKPath[] }, addressOf: AddressOf): Snapshottable {
  const inventory = () => {
    const entries = host.paths().map(owner => ({ owner, address: address(owner, addressOf) }))
      .sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
    if (new Set(entries.map(e => e.address)).size !== entries.length) contract('duplicate owner address');
    return entries;
  };
  const checkClaims = (entries: ReturnType<typeof inventory>) => {
    if (!Number.isFinite(ikSolverRegistry.maxRobots)) return;
    const robots = new Set(entries.map(entry => robotKey(entry.owner)));
    if (ikSolverRegistry.liveSolveClaimKeys().some(key => !robots.has(key)))
      contract('live IK solve claimed by a robot without IK path');
  };
  const prepare = (json: SnapshotJson) => {
    const dto = fromSnapshotData(json, { participant: 'core.ik', ...schema });
    const live = inventory(), claims = new Map<string, boolean>();
    if (live.some(entry => entry.owner.workObjectBound)) contract(IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED);
    if (live.some(entry => holdSnapshotUnsupported(entry.owner))) contract(IKPATH_HOLD_SNAPSHOT_UNSUPPORTED);
    checkClaims(live);
    keys(dto, ['paths'], '$');
    if (!Array.isArray(dto.paths) || dto.paths.length !== live.length) contract('incomplete paths set');
    const rows = dto.paths;
    const writes = live.map((entry, i) => {
      const row: unknown = rows[i], label = `paths[${i}]`;
      keys(row, ['address', 'pathLength', 'axisCount', 'liveSolve', 'state'], label);
      if (row.address !== entry.address) contract(`unknown or unordered path address ${String(row.address)}`);
      if (!integer(row.pathLength) || row.pathLength !== targetsOf(entry.owner).length) contract(`${label}: path length differs`);
      if (!integer(row.axisCount) || row.axisCount !== axesOf(entry.owner).length) contract(`${label}: axis count differs`);
      checkState(row.state, entry.owner, `${label}.state`, false);
      const uuid = robotKey(entry.owner);
      if (typeof row.liveSolve !== 'boolean' || row.state._linActive && !row.liveSolve) contract(`${label}: invalid liveSolve`);
      // A running LIN segment needs the full solver; a passive claim (e.g. from the IK target editor) only a budget slot.
      if (row.state._linActive ? !linAvailable(robotOf(entry.owner), axesOf(entry.owner).length)
        : row.liveSolve && (!uuid || !ikSolverRegistry.wouldGrantLiveSolve(uuid)))
        contract(`${label}: live IK solver unavailable`);
      // Validate lengths only after the live solver accepts the axis configuration,
      // so incomplete LIN axes retain the existing solver-unavailable refusal.
      checkSegmentAxisCounts(row.state, row.axisCount, `${label}.state`);
      if (uuid) {
        if (claims.has(uuid) && claims.get(uuid) !== row.liveSolve) contract(`${label}: robot paths disagree on liveSolve`);
        claims.set(uuid, row.liveSolve);
      }
      return { owner: entry.owner, fields: row.state };
    });
    if ([...claims.values()].filter(Boolean).length > ikSolverRegistry.maxRobots) contract('live IK solver unavailable');
    return { writes, claims };
  };
  return {
    key: 'core.ik', version: 2, dependencies: ['des.signals', 'des.drives'], schema,
    owners: () => inventory().map(entry => ({ path: entry.address, owner: entry.owner,
      stateKeys: ikPathKeyTable.stateKeys, services: ikPathKeyTable.services })),
    capture: () => {
      const live = inventory();
      checkClaims(live);
      if (live.some(entry => entry.owner.workObjectBound)) {
        throw Object.assign(new Error(IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED), { code: IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED });
      }
      for (const entry of live) if (holdSnapshotUnsupported(entry.owner)) {
        throw Object.assign(new Error(`${IKPATH_HOLD_SNAPSHOT_UNSUPPORTED}: IK path ${entry.address} has a Hold binding or state`),
          { code: IKPATH_HOLD_SNAPSHOT_UNSUPPORTED });
      }
      for (const entry of live) if (entry.owner.externalAxisMotionActive) {
        throw Object.assign(new Error(`${EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED}: IK path ${entry.address} is moving with an external axis`),
          { code: EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED });
      }
      for (const entry of live) if ((fieldsOf(entry.owner)._blend as PathBlendRun | null)?.active) {
        throw Object.assign(new Error(`ik-blend-chain-active: IK path ${entry.address} is blending`),
          { code: 'ik-blend-chain-active' });
      }
      for (const entry of live) if (toolChangeActive(entry.owner)) {
        throw Object.assign(new Error(`${TOOL_CHANGE_SNAPSHOT_UNSUPPORTED}: IK path ${entry.address} carries tool-change state`),
          { code: TOOL_CHANGE_SNAPSHOT_UNSUPPORTED });
      }
      return { paths: live.map(entry => {
        const owner = fieldsOf(entry.owner), uuid = robotKey(entry.owner);
        const state = Object.fromEntries(Object.entries(pathFields).map(([key, type]) => {
          const v = owner[key];
          if (type === 'target') {
            const cursor = owner._targetCursor as IKPathTargetCursor | null;
            const occurrence = cursor && !cursor.removed && (key === 'CurrentTarget' || key === '_linTarget')
              && targetsOf(entry.owner)[cursor.index] === v ? cursor.index : null;
            const index = v === null ? null : occurrence ?? targetsOf(entry.owner).indexOf(v as RVIKTarget);
            if (index === -1) contract(`${entry.address}.${key}: target is not in path`);
            return [key, index];
          }
          if (type === 'segment') return [key, captureSegment(v as IKPathMotionSnapshot | null, entry.owner)];
          return [key, type === 'vec3' || type === 'quat' ? (v as Vector3 | Quaternion).toArray()
            : type === 'axes' ? [...v as number[]] : (type === 'reset' || type === 'cursor') && v ? { ...v as Fields } : v];
        }));
        checkState(state, entry.owner, entry.address);
        const liveSolve = !!uuid && ikSolverRegistry.hasLiveSolveClaim(uuid);
        if (state._linActive && !liveSolve) contract(`${entry.address}: invalid liveSolve`);
        return { address: entry.address, pathLength: targetsOf(entry.owner).length,
          axisCount: axesOf(entry.owner).length, liveSolve, state };
      }) };
    },
    validate: json => { try { prepare(json); return []; } catch (error) { return [String(error)]; } },
    prepare,
    commit: prepared => {
      const { writes, claims } = prepared as ReturnType<typeof prepare>;
      for (const { owner, fields } of writes) for (const [key, type] of Object.entries(pathFields)) {
        const v = fields[key], live = fieldsOf(owner);
        if (type === 'vec3') {
          const a = v as [number, number, number];
          (live[key] as Vector3).set(a[0], a[1], a[2]);
        } else if (type === 'quat') {
          const a = v as [number, number, number, number];
          (live[key] as Quaternion).set(a[0], a[1], a[2], a[3]);
        } else if (type === 'axes') {
          const a = live[key] as number[], values = v as number[];
          a.length = values.length;
          for (let i = 0; i < values.length; i++) a[i] = values[i];
        } else if (type === 'segment') live[key] = restoreSegment(v as SegmentData | null, owner);
        else if (type === 'cursor') {
          live[key] = v === null ? null : { ...v as IKPathTargetCursor };
          const cursors = live._targetCursors as Set<IKPathTargetCursor>;
          cursors.clear();
          if (live[key]) cursors.add(live[key] as IKPathTargetCursor);
        } else live[key] = type === 'target' ? v === null ? null : targetsOf(owner)[v as number] : v;
      }
      for (const { owner } of writes) {
        const motion = fieldsOf(owner)._activeSegment as IKPathMotionSnapshot | null;
        owner.planToolChanges(owner.CurrentTarget && motion ? [owner.CurrentTarget] : [], motion ? [motion] : []);
        // plan-2404 Phase 2c (R2-2): PathIsActive was written directly; the robot-motion owner follows it as a
        // retired change, never as a follower handover.
        fieldsOf(owner)._claimStart = false;
        reconcilePathMotion(owner, fieldsOf(owner)._ownedDrives as RVDrive[]);
      }
      for (const [uuid, liveSolve] of claims) if (!liveSolve) ikSolverRegistry.releaseLiveSolve(uuid);
      for (const [uuid, liveSolve] of claims) if (liveSolve) ikSolverRegistry.claimLiveSolve(uuid);
    },
    // Signal subscriptions survive; the restored level and edge baseline need no replay.
  };
}
