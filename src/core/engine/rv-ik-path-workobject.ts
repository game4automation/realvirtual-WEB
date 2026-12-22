// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Coupled LIN runtime (plan-2561 V1/V3/V5–V11). Loaded only by RobotTools.
 * Model coordinates stay local; World matrices below are transient tick inputs.
 * Diagnostics deliberately observe the previous POST commit (V6, RR3).
 */
import { Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import type { RVIKPath, IKPathRunEvent } from './rv-ik-path';
import { autoStartAllowed, declareWorkObjectSlots, WORKOBJECT_INPUTS, WORKOBJECT_OUTPUTS as OUTPUTS,
  LIN_MAX_STEP_JUMP_DEG, linMaxJump, linProfileStep, type LinProfileState } from './rv-ik-path';
import type { RVIKTarget } from './rv-ik-target';
import { isDriveExternallyCommanded, type RVDrive } from './rv-drive';
import { axisOwner } from './rv-axis-ownership';
import type { ComponentContext } from './rv-component-registry';
import { createSignalWriter, type SignalStore, type SignalWriter } from './rv-signal-store';
import { slotBound, slotDeclare, slotTryRead, slotUndeclare, slotWrite, slotCommandListeners } from './rv-slot-io';
import { wireValueSignal } from './rv-signal-wiring';
import { forEachSlotClaim, isRemoteOwnershipActive, isSignalLiveControlled, slotAuthorityRevision } from './rv-slot-authority';
import { storedReadOptions } from './rv-carried-root-keys';
import { isComponentReference } from './rv-node-path-rewrite.mjs';
import { NodeRegistry } from './rv-node-registry';
import { refreshWorldMatrix } from './rv-world-matrix';
import { poseToChain, type ChainPose } from './rv-robot-pose';
import { mirrorPositionGltfUnity } from './rv-coordinate-utils';
import { gltfQuaternionToUnityEulerDeg } from './rv-coordinate-utils-authoring';
import { workObjectChainUnsupported } from './rv-ik-path-workobject-chain';
import { commandAxisPosition } from './rv-axis-contract';
import { motionAuthorityOf } from './rv-robot-motion-authority';
import { solveRobotToWorldPose } from './rv-ik-authoring';
import { externalAxisOf } from './rv-external-axis-link';
import { computeExternalAxisFrame, createExternalAxisFrame } from './rv-external-axis-frame';
import { chainFk, createChainFkResult } from './rv-robot-fk';
import { currentRobotToolWorld, RobotToolPoseScratch } from './rv-robot-tool-pose';
import { resolveAxisPositions } from './rv-axis-angle-utils';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import { robotTools } from './rv-robot-tools-port';
import { refreshCoupledTools } from './rv-robot-tool-change-port';
import { ExternalProfile, externalProfileLimits, externalProfileRefusal, type ExternalProfileCheckpoint } from './rv-ik-external-profile';

import { stepCarriageTracker, type CarriageTrackerState, type CarriageTrackerLimits } from './rv-carriage-tracker';

export { WORKOBJECT_INPUTS } from './rv-ik-path';
export const WORKOBJECT_PROBLEM_CODES = Object.freeze({
  binding: 'ikpath-workobject-binding-incomplete', invalid: 'ikpath-workobject-invalid',
  jump: 'ikpath-workobject-jump', unreachable: 'ikpath-workobject-unreachable',
  driveState: 'ikpath-workobject-drive-state',
  authority: 'ikpath-workobject-authority', frame: 'ikpath-workobject-frame-moving',
  entry: 'ikpath-workobject-entry-unreachable', ptp: 'ikpath-workobject-ptp-unsupported',
  blending: 'ikpath-workobject-blending-unsupported', tool: 'ikpath-workobject-tool-change-unsupported',
  chaining: 'ikpath-workobject-path-chaining-unsupported',
  orientation: 'ikpath-workobject-orientation-only-unsupported',
  carriage: 'ikpath-workobject-carriage-mode-unsupported',
  des: 'ikpath-workobject-des-unsupported',
  chain: 'ikpath-workobject-chain-unsupported',
});
type Problem = typeof WORKOBJECT_PROBLEM_CODES[keyof typeof WORKOBJECT_PROBLEM_CODES];

/** "Same place" for coupled segments and stroke ends (plan-2561 B2/B3): 0.01 mm and 0.01 deg.
 * The pose arrives as PLC REAL (float32: ~2.4e-4 mm spacing at 4 m, ~1.5e-5 deg at 180 deg) and passes
 * IK/FK, so measured noise reaches a few micrometres; both bounds are 1-2 % of the default InSync
 * tolerances (1 mm / 0.5 deg) and far below servo resolution, so nothing a run can see is hidden.
 */
const SAME_POSITION_M = 0.00001;
const SAME_ANGLE_RAD = 0.01 * Math.PI / 180;
const RAIL_SNAP_MM = SAME_POSITION_M * 1000;
// 15 consecutive successful recovery probes (0.25 s at 60 Hz) prevent
// alternating reachability near the workspace boundary from chattering.
const RESERVE_HYSTERESIS_TICKS = 15;
const RESERVE_FACTORS = [1, 0.5, 0.25, 0] as const;

export interface CarriageTracking { readonly e_ref: number; readonly e_lag: number; readonly e: number }

export interface PosePredictor {
  previousPosition: Vector3; previousRotation: Quaternion; previousDt: number; validTicks: number;
  delta: Quaternion; inverse: Quaternion;
}
export function createPosePredictor(): PosePredictor {
  return { previousPosition: new Vector3(), previousRotation: new Quaternion(), previousDt: 0, validTicks: 0,
    delta: new Quaternion(), inverse: new Quaternion() };
}
export function resetPosePredictor(state: PosePredictor): void { state.previousDt = 0; state.validTicks = 0; }

/** PoseSignals World convention, including XYZ Euler, comes from the shared inverse. */
export function workObjectPose(values: ArrayLike<number>, position: Vector3, rotation: Quaternion, out?: ChainPose): void {
  const pose = poseToChain(values, out);
  position.fromArray(pose.pos); rotation.fromArray(pose.quat).normalize();
}

/** One invocation per POST tick, including unchanged values (standstill).
 * Positions here are Three.js transform metres, not serialized spatial fields.
 */
export function predictWorkObject(state: PosePredictor, position: Vector3, rotation: Quaternion,
  dt: number, outPosition: Vector3, outRotation: Quaternion): void {
  outPosition.copy(position); outRotation.copy(rotation);
  if (state.validTicks && state.previousDt > 0 && dt > 0) {
    const ratio = dt / state.previousDt;
    outPosition.sub(state.previousPosition).multiplyScalar(ratio).add(position);
    const delta = state.delta.copy(rotation).multiply(state.inverse.copy(state.previousRotation).invert()).normalize();
    if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
    const half = Math.acos(Math.max(-1, Math.min(1, delta.w))), sin = Math.sin(half);
    if (sin > 1e-12) {
      const k = Math.sin(half * ratio) / sin;
      delta.set(delta.x * k, delta.y * k, delta.z * k, Math.cos(half * ratio));
      outRotation.copy(delta).multiply(rotation).normalize();
    }
  }
  state.previousPosition.copy(position); state.previousRotation.copy(rotation);
  state.previousDt = dt; state.validTicks++;
}

/** Physical millimetres; Off receives this tick's interpolated ExternalAxisPos.
 * Unknown modes yield NaN and the caller refuses them by name.
 */
export function carriageTarget(mode: string, ratio: number, eW0: number, targetPos: Vector3,
  targetPosW0: Vector3, railAxisWorld: Vector3, out: { value: number }): number {
  out.value = mode === 'Off' ? eW0 : mode === 'Ratio' && Number.isFinite(ratio) && ratio >= -1 && ratio <= 1
    ? eW0 + ratio * ((targetPos.x - targetPosW0.x) * railAxisWorld.x
      + (targetPos.y - targetPosW0.y) * railAxisWorld.y + (targetPos.z - targetPosW0.z) * railAxisWorld.z) : NaN;
  return out.value;
}

/** Validate only fields read by clampCarriage. Infinity speed is legal elsewhere,
 * but this finite velocity intersection refuses it as drive-state, like NaN. */
function finiteCarriageState(drive: Pick<RVDrive, 'currentPosition' | 'signedSpeed' | 'TargetSpeed'
  | 'UseLimits' | 'LowerLimit' | 'UpperLimit' | 'UseAcceleration' | 'Acceleration'>): boolean {
  return Number.isFinite(drive.currentPosition) && Number.isFinite(drive.TargetSpeed)
    && (!drive.UseAcceleration || Number.isFinite(drive.Acceleration)
      && (drive.Acceleration <= 0 || Number.isFinite(drive.signedSpeed)))
    && (!drive.UseLimits || Number.isFinite(drive.LowerLimit) && Number.isFinite(drive.UpperLimit));
}

/** Pure stroke/velocity/acceleration intersection; no drive state is changed. */
export function clampCarriage(value: number,
  drive: Pick<RVDrive, 'currentPosition' | 'signedSpeed' | 'TargetSpeed' | 'UseLimits' | 'LowerLimit'
    | 'UpperLimit' | 'UseAcceleration' | 'Acceleration'>, dt: number): number {
  if (!finiteCarriageState(drive) || !Number.isFinite(value) || !(dt > 0) || !Number.isFinite(drive.TargetSpeed)) return NaN;
  let lo = -Math.abs(drive.TargetSpeed), hi = Math.abs(drive.TargetSpeed);
  if (drive.UseAcceleration && drive.Acceleration > 0) {
    if (!Number.isFinite(drive.Acceleration) || !Number.isFinite(drive.signedSpeed)) return NaN;
    lo = Math.max(lo, drive.signedSpeed - drive.Acceleration * dt);
    hi = Math.min(hi, drive.signedSpeed + drive.Acceleration * dt);
  }
  let min = drive.currentPosition + lo * dt, max = drive.currentPosition + hi * dt;
  if (drive.UseLimits) { min = Math.max(min, drive.LowerLimit); max = Math.min(max, drive.UpperLimit); }
  return min <= max ? Math.max(min, Math.min(max, value)) : NaN;
}

/** Shared field boundary already decoded H; no Unity/Euler conversion belongs here. */
export function workObjectHomeWorld(path: Pick<RVIKPath, 'node' | 'WorkObjectHomePos' | 'WorkObjectHomeRot'>,
  out: Matrix4): Matrix4 {
  refreshWorldMatrix(path.node);
  return out.makeRotationFromQuaternion(path.WorkObjectHomeRot).setPosition(
    path.WorkObjectHomePos.x * 0.001, path.WorkObjectHomePos.y * 0.001, path.WorkObjectHomePos.z * 0.001)
    .premultiply(path.node.matrixWorld);
}
const UNIT = new Vector3(1, 1, 1);

/** The same explicit private-controller view used by the lazy blend driver. */
interface PathInternals {
  _registry: NodeRegistry | null; _store: SignalStore | null; _context: ComponentContext | null;
  _startBefore: boolean; _startSignalValue: boolean; _autoStartPending: boolean; _autoCall: boolean; _autoStarted: boolean;
  _simTime: number; _waitForStartTimer: number; _pendingReset: { addr: string; at: number } | null;
  _signalIsStartedAddr: string | null; _signalEndedAddr: string | null; _runSeq: number;
  _ownershipPaused: boolean; _claimStart: boolean;
  _linActive: boolean; _linDist: number; _linPos: number; _linSpeed: number; _linDecel: boolean;
  _checkNextTargetTimer: number;
  emitRun(type: IKPathRunEvent['type'], index?: number, reason?: string): void;
  setSignal(addr: string | null, value: boolean): void;
}
const internal = (path: RVIKPath) => path as unknown as PathInternals;
interface Waypoint { target: RVIKTarget; relative: Matrix4; rail: number; speed: number; acceleration: number; }

/** All coupled state of ONE path, including predictor and future filters, lives here. */
class CoupledState {
  readonly tracking = { e_ref: 0, e_lag: 0, e: 0 };
  readonly trackingView: Readonly<CarriageTracking>;
  readonly trackingCandidate = { e_ref: 0, e_lag: 0, e: 0 };
  lagPrimed = false; trackingPending = false; hasTracking = false;
  reserveStep = 0; reserveHoldTicks = 0;
  reserveCandidateStep = 0; reserveCandidateTicks = 0;
  selectedRail: number | undefined;
  readonly selectedAngles: number[] = [];
  readonly trackerSelected: CarriageTrackerState = { e: 0, v: 0, primed: false };
  trackerSelectedPending = false;
  lagConfig = 0; reserveConfig = false; carriageMode = 'Off'; carriageRatio = 0.6;
  readonly tracker: CarriageTrackerState = { e: 0, v: 0, primed: false };
  readonly trackerCandidate: CarriageTrackerState = { e: 0, v: 0, primed: false };
  readonly trackerInput: CarriageTrackerState = { e: 0, v: 0, primed: false };
  readonly trackerLimits: CarriageTrackerLimits = { vmax: 0, accel: 0 };
  trackerPending = false;
  readonly predictor = createPosePredictor();
  readonly position = new Vector3(); readonly rotation = new Quaternion();
  readonly ffPosition = new Vector3(); readonly ffRotation = new Quaternion();
  readonly frame = new Matrix4(); readonly targetWorld = new Matrix4();
  readonly actualWorld = new Matrix4(); readonly relative = new Matrix4();
  readonly committedRequest = new Matrix4(); readonly committedActual = new Matrix4();
  hasCommittedPose = false;
  readonly startRelative = new Matrix4();
  readonly home = new Matrix4(); readonly scratch = new Matrix4();
  readonly p = new Vector3(); readonly q = new Quaternion(); readonly p2 = new Vector3(); readonly q2 = new Quaternion();
  readonly scale = new Vector3();
  readonly pose: ChainPose = { pos: [0, 0, 0], quat: [0, 0, 0, 1] };
  readonly fk = createChainFkResult();
  readonly actualAngles: number[] = []; readonly seed: number[] = []; readonly angles: number[] = [];
  readonly solveOptions: { external: { mode: 'Fixed'; valueMm?: number } } = { external: { mode: 'Fixed' } };
  structuralProblem: Problem | null = null;
  reportedProblem: Problem | null = null;
  entryTicks = 0; entryTickLimit = 0;
  readonly axis = new Vector3(); readonly carriage = { value: 0 };
  readonly mirror = { value: 0 };
  readonly toolScratch = new RobotToolPoseScratch();
  readonly values = [0, 0, 0, 0, 0, 0];
  readonly profile: LinProfileState = { distance: 0, position: 0, speed: 0, decel: false };
  readonly candidateProfile: LinProfileState = { distance: 0, position: 0, speed: 0, decel: false };
  readonly railProfile = new ExternalProfile();
  readonly railFrame = createExternalAxisFrame();
  readonly railCheckpoint: ExternalProfileCheckpoint = { u: 0, speed: 0, decel: false, degraded: false, native: null };
  readonly railCheckpointNative = { position: 0, velocity: 0, acceleration: 0 };
  railProfileActive = false;
  paths: Array<string | null> = WORKOBJECT_INPUTS.map(() => null);
  outputPaths: Array<string | null> = [null, null];
  outputRevision = -1; readonly blockedOutputs = [false, false];
  signatures: unknown[] = [];
  readonly authored = new Set<string>();
  wireOffs: Array<() => void> = []; offs: Array<() => void> = [];
  writer: SignalWriter | null = null; nodePath = '';
  running = false; fault: Problem | null = null; holdBefore = false; needsReentry = true;
  reentryChecked = false;
  pendingAck = false; mode: 'continuous' | 'des' = 'continuous';
  entering = true; phase = 0; index = 0; wait = 0; waitingSignal = false; end = false;
  startRail = 0; startEW0 = 0; activeDrives: RVDrive[] = [];
  waypoints: Waypoint[] = []; lastReset = 'first-tick'; sampled = false;
  readonly deferred = new Set<RVDrive>();
  flushing = false;
  constructor(readonly path: RVIKPath) {
    const values = this.tracking;
    this.trackingView = Object.freeze({
      get e_ref() { return values.e_ref; },
      get e_lag() { return values.e_lag; },
      get e() { return values.e; },
    });
  }

  resetCoupledState(reason: string, sampledDt = 0): void {
    this.tracker.primed = false; this.trackerPending = false;
    this.lagPrimed = false; this.trackingPending = false;
    this.reserveStep = 0; this.reserveHoldTicks = 0;
    resetPosePredictor(this.predictor); this.lastReset = reason;
    this.needsReentry = true; this.reentryChecked = false;
    this.entryTicks = 0; this.entryTickLimit = 0;
    if (sampledDt > 0) {
      this.predictor.previousPosition.copy(this.position); this.predictor.previousRotation.copy(this.rotation);
      this.predictor.previousDt = sampledDt; this.predictor.validTicks = 1;
      this.ffPosition.copy(this.position); this.ffRotation.copy(this.rotation);
      this.frame.compose(this.ffPosition, this.ffRotation, UNIT);
    }
  }
  problem(problemCode: Problem, latch = this.running): void {
    if (latch) { this.fault = problemCode; this.pendingAck = false; }
    if (this.reportedProblem !== problemCode) {
      this.reportedProblem = problemCode;
      const key = (Object.keys(WORKOBJECT_PROBLEM_CODES) as Array<keyof typeof WORKOBJECT_PROBLEM_CODES>)
        .find(k => WORKOBJECT_PROBLEM_CODES[k] === problemCode)!;
      reportProblem({ id: `ikpath-workobject:${this.nodePath}`, code: WORKOBJECT_PROBLEM_CODES[key], severity: 'warning',
        title: 'Coupled IKPath held', detail: `${this.nodePath}: ${problemCode}`, nodePath: this.nodePath });
    }
    this.outputs(false);
  }
  outputs(inSync: boolean): void {
    const store = internal(this.path)._store;
    if (!store) return;
    if (this.outputRevision !== slotAuthorityRevision()) {
      this.blockedOutputs.fill(false); this.outputRevision = slotAuthorityRevision();
      forEachSlotClaim((claims, id) => {
        const [, path, type, field] = id.split('\u0000');
        if (path !== this.nodePath || type.replace(/_\d+$/, '') !== 'IKPath' || !claims.bound && !claims.forced) return;
        const index = OUTPUTS.indexOf(field as typeof OUTPUTS[number]);
        if (index >= 0) this.blockedOutputs[index] = true;
      });
    }
    for (let i = 0; i < OUTPUTS.length; i++) {
      const field = OUTPUTS[i];
      const addr = this.outputPaths[i], name = addr ? store.exactNameForPath(addr) : undefined;
      if (this.blockedOutputs[i]) continue;
      if (name && (store.isForced(name) || isSignalLiveControlled(name))) continue;
      slotWrite(this.path, field, addr, i === 0 ? this.fault !== null : inSync, this.writer);
    }
  }
  readActual(out: Matrix4): boolean {
    const robot = this.path.robot;
    if (!robot) return false;
    refreshWorldMatrix(robot.node);
    const chain = robot.WristType === 'Spherical' ? robot.getPieperJointChain() : robot.getJointChain();
    if (chain) {
      const drives = robot.getAxisDrives();
      this.actualAngles.length = drives.length;
      for (let i = 0; i < drives.length; i++) this.actualAngles[i] = drives[i].currentPosition;
      const tcp = chainFk(chain, this.actualAngles, this.fk).tcp;
      out.compose(this.p.fromArray(tcp.pos), this.q.fromArray(tcp.quat), UNIT).premultiply(robot.node.matrixWorld);
      return true;
    }
    const world = currentRobotToolWorld(robot, this.toolScratch);
    if (!world) return false;
    out.copy(world); return true;
  }
}

const states = new WeakMap<RVIKPath, CoupledState>();
const inactivePaths = new WeakSet<RVIKPath>();
const driveOwners = new WeakMap<RVDrive, CoupledState>();

function resolveSlot(state: Pick<CoupledState, 'path'>, field: string): { path: string | null; signature: unknown; authored: boolean } {
  const path = state.path, registry = internal(path)._registry!, store = internal(path)._store!;
  const raw = path.node.userData.realvirtual?.IKPath?.[field];
  if (raw != null) {
    if (!isComponentReference(raw)) return { path: null, signature: raw, authored: true };
    const opts = storedReadOptions(path.node, 'IKPath', field, raw);
    const node = registry.storedNode(opts?.scope ? null : path.node, raw, opts);
    const address = node ? registry.getPathForNode(node) : null;
    const name = address ? store.exactNameForPath(address) : undefined;
    const kind = field === 'WorkObjectValid' ? 'PLCOutputBool' : OUTPUTS.includes(field as typeof OUTPUTS[number]) ? 'PLCInputBool' : 'PLCOutputFloat';
    return { path: name && store.getType(name) === kind ? address : null,
      signature: node ?? raw, authored: true };
  }
  const address = (path as unknown as Record<string, unknown>)[field];
  const name = typeof address === 'string' ? store.exactNameForPath(address) : undefined;
  const kind = field === 'WorkObjectValid' ? 'PLCOutputBool' : OUTPUTS.includes(field as typeof OUTPUTS[number]) ? 'PLCInputBool' : 'PLCOutputFloat';
  return { path: name && store.getType(name) === kind ? address as string : null, signature: address, authored: address != null };
}

export function workObjectPoseInputRefusal(path: RVIKPath): string | null {
  const store = internal(path)._store;
  if (!store || !internal(path)._registry) return 'The IKPath inputs are unavailable.';
  let validAddress: string | null = null;
  for (const field of WORKOBJECT_INPUTS) {
    const input = resolveSlot({ path }, field);
    if (input.path === null && (input.authored || !slotBound(path, field, null)))
      return 'Bind all seven WorkObject inputs to use the current pose.';
    if (field === 'WorkObjectValid') validAddress = input.path;
  }
  return slotTryRead(store, path, 'WorkObjectValid', validAddress) === true
    ? null : 'WorkObjectValid must be TRUE to use the current pose.';
}

/** Read-only capture using the runtime's own signal and pose conversions, without a predictor sample. */
export function currentWorkObjectHome(path: RVIKPath):
  { ok: true; pos: [number, number, number]; rot: [number, number, number] } | { ok: false; reason: string } {
  const refusal = workObjectPoseInputRefusal(path);
  if (refusal) return { ok: false, reason: refusal };
  const store = internal(path)._store!;
  const values = WORKOBJECT_INPUTS.slice(0, 6).map(field => slotTryRead(store, path, field, resolveSlot({ path }, field).path));
  if (!values.every((v): v is number => typeof v === 'number' && Number.isFinite(v)))
    return { ok: false, reason: 'All six WorkObject pose inputs must be finite numbers.' };
  if (!rigidFrame(path)) return { ok: false, reason: 'The IKPath frame must be rigid and stationary.' };
  const position = new Vector3(), rotation = new Quaternion();
  workObjectPose(values, position, rotation);
  refreshWorldMatrix(path.node);
  const home = path.node.matrixWorld.clone().invert().multiply(new Matrix4().compose(position, rotation, UNIT));
  home.decompose(position, rotation, new Vector3());
  const pos: [number, number, number] = [position.x * 1000, position.y * 1000, position.z * 1000];
  mirrorPositionGltfUnity(pos);
  return { ok: true, pos, rot: gltfQuaternionToUnityEulerDeg(rotation) };
}

/** Only an open inspector subscribes; bindings and direct SlotIO use the same refresh. */
export function subscribeWorkObjectPose(path: RVIKPath, notify: () => void): () => void {
  const store = internal(path)._store, context = internal(path)._context;
  const offs: Array<() => void> = [];
  let refusal = workObjectPoseInputRefusal(path), validAddress: string | null = null;
  let offValid: (() => void) | undefined;
  const check = () => {
    const next = workObjectPoseInputRefusal(path);
    if (next !== refusal) { refusal = next; notify(); }
  };
  const rebind = () => {
    const next = store && internal(path)._registry ? resolveSlot({ path }, 'WorkObjectValid').path : null;
    if (next === validAddress) return;
    offValid?.(); validAddress = next;
    offValid = store && next ? store.subscribeByPath(next, check) : undefined;
  };
  const changed = () => { rebind(); refusal = workObjectPoseInputRefusal(path); notify(); };
  rebind();
  if (store) {
    offs.push(store.onCatalogChanged(changed), store.onRenameEnded(changed));
  }
  if (context?.events) for (const event of ['signal-binding-applied', 'component-config-reapplied',
    'component-field-changed', 'editor-structure-changed'] as const) offs.push(context.events.on(event, changed));
  slotCommandListeners.add(check);
  return () => { offValid?.(); offs.forEach(off => off()); slotCommandListeners.delete(check); };
}

function refreshBindings(state: CoupledState, force = false): void {
  const path = state.path, registry = internal(path)._registry, store = internal(path)._store;
  if (!registry || !store) return;
  const raw = path.node.userData.realvirtual?.IKPath ?? {};
  for (const field of [...WORKOBJECT_INPUTS, ...OUTPUTS]) {
    if (state.authored.has(field) && raw[field] == null) (path as unknown as Record<string, unknown>)[field] = null;
    if (Object.hasOwn(raw, field)) state.authored.add(field); else state.authored.delete(field);
  }
  const inputs = WORKOBJECT_INPUTS.map(field => resolveSlot(state, field));
  const outputs = OUTPUTS.map(field => resolveSlot(state, field));
  const nodePath = registry.getPathForNode(path.node) ?? NodeRegistry.computeNodePath(path.node);
  const signature = [...inputs.map(v => v.signature), ...inputs.map(v => v.path)];
  const changed = force || signature.some((v, i) => v !== state.signatures[i]) || nodePath !== state.nodePath;
  if (nodePath !== state.nodePath || !state.writer) {
    clearProblem(`ikpath-workobject:${state.nodePath}`); state.reportedProblem = null;
    state.nodePath = nodePath;
    state.writer = createSignalWriter(store, `component:IKPath:${nodePath}`, 'component', { slotContext: nodePath });
    state.outputRevision = -1;
  }
  state.outputPaths = outputs.map(v => v.path);
  if (!changed) return;
  state.signatures = signature; state.paths = inputs.map(v => v.path);
  for (const off of state.wireOffs.splice(0)) off();
  WORKOBJECT_INPUTS.forEach((field, i) => {
    // A replay discards history; it never manufactures a SignalStart edge.
    state.wireOffs.push(wireValueSignal(store, state.paths[i], (_value, ctx) => {
      if (ctx?.replay) state.resetCoupledState('replay');
    }, undefined, internal(path)._context?.reapply).unsubscribe);
  });
  state.resetCoupledState('binding-change');
  if (state.running && !complete(state)) state.problem(WORKOBJECT_PROBLEM_CODES.binding);
}

function declareUncoupledInputs(path: RVIKPath): void {
  declareWorkObjectSlots(path);
}

function ensure(path: RVIKPath): CoupledState | null {
  let state = states.get(path);
  if (state) return state;
  const store = internal(path)._store;
  if (!store || !internal(path)._registry || inactivePaths.has(path)) return null;
  declareUncoupledInputs(path);
  if (!requested(path)) { inactivePaths.add(path); return null; }
  state = new CoupledState(path); states.set(path, state);
  for (const field of WORKOBJECT_INPUTS) slotDeclare(path, field, 'setter', {
    reapply: internal(path)._context?.reapply,
    apply: (_value, ctx) => { if (ctx?.replay) state!.resetCoupledState('replay'); },
    neutral: () => state!.resetCoupledState('binding-change'),
  });
  for (const field of OUTPUTS) slotDeclare(path, field, 'feedback', { initial: false });
  refreshBindings(state, true);
  const owned = state;
  state.offs.push(store.onSignalAdded(() => refreshBindings(owned)),
    store.onCatalogChanged(() => refreshBindings(owned)), store.onRenameEnded(() => refreshBindings(owned, true)));
  subscribeEvents(state);
  state.outputs(false);
  return state;
}

function subscribeEvents(state: CoupledState): void {
  const path = state.path, context = internal(path)._context;
  if (context?.events) {
    for (const event of ['layout-content-added', 'placements-materialized', 'socket-swap-completed',
      'editor-structure-changed', 'component-reloaded'] as const)
      state.offs.push(context.events.on(event, () => { refreshBindings(state); validateStructure(state); }));
    const revalidate = (event: { nodePath: string; componentType: string }): void => {
      if (!/^(IKPath|IKTarget|Drive|Kinematic)(?:_\d+)?$/.test(event.componentType)) return;
      const node = internal(path)._registry?.getNode(event.nodePath);
      if (!node) return;
      for (let n: Object3D | null = node; n; n = n.parent) {
        if (n === path.node) { validateStructure(state); return; }
      }
      for (let n: Object3D | null = path.node; n; n = n.parent) {
        if (n === node) { validateStructure(state); return; }
      }
      if (state.waypoints.some(point => point.target.node === node)) validateStructure(state);
    };
    state.offs.push(context.events.on('component-field-changed', revalidate),
      context.events.on('component-config-reapplied', revalidate));
    state.offs.push(context.events.on('signal-binding-applied', event => refreshBindings(state,
      event.componentPath === state.nodePath && WORKOBJECT_INPUTS.includes(event.slot as typeof WORKOBJECT_INPUTS[number]))),
      context.events.on('model-cleared', () => reset(path, true)),
      context.events.on('simulation-mode-changed', ({ mode }) => { if (requested(path)) path.cancel(); state.mode = mode; }),
      context.events.on('layout-content-removed', ({ root }) => {
        const under = (node: Object3D | null): boolean => {
          for (let n = node; n; n = n.parent) if (n === root) return true;
          return false;
        };
        if (under(path.node)) { reset(path, true); return; }
        const registry = internal(path)._registry;
        if (state.paths.some(p => p && under(registry?.getNode(p) ?? null))) {
          state.paths.fill(null); state.resetCoupledState('binding-change');
          if (state.running) state.problem(WORKOBJECT_PROBLEM_CODES.binding);
        }
        queueMicrotask(() => { if (states.get(path) === state) { refreshBindings(state, true); validateStructure(state); } });
      }));
  }
}

function requested(path: RVIKPath): boolean {
  const raw = path.node.userData.realvirtual?.IKPath;
  if (states.get(path)?.running || raw && Object.hasOwn(raw, 'WorkObject')) return true;
  for (const field of WORKOBJECT_INPUTS) {
    if (raw && Object.hasOwn(raw, field) || path[field] != null || slotBound(path, field, null)) return true;
  }
  return false;
}
function complete(state: CoupledState): boolean {
  const raw = state.path.node.userData.realvirtual?.IKPath;
  for (let i = 0; i < WORKOBJECT_INPUTS.length; i++) {
    if (state.paths[i] === null && !(raw?.[WORKOBJECT_INPUTS[i]] == null && slotBound(state.path, WORKOBJECT_INPUTS[i], null))) return false;
  }
  return true;
}
function rigidFrame(path: RVIKPath): boolean {
  const registry = internal(path)._registry;
  for (let n: Object3D | null = path.node; n; n = n.parent) {
    if (!n.scale.toArray().every(v => Number.isFinite(v) && Math.abs(v - 1) < 1e-8)) return false;
    if (registry?.componentOn(n, 'Drive') || Object.keys(n.userData.realvirtual ?? {})
      .some(type => /^(Drive|Kinematic)(?:_\d+)?$/.test(type))) return false;
  }
  return true;
}
function unsupported(state: CoupledState): Problem | null {
  const path = state.path, points = state.waypoints;
  if (path.nextPath || path.node.userData.realvirtual?.IKPath?.StartNextPath != null) return WORKOBJECT_PROBLEM_CODES.chaining;
  if (!['Off', 'Ratio', 'External'].includes(path.CarriageFollowMode)) return WORKOBJECT_PROBLEM_CODES.carriage;
  for (const point of points) {
    const t = point.target;
    if (t.InterpolationToTarget !== 'Linear') return WORKOBJECT_PROBLEM_CODES.ptp;
    if (t.EnableBlending) return WORKOBJECT_PROBLEM_CODES.blending;
    if (t.ToolChange !== 'None' || path.SetNewTCP) return WORKOBJECT_PROBLEM_CODES.tool;
  }
  for (let i = 0; i < points.length; i++) {
    const prev = i ? points[i - 1] : path.LoopPath ? points.at(-1) : undefined;
    if (prev && orientationOnly(prev.relative, points[i].relative, state)) return WORKOBJECT_PROBLEM_CODES.orientation;
  }
  return null;
}
function orientationOnly(a: Matrix4, b: Matrix4, state: CoupledState): boolean {
  a.decompose(state.p, state.q, state.scale); b.decompose(state.p2, state.q2, state.scale);
  // Below both tolerances the segment is null (B3: already there), not a rotation in place.
  return state.p.distanceTo(state.p2) < SAME_POSITION_M && state.q.angleTo(state.q2) > SAME_ANGLE_RAD;
}
function reentryOrientationOnly(state: CoupledState): boolean {
  // Revalidating an unchanged held command must not classify its IK/FK residual as a new rotation segment.
  // Exact pose equality keeps new source rotations and actual TCP disturbances subject to the E17 guard.
  if (state.hasCommittedPose && state.actualWorld.equals(state.committedActual)
    && state.targetWorld.equals(state.committedRequest)) return false;
  return orientationOnly(state.actualWorld, state.targetWorld, state);
}
function validateStructure(state: CoupledState): void {
  state.structuralProblem = !rigidFrame(state.path) ? WORKOBJECT_PROBLEM_CODES.frame : unsupported(state);
}

function readPose(state: CoupledState): Problem | null {
  const path = state.path, store = internal(path)._store!;
  if (!complete(state)) { state.resetCoupledState('binding-incomplete'); return WORKOBJECT_PROBLEM_CODES.binding; }
  const valid = slotTryRead(store, path, 'WorkObjectValid', state.paths[6]);
  for (let i = 0; i < 6; i++) {
    const value = slotTryRead(store, path, WORKOBJECT_INPUTS[i], state.paths[i]);
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      state.resetCoupledState('invalid'); return WORKOBJECT_PROBLEM_CODES.invalid;
    }
    state.values[i] = value;
  }
  if (valid !== true) { state.resetCoupledState('invalid'); return WORKOBJECT_PROBLEM_CODES.invalid; }
  workObjectPose(state.values, state.position, state.rotation, state.pose);
  return null;
}
function sample(state: CoupledState, dt: number): Problem | null {
  const refusal = readPose(state);
  if (refusal) return refusal;
  const path = state.path;
  if (state.predictor.validTicks && (state.position.distanceTo(state.predictor.previousPosition) * 1000 > path.TrackJumpLimit
    || state.rotation.angleTo(state.predictor.previousRotation) * 180 / Math.PI > path.TrackJumpLimitRot)) {
    state.resetCoupledState('jump');
    predictWorkObject(state.predictor, state.position, state.rotation, dt, state.ffPosition, state.ffRotation);
    state.frame.compose(state.ffPosition, state.ffRotation, UNIT);
    return WORKOBJECT_PROBLEM_CODES.jump;
  }
  predictWorkObject(state.predictor, state.position, state.rotation, dt, state.ffPosition, state.ffRotation);
  state.frame.compose(state.ffPosition, state.ffRotation, UNIT);
  return null;
}

function capturePoints(state: CoupledState): void {
  const path = state.path;
  refreshWorldMatrix(path.node);
  state.home.compose(state.p.copy(path.WorkObjectHomePos).multiplyScalar(0.001), path.WorkObjectHomeRot, UNIT);
  const inverse = state.home.clone().invert().multiply(path.node.matrixWorld.clone().invert());
  state.waypoints = path.targets.map(target => {
    refreshWorldMatrix(target.node);
    return { target, relative: inverse.clone().multiply(target.node.matrixWorld),
      rail: target.ExternalAxisPos, speed: target.LinearSpeedToTarget, acceleration: target.LinearAcceleration };
  });
  validateStructure(state);
}
function bindDrives(state: CoupledState): void {
  releaseExternalCarriage(state);
  const robot = state.path.robot;
  const rail = externalAxisOf(robot);
  const next = robot ? [...robot.getAxisDrives(), ...(rail && state.path.CarriageFollowMode !== 'External' ? [rail.drive] : [])] : [];
  for (const d of state.activeDrives) if (driveOwners.get(d) === state) driveOwners.delete(d);
  state.activeDrives = next;
  for (const d of next) driveOwners.set(d, state);
}
function adoptActivePath(state: CoupledState): void {
  const path = state.path, i = internal(path);
  if (!path.targets.length) return;
  capturePoints(state);
  state.index = Math.max(0, state.waypoints.findIndex(point => point.target === path.CurrentTarget));
  const point = state.waypoints[state.index];
  if (!point) return;
  state.running = true; state.entering = state.index === 0 && path.NumTarget === 0;
  state.phase = i._linActive && i._linDist > 0 ? i._linPos / i._linDist
    : path.LastTarget === path.CurrentTarget ? 1 : 0;
  state.end = path.PathIsFinished; state.wait = i._checkNextTargetTimer;
  state.waitingSignal = path.WaitForSignal; state.holdBefore = path.signalHoldActive;
  state.startRelative.copy(state.waypoints[Math.max(0, state.index - 1)].relative);
  state.startRail = externalAxisOf(path.robot)?.drive.currentPosition ?? 0;
  state.startEW0 = state.waypoints[Math.max(0, state.index - 1)].rail;
  Object.assign(state.profile, { distance: i._linDist, position: i._linPos, speed: i._linSpeed, decel: i._linDecel });
  state.resetCoupledState('binding-change'); bindDrives(state);
  if (!complete(state)) state.problem(WORKOBJECT_PROBLEM_CODES.binding);
  else if (!state.structuralProblem && workObjectChainUnsupported(path, i._registry!, i._store!))
    state.problem(WORKOBJECT_PROBLEM_CODES.chain);
}
function isExternalCarriage(state: CoupledState, drive: RVDrive): boolean {
  return state.path.CarriageFollowMode === 'External' && externalAxisOf(state.path.robot)?.drive === drive;
}
/** Relinquish only a rail previously held by this coupled path. */
function releaseExternalCarriage(state: CoupledState): void {
  const drive = externalAxisOf(state.path.robot)?.drive;
  if (!drive || !isExternalCarriage(state, drive)) return;
  const index = state.activeDrives.indexOf(drive);
  if (index < 0 && driveOwners.get(drive) !== state && !state.deferred.has(drive)) return;
  if (axisOwner(drive) === null) drive.positionOverwrite = false;
  if (driveOwners.get(drive) === state) driveOwners.delete(drive);
  if (index >= 0) state.activeDrives.splice(index, 1);
  state.deferred.delete(drive);
}
function mayHoldDrive(state: CoupledState, drive: RVDrive): boolean {
  if (isExternalCarriage(state, drive)) return false;
  const owner = axisOwner(drive);
  return !isRemoteOwnershipActive() && !robotTools.group?.ownerOf(state.path.robot!)
    && (owner === null || owner === state.path) && !isDriveExternallyCommanded(drive, true);
}
function authority(state: CoupledState): boolean {
  return !!state.path.robot && motionAuthorityOf(state.path.robot, state.path, state.path.CarriageFollowMode === 'External').owner === 'none';
}

/** A candidate is completely validated before the first axis is touched. */
function solve(state: CoupledState, target: Matrix4, railValue: number | undefined, checkStep = true): number[] | null {
  const robot = state.path.robot;
  if (!robot) return null;
  refreshWorldMatrix(robot.node);
  const drives = robot.getAxisDrives(), seed = state.seed;
  seed.length = drives.length;
  for (let i = 0; i < drives.length; i++) seed[i] = drives[i].currentPosition;
  state.solveOptions.external.valueMm = railValue;
  const result = solveRobotToWorldPose(robot, target, seed, undefined,
    state.solveOptions);
  if (!result.reachable || !result.angles || result.angles.length !== drives.length) return null;
  const angles = resolveAxisPositions(result.angles, drives, state.angles, seed);
  if (!angles || !angles.every(Number.isFinite) || checkStep && linMaxJump(angles, seed, drives) > LIN_MAX_STEP_JUMP_DEG) return null;
  return angles;
}
function railTarget(state: CoupledState, world: Matrix4, relative: Matrix4, phase: number, raw = false): number | undefined {
  const link = externalAxisOf(state.path.robot);
  if (!link) return undefined;
  if (state.path.CarriageFollowMode === 'External') return link.drive.currentPosition;
  refreshWorldMatrix(link.drive.node);
  const frame = computeExternalAxisFrame(link, state.railFrame);
  if (!frame) return NaN;
  state.axis.fromArray(frame.direction).transformDirection(frame.f0World);
  const point = state.waypoints[state.index];
  const e = state.entering ? state.startRail + (point.rail - state.startRail) * phase
    : state.startEW0 + (point.rail - state.startEW0) * phase;
  state.p.setFromMatrixPosition(state.path.CarriageFollowMode === 'Ratio'
    ? state.scratch.multiplyMatrices(state.frame, relative) : world).multiplyScalar(1000);
  workObjectHomeWorld(state.path, state.scratch).multiply(relative);
  state.p2.setFromMatrixPosition(state.scratch).multiplyScalar(1000);
  const desired = carriageTarget(state.path.CarriageFollowMode, state.path.CarriageFollowRatio,
    state.path.CarriageFollowMode === 'Ratio' ? point.rail : e, state.p, state.p2, state.axis, state.carriage);
  if (state.path.CarriageFollowMode === 'Ratio')
    carriageTarget('Ratio', 1, point.rail, state.p, state.p2, state.axis, state.mirror);
  return raw ? desired : railWithinStroke(desired, link.drive);
}
function railWithinStroke(desired: number, drive: RVDrive): number {
  if (!drive.UseLimits) return desired;
  // B2: pose noise just past a stroke end snaps onto it; anything further stays a named refusal.
  const { LowerLimit: lower, UpperLimit: upper } = drive;
  if (desired < lower) return desired >= lower - RAIL_SNAP_MM ? lower : NaN;
  if (desired > upper) return desired <= upper + RAIL_SNAP_MM ? upper : NaN;
  return desired;
}
function railFor(state: CoupledState, world: Matrix4, relative: Matrix4, phase: number, dt: number): number | undefined {
  const path = state.path, ratio = path.CarriageFollowMode === 'Ratio';
  let desired = railTarget(state, world, relative, phase, ratio && (path.CarriageLag > 0 || path.CarriageReserve));
  if (ratio && desired !== undefined && Number.isFinite(desired)) {
    const candidate = state.trackingCandidate;
    candidate.e_ref = state.carriage.value;
    candidate.e_lag = !state.lagPrimed || !(path.CarriageLag > 0) ? candidate.e_ref
      : state.tracking.e_lag + (1 - Math.exp(-dt / path.CarriageLag)) * (candidate.e_ref - state.tracking.e_lag);
    state.trackingPending = true;
    // Keep the original arithmetic path exactly when both features are off.
    if (path.CarriageLag > 0 || path.CarriageReserve) desired = candidate.e_lag;
  }
  return trackRail(state, desired, dt);
}
function trackRail(state: CoupledState, desired: number | undefined, dt: number): number | undefined {
  const link = externalAxisOf(state.path.robot);
  state.trackerPending = false;
  if (state.path.CarriageFollowMode === 'External') return desired;
  const filtered = state.path.CarriageFollowMode === 'Ratio' && (state.path.CarriageLag > 0 || state.path.CarriageReserve);
  // The disabled-feature path retains main's endpoint refusal and arithmetic.
  // With filtering/reserve, stroke belongs to the final controller candidate.
  // Deliberate in plan-2645 P2b: the running lag/reserve controller clamps
  // stroke, while start and acknowledgement still validate the raw reference.
  if (link && desired !== undefined && !filtered) desired = railWithinStroke(desired, link.drive);
  if (link && desired !== undefined && (state.path.CarriageFollowMode === 'Ratio' || state.entering || state.needsReentry)) {
    const drive = link.drive;
    // Validate telemetry before either controller, including tracker priming at v = 0.
    if (!finiteCarriageState(drive)) {
      state.problem(WORKOBJECT_PROBLEM_CODES.driveState); return NaN;
    }
    if (state.path.CarriageFollowMode === 'Ratio' && drive.UseAcceleration && drive.Acceleration > 0) {
      if (!Number.isFinite(desired)) return NaN;
      const input = state.trackerInput;
      input.e = state.tracker.primed ? state.tracker.e : drive.currentPosition;
      input.v = state.tracker.primed ? state.tracker.v : 0; input.primed = true;
      const limits = state.trackerLimits;
      limits.vmax = Math.abs(drive.TargetSpeed); limits.accel = drive.Acceleration;
      limits.lower = drive.UseLimits ? drive.LowerLimit : undefined;
      limits.upper = drive.UseLimits ? drive.UpperLimit : undefined;
      stepCarriageTracker(input, desired, limits, dt, state.trackerCandidate);
      state.trackerPending = Number.isFinite(state.trackerCandidate.e);
      return state.trackerCandidate.e;
    }
    return clampCarriage(desired, link.drive, dt);
  }
  return desired;
}

/** Every rung starts from the same committed filter/tracker, never another
 * probe's state. Only the selected candidate reaches the axis commit below. */
function reserveRail(state: CoupledState, step: number, dt: number): number | undefined {
  const desired = state.trackingCandidate.e_lag, mirror = state.mirror.value;
  return trackRail(state, step === 0 ? desired : step === 3 ? mirror
    : mirror + RESERVE_FACTORS[step] * (desired - mirror), dt);
}
function solveCarriage(state: CoupledState, dt: number, initial: number | undefined): number[] | null {
  const path = state.path;
  state.selectedRail = initial;
  if (path.CarriageFollowMode !== 'Ratio' || !path.CarriageReserve || !state.trackingPending)
    return initial !== undefined && !Number.isFinite(initial) ? null : solve(state, state.targetWorld, initial);
  let step = state.reserveStep;
  let angles: number[] | null = null;
  for (; step <= 3; step++) {
    const rail = reserveRail(state, step, dt);
    angles = rail !== undefined && !Number.isFinite(rail) ? null : solve(state, state.targetWorld, rail);
    if (angles) { state.selectedRail = rail; break; }
  }
  if (!angles) return null;
  state.reserveCandidateStep = step;
  state.reserveCandidateTicks = 0;
  if (step === state.reserveStep && step > 0) {
    state.selectedAngles.length = angles.length;
    for (let n = 0; n < angles.length; n++) state.selectedAngles[n] = angles[n];
    Object.assign(state.trackerSelected, state.trackerCandidate);
    state.trackerSelectedPending = state.trackerPending;
    const higherRail = reserveRail(state, step - 1, dt);
    const higher = higherRail !== undefined && !Number.isFinite(higherRail) ? null : solve(state, state.targetWorld, higherRail);
    const successes = higher ? state.reserveHoldTicks + 1 : 0;
    if (higher && successes >= RESERVE_HYSTERESIS_TICKS) {
      state.selectedRail = higherRail; state.reserveCandidateStep = step - 1;
      return higher;
    }
    state.reserveCandidateTicks = successes;
    Object.assign(state.trackerCandidate, state.trackerSelected);
    state.trackerPending = state.trackerSelectedPending;
    angles = state.selectedAngles;
  }
  return angles;
}
function interpolate(a: Matrix4, b: Matrix4, phase: number, out: Matrix4, state: CoupledState): void {
  a.decompose(state.p, state.q, state.scale); b.decompose(state.p2, state.q2, state.scale);
  out.compose(state.p.lerp(state.p2, phase), state.q.slerp(state.q2, phase), UNIT);
}
function distance(a: Matrix4, b: Matrix4, state: CoupledState): number {
  return state.p.setFromMatrixPosition(a).distanceTo(state.p2.setFromMatrixPosition(b));
}

function start(path: RVIKPath): void {
  inactivePaths.delete(path);
  const state = ensure(path);
  if (!state || state.running && !(state.end && path.PathIsFinished)) return;
  const i = internal(path); i._autoStartPending = false;
  // plan-2585: the start cause of this run (self start from step(), else explicit).
  i._autoStarted = i._autoCall; i._autoCall = false; i._claimStart = false;
  refreshBindings(state);
  if (state.fault) { state.outputs(false); return; }
  capturePoints(state);
  let code = state.mode !== 'continuous' ? WORKOBJECT_PROBLEM_CODES.des : !complete(state) ? WORKOBJECT_PROBLEM_CODES.binding
    : state.structuralProblem;
  if (!code && workObjectChainUnsupported(path, internal(path)._registry!, internal(path)._store!)) code = WORKOBJECT_PROBLEM_CODES.chain;
  if (!code && !authority(state)) {
    // plan-2693 P2: refused only by a foreign axis claim -> pending start with the
    // claim notice, retried on release (as the plain path), never a latched fault.
    if (i._ownershipPaused) { i._claimStart = true; path.PathIsFinished = false; path.reportPause(true); return; }
    code = WORKOBJECT_PROBLEM_CODES.authority;
  }
  if (code || !state.waypoints.length) { if (code) state.problem(code, true); return; }
  // Start can be requested outside POST. Read a level without advancing the predictor.
  if (!state.sampled) {
    code = readPose(state);
    if (code) { state.problem(code, true); return; }
  }
  // Only start/reset clear hasCommittedPose; resetCoupledState must retain it to avoid the R3f residual fault.
  state.resetCoupledState('start'); state.hasCommittedPose = false; state.hasTracking = false;
  state.frame.compose(state.position, state.rotation, UNIT);
  if (!state.readActual(state.actualWorld)) { state.problem(WORKOBJECT_PROBLEM_CODES.entry, true); return; }
  state.index = 0; state.phase = 0; state.end = false; state.wait = 0; state.waitingSignal = false;
  state.relative.copy(state.waypoints[0].relative);
  state.targetWorld.multiplyMatrices(state.frame, state.relative);
  if (orientationOnly(state.actualWorld, state.targetWorld, state)) { state.problem(WORKOBJECT_PROBLEM_CODES.orientation, true); return; }
  const link = externalAxisOf(path.robot);
  state.startRail = link?.drive.currentPosition ?? 0; state.entering = true;
  const entryRail = railTarget(state, state.targetWorld, state.relative, 1);
  if (entryRail !== undefined && !Number.isFinite(entryRail) || !solve(state, state.targetWorld, entryRail, false)) {
    state.problem(WORKOBJECT_PROBLEM_CODES.entry, true); return;
  }
  // The end hold still owns this path; restarting it needs no second handover.
  const refusal = state.running ? undefined : robotTools.current?.pathStart(path);
  if (refusal) { state.problem(WORKOBJECT_PROBLEM_CODES.authority, true); return; }
  clearProblem(`ikpath-workobject:${state.nodePath}`); state.reportedProblem = null;
  state.running = true; state.needsReentry = true; state.entering = true;
  state.holdBefore = path.signalHoldActive;
  state.startEW0 = state.waypoints[0].rail;
  bindDrives(state);
  path.PathIsActive = true; path.PathIsFinished = false; path.NumTarget = 0;
  path.CurrentTarget = state.waypoints[0].target; path.LastTarget = null; path.WaitForSignal = false;
  i._runSeq++; i._waitForStartTimer = 0.1;
  i.setSignal(i._signalIsStartedAddr, true); i.setSignal(i._signalEndedAddr, false);
  i.emitRun('started'); state.outputs(false);
}

function arrive(state: CoupledState): void {
  const path = state.path, i = internal(path), point = state.waypoints[state.index], seq = path.runSeq;
  i.emitRun('target-reached', state.index);
  if (!state.running || path.runSeq !== seq) return;
  point.target.onAtTarget();
  if (!state.running || path.runSeq !== seq) return;
  if (point.target.setSignalAddr && point.target.SetSignalDuration > 0)
    i._pendingReset = { addr: point.target.setSignalAddr, at: i._simTime + point.target.SetSignalDuration };
  path.LastTarget = point.target;
  path.NumTarget = state.index + 1;
  state.waitingSignal = !!point.target.waitForSignalAddr;
  path.WaitForSignal = state.waitingSignal;
  state.wait = Math.max(0, point.target.WaitForSeconds);
  state.end = state.index === state.waypoints.length - 1;
  if (state.end && !state.waitingSignal && !state.wait) finish(state);
}
function finish(state: CoupledState): void {
  const path = state.path, i = internal(path);
  if (path.PathIsFinished) return;
  path.PathIsFinished = true;
  i.setSignal(i._signalEndedAddr, true); i.setSignal(i._signalIsStartedAddr, false); i.emitRun('finished');
}
function advance(state: CoupledState): void {
  if (state.end && !state.path.PathIsFinished) { finish(state); return; }
  if (state.end && !state.path.LoopPath) return;
  const path = state.path;
  if (!authority(state)) { state.problem(WORKOBJECT_PROBLEM_CODES.authority); return; }
  if (state.end) {
    validateStructure(state);
    if (state.structuralProblem) { state.problem(state.structuralProblem); return; }
    const i = internal(path); i._runSeq++;
    i.setSignal(i._signalIsStartedAddr, true); i.setSignal(i._signalEndedAddr, false); i.emitRun('started');
    if (!state.running) return;
  }
  state.startRelative.copy(state.waypoints[state.index].relative);
  state.startEW0 = state.waypoints[state.index].rail;
  state.index = state.end ? 0 : state.index + 1;
  state.end = false; state.phase = 0; state.entering = false;
  Object.assign(state.profile, { distance: distance(state.startRelative, state.waypoints[state.index].relative, state),
    position: 0, speed: 0, decel: false });
  const rail = externalAxisOf(path.robot)?.drive, point = state.waypoints[state.index];
  state.railProfileActive = !!rail && path.CarriageFollowMode === 'Off';
  if (rail && state.railProfileActive) {
    const accelerates = rail.UseAcceleration && rail.Acceleration > 0;
    const channels = [
      { delta: state.profile.distance * 1000, speed: point.speed, acceleration: point.acceleration, jerk: 0 },
      { delta: Math.abs(point.rail - state.startEW0), speed: rail.TargetSpeed,
        acceleration: accelerates ? rail.Acceleration : 0, jerk: accelerates && rail.SmoothAcceleration && rail.Jerk > 0 ? rail.Jerk : 0 },
    ];
    if (externalProfileRefusal(channels)) { state.problem(WORKOBJECT_PROBLEM_CODES.unreachable); return; }
    state.railProfile.start(externalProfileLimits(channels));
  } else state.railProfile.dispose();
  path.PathIsFinished = false; path.NumTarget = state.index; path.CurrentTarget = state.waypoints[state.index].target;
}

function step(path: RVIKPath, dt: number, mode?: 'continuous' | 'des'): void {
  if (inactivePaths.has(path)) return;
  const state = ensure(path);
  if (state && mode && state.mode !== mode) { if (requested(path)) path.cancel(); state.mode = mode; }
  if (!state || !(dt > 0) || !Number.isFinite(dt) || state.mode !== 'continuous') return;
  if (!requested(path)) { reset(path, true); declareUncoupledInputs(path); inactivePaths.add(path); return; }
  releaseExternalCarriage(state);
  if (path.PathIsActive && !state.running) adoptActivePath(state);
  const i = internal(path), hold = path.signalHoldActive, falling = state.holdBefore && !hold;
  if (falling && state.fault) state.pendingAck = true;
  state.holdBefore = hold;
  const cause = sample(state, dt); state.sampled = true;
  state.trackerPending = false;
  state.trackingPending = false;
  if (!Object.is(state.lagConfig, path.CarriageLag) || state.reserveConfig !== path.CarriageReserve
    || state.carriageMode !== path.CarriageFollowMode || !Object.is(state.carriageRatio, path.CarriageFollowRatio)) {
    state.lagPrimed = false; state.reserveStep = 0; state.reserveHoldTicks = 0;
    state.lagConfig = path.CarriageLag; state.reserveConfig = path.CarriageReserve;
    state.carriageMode = path.CarriageFollowMode; state.carriageRatio = path.CarriageFollowRatio;
  }
  let railCheckpoint: ExternalProfileCheckpoint | null = null, committed = false;
  try {
    const trigger = path.StartPath || i._startSignalValue;
    if (hold) { i._startBefore = trigger && !(path.StartPath && i._autoStartPending); state.needsReentry = true; state.reentryChecked = false; }
    else {
      if (i._waitForStartTimer > 0) i._waitForStartTimer -= dt;
      const wasRunning = state.running;
      // plan-2585: fixedUpdate rearms a released StartPath level; blocked
      // SignalStart edges stay consumed. Use the same public start entry as
      // the plain run; it dispatches back to this runtime through the port.
      // A start refused by an axis claim is retried once the claim is gone.
      const retry = i._claimStart && !i._ownershipPaused && (!i._autoStarted || autoStartAllowed(path));
      if ((retry || !i._startBefore && trigger && autoStartAllowed(path))
        && (!state.running || state.end && path.PathIsFinished) && i._waitForStartTimer <= 0) {
        i._autoCall = !retry || i._autoStarted; path.startPath();
      }
      i._startBefore = trigger;
      // An auto-start in POST follows this tick's ordinary drive callbacks.
      // Reserve its first commit for the next tick's deferred drive pass.
      if (!wasRunning && state.running) { state.outputs(false); return; }
    }
    if (!state.running) {
      if (cause && state.fault) state.problem(cause, true);
      if (state.fault && state.pendingAck && !cause) {
        let refusal = state.structuralProblem;
        if (!authority(state)) refusal = WORKOBJECT_PROBLEM_CODES.authority;
        const first = state.waypoints[0];
        if (!refusal && first) {
          state.index = 0; state.entering = true; state.relative.copy(first.relative);
          state.targetWorld.multiplyMatrices(state.frame, first.relative);
          const rail = railTarget(state, state.targetWorld, first.relative, 1);
          if (!state.readActual(state.actualWorld)) refusal = WORKOBJECT_PROBLEM_CODES.entry;
          else if (orientationOnly(state.actualWorld, state.targetWorld, state)) refusal = WORKOBJECT_PROBLEM_CODES.orientation;
          else if (rail !== undefined && !Number.isFinite(rail) || !solve(state, state.targetWorld, rail, false))
            refusal = WORKOBJECT_PROBLEM_CODES.entry;
        }
        if (refusal) state.problem(refusal, true);
        if (!refusal) {
          state.fault = null; state.pendingAck = false; state.reportedProblem = null;
          clearProblem(`ikpath-workobject:${state.nodePath}`); state.resetCoupledState('hold-release');
        }
      }
      state.outputs(false); return;
    }
    let refusal = cause ?? state.structuralProblem;
    if (!authority(state)) refusal = WORKOBJECT_PROBLEM_CODES.authority;
    if (refusal) { state.problem(refusal); return; }
    if (hold) { state.outputs(false); return; }
    if (state.fault && !state.pendingAck) { state.outputs(false); return; }
    if (falling) {
      // Revalidate IK below before acknowledging an unreachable cause.
      state.resetCoupledState('hold-release', dt);
    }
    if (state.predictor.validTicks < 2 && !state.pendingAck) { state.outputs(false); return; }
    const point = state.waypoints[state.index];
    if (!Number.isFinite(point.speed) || !(point.speed > 0) || !Number.isFinite(path.SpeedOverride)
      || !Number.isFinite(point.acceleration)) { state.problem(WORKOBJECT_PROBLEM_CODES.unreachable); return; }
    if (!state.readActual(state.actualWorld)) { state.problem(WORKOBJECT_PROBLEM_CODES.unreachable); return; }
    let nextPhase = state.phase, arrived = false, reentered = false;
    if (state.entering) state.relative.copy(point.relative);
    else interpolate(state.startRelative, point.relative, state.phase, state.relative, state);
    if (!state.entering && state.phase < 1 && !state.needsReentry) {
      if (state.railProfileActive) {
        railCheckpoint = state.railProfile.checkpoint(state.railCheckpoint, state.railCheckpointNative);
        nextPhase = state.railProfile.step(dt, Math.max(0.0001, Math.min(10, path.SpeedOverride)));
      } else nextPhase = linProfileStep(state.profile, point.speed, point.acceleration, dt,
        path.SpeedOverride, 1, state.candidateProfile);
      interpolate(state.startRelative, point.relative, nextPhase, state.relative, state);
      arrived = nextPhase === 1;
    }
    state.targetWorld.multiplyMatrices(state.frame, state.relative);
    // Entry/re-entry starts from the held ACTUAL TCP every tick; a moving frame
    // can never turn interpolation of a stale endpoint into an unbounded step.
    if (state.needsReentry || state.entering) {
      if (!state.reentryChecked) {
        if (reentryOrientationOnly(state)) { state.problem(WORKOBJECT_PROBLEM_CODES.orientation); return; }
        state.reentryChecked = true;
      }
      const length = distance(state.actualWorld, state.targetWorld, state);
      if (state.entering) {
        // Allow twice the initial length/speed duration plus one second for a moving frame and settling.
        // Count only eligible motion ticks; Hold, faults and predictor warm-up do not consume the budget.
        if (!state.entryTickLimit) {
          const speed = point.speed * 0.001 * path.SpeedOverride;
          state.entryTickLimit = Math.ceil((2 * length / Math.max(speed, 1e-9) + 1) / dt);
        }
        if (state.entryTicks >= state.entryTickLimit) { state.problem(WORKOBJECT_PROBLEM_CODES.unreachable); return; }
      }
      const fraction = length > 1e-12 ? Math.min(1, point.speed * 0.001 * path.SpeedOverride * dt / length) : 1;
      if (state.entering) nextPhase = state.phase + (1 - state.phase) * fraction;
      interpolate(state.actualWorld, state.targetWorld, fraction, state.targetWorld, state);
      reentered = fraction === 1;
      arrived = state.entering && reentered;
    }
    const initialRail = railFor(state, state.targetWorld, state.relative, nextPhase, dt);
    if (initialRail !== undefined && !Number.isFinite(initialRail) && state.fault === WORKOBJECT_PROBLEM_CODES.driveState) return;
    const angles = solveCarriage(state, dt, initialRail), rail = state.selectedRail;
    if (!angles) { state.problem(WORKOBJECT_PROBLEM_CODES.unreachable); return; }
    if (!authority(state)) { state.problem(WORKOBJECT_PROBLEM_CODES.authority); return; }
    if (state.fault && state.pendingAck) {
      state.fault = null; state.pendingAck = false; state.reportedProblem = null;
      clearProblem(`ikpath-workobject:${state.nodePath}`);
    }
    if (state.predictor.validTicks < 2) { state.reentryChecked = false; state.outputs(false); return; }
    if (state.entering) state.entryTicks++;
    // Commit ALL axes, then refresh transforms. Never call transport or diagnostics here.
    const drives = path.robot!.getAxisDrives(), link = externalAxisOf(path.robot);
    if (link && rail !== undefined && path.CarriageFollowMode !== 'External') commandAxisPosition(link.drive, rail);
    for (let n = 0; n < drives.length; n++) commandAxisPosition(drives[n], angles[n]);
    committed = true;
    if (state.trackerPending) Object.assign(state.tracker, state.trackerCandidate);
    else state.tracker.primed = false;
    if (state.trackingPending && rail !== undefined) {
      state.trackingCandidate.e = rail;
      Object.assign(state.tracking, state.trackingCandidate);
      state.lagPrimed = true; state.hasTracking = true;
      state.reserveStep = path.CarriageReserve ? state.reserveCandidateStep : 0;
      state.reserveHoldTicks = path.CarriageReserve ? state.reserveCandidateTicks : 0;
    } else state.lagPrimed = false;
    for (const drive of state.activeDrives) { if (isExternalCarriage(state, drive)) continue; if (!drive.dynamicAxis) drive.positionOverwrite = true; drive.applyToNode(); }
    refreshWorldMatrix(path.robot!.node);
    path.robot!.getTcpNode() && refreshWorldMatrix(path.robot!.getTcpNode()!);
    refreshCoupledTools();
    if (!state.railProfileActive && !state.entering && state.phase < 1 && !state.needsReentry) Object.assign(state.profile, state.candidateProfile);
    state.phase = nextPhase;
    let within = false;
    if (state.readActual(state.actualWorld)) {
      state.committedRequest.multiplyMatrices(state.frame, state.relative);
      state.committedActual.copy(state.actualWorld); state.hasCommittedPose = true;
      state.actualWorld.decompose(state.p, state.q, state.scale); state.targetWorld.decompose(state.p2, state.q2, state.scale);
      within = state.p.distanceTo(state.p2) * 1000 <= path.InSyncTolerance
        && state.q.angleTo(state.q2) * 180 / Math.PI <= path.InSyncToleranceRot;
    }
    if (reentered && within) state.needsReentry = false;
    if (state.entering && !within) arrived = false;
    state.outputs(!state.needsReentry && within);
    i._simTime += dt;
    if (i._pendingReset && i._simTime >= i._pendingReset.at) { i.setSignal(i._pendingReset.addr, false); i._pendingReset = null; }
    if (arrived) arrive(state);
    if (!state.running) return;
    if (arrived && state.entering) { state.entering = false; state.phase = 1; }
    if (!arrived && state.phase === 1 && !state.needsReentry) {
      if (state.waitingSignal) {
        if (internal(path)._store?.getBoolByPath(point.target.waitForSignalAddr!)) { state.waitingSignal = false; path.WaitForSignal = false; }
      } else if (state.wait > 0) state.wait = Math.max(0, state.wait - dt);
      else advance(state);
    }
  } finally {
    if (railCheckpoint && !committed && state.running) state.railProfile.restore(railCheckpoint);
    state.trackerPending = false;
    state.trackingPending = false;
    state.sampled = false;
    flushDrives(state, dt);
  }
}

function flushDrives(state: CoupledState, dt: number): void {
  state.flushing = true;
  try {
    // Drives that already belonged to a live/foreign controller were never
    // deferred. Each remaining drive executes its ONE update after the commit.
    for (const drive of state.deferred) {
      if (isExternalCarriage(state, drive)) continue;
      if (!drive.dynamicAxis) drive.positionOverwrite = state.running && mayHoldDrive(state, drive);
      drive.update(dt);
    }
  } finally { state.deferred.clear(); state.flushing = false; }
}
function reset(path: RVIKPath, dispose = false): void {
  const state = states.get(path);
  if (!state) {
    if (dispose) for (const field of WORKOBJECT_INPUTS) slotUndeclare(path, field);
    return;
  }
  releaseExternalCarriage(state);
  state.running = false; state.fault = null; state.pendingAck = false; state.reportedProblem = null; state.phase = 0; state.index = 0;
  state.wait = 0; state.waitingSignal = false; state.end = false; state.entering = true; state.waypoints = [];
  state.railProfile.dispose(); state.railProfileActive = false; state.hasCommittedPose = false; state.hasTracking = false;
  state.resetCoupledState(dispose ? 'dispose' : 'reset'); state.outputs(false);
  clearProblem(`ikpath-workobject:${state.nodePath}`);
  for (const drive of state.activeDrives) {
    if (driveOwners.get(drive) === state) driveOwners.delete(drive);
    if (!drive.dynamicAxis && mayHoldDrive(state, drive)) drive.positionOverwrite = false;
  }
  state.activeDrives = []; state.deferred.clear();
  if (dispose) {
    for (const off of [...state.wireOffs, ...state.offs]) off();
    for (const field of [...WORKOBJECT_INPUTS, ...OUTPUTS]) slotUndeclare(path, field);
    states.delete(path);
  }
}

export interface CoupledPathPort {
  carriageTracking(path: RVIKPath): Readonly<CarriageTracking> | null;
  bound(path: RVIKPath): boolean;
  init(path: RVIKPath, context?: ComponentContext): void;
  reapply(path: RVIKPath, field?: string): void;
  start(path: RVIKPath): void;
  step(path: RVIKPath, dt: number, mode?: 'continuous' | 'des'): void;
  reset(path: RVIKPath, dispose?: boolean): void;
  deferDrive(drive: RVDrive): boolean;
  /**
   * plan-2585 B9 (read-only): the frame a running coupled path is drawn in, `W(t) · W0^-1`
   * (W(t) the predicted WorkObject pose of the run, W0 the path frame times its home), so a
   * point P is drawn at `out · P`. False when the path is not coupled or not running.
   * Nothing is written or stored (component-model 10).
   */
  displayFrame(path: RVIKPath, out: Matrix4): boolean;
  /**
   * plan-2585 B9 on a rail (read-only): the rail value the coupled run uses at the drawn
   * pose `display` of target `index` - its own ExternalAxisPos in mode Off, plus the ratio
   * share of the displacement along the rail in mode Ratio. Undefined when the path is not
   * running coupled or the robot has no rail.
   */
  displayRail(path: RVIKPath, index: number, display: Matrix4): number | undefined;
}
const _display = new Matrix4(), _railFrame = createExternalAxisFrame();
const _railAxis = new Vector3(), _shown = new Vector3(), _taught = new Vector3(), _railOut = { value: 0 };
export const coupledPathPort: CoupledPathPort = {
  carriageTracking(path) {
    const state = states.get(path);
    return path.CarriageFollowMode === 'Ratio' && state?.hasTracking ? state.trackingView : null;
  },
  bound: requested,
  init(path) {
    inactivePaths.delete(path);
    const state = ensure(path);
    if (state && path.PathIsActive && !state.running) adoptActivePath(state);
  },
  reapply(path, field) {
    inactivePaths.delete(path);
    const state = ensure(path);
    if (state) {
      if (!field || field === 'CarriageLag' || field === 'CarriageReserve' || field === 'CarriageFollowRatio'
        || field === 'CarriageFollowMode') {
        state.lagPrimed = false; state.reserveStep = 0; state.reserveHoldTicks = 0;
      }
      refreshBindings(state, !field || WORKOBJECT_INPUTS.includes(field as typeof WORKOBJECT_INPUTS[number]));
      validateStructure(state);
      if (!requested(path)) { reset(path, true); declareUncoupledInputs(path); inactivePaths.add(path); return; }
    }
    if (state?.running && (field === 'WorkObjectHomePos' || field === 'WorkObjectHomeRot')) {
      capturePoints(state);
      if (!state.entering && state.waypoints.length)
        state.startRelative.copy(state.waypoints[(state.index + state.waypoints.length - 1) % state.waypoints.length].relative);
      state.resetCoupledState('home-change');
    }
  },
  start, step, reset,
  displayFrame(path, out) {
    const state = states.get(path);
    if (!state?.running || !state.waypoints.length) return false;
    out.multiplyMatrices(state.frame, workObjectHomeWorld(path, _display).invert());
    return true;
  },
  displayRail(path, index, display) {
    const state = states.get(path), target = path.targets[index], link = externalAxisOf(path.robot);
    if (!state?.running || !target || !link) return undefined;
    if (path.CarriageFollowMode === 'External') return link.drive.currentPosition;
    if (path.CarriageFollowMode !== 'Ratio') return target.ExternalAxisPos;
    refreshWorldMatrix(link.drive.node);
    const frame = computeExternalAxisFrame(link, _railFrame);
    if (!frame) return NaN;
    _railAxis.fromArray(frame.direction).transformDirection(frame.f0World);
    _shown.setFromMatrixPosition(display).multiplyScalar(1000);
    _taught.setFromMatrixPosition(target.node.matrixWorld).multiplyScalar(1000);
    return carriageTarget('Ratio', path.CarriageFollowRatio, target.ExternalAxisPos, _shown, _taught, _railAxis, _railOut);
  },
  deferDrive(drive) {
    const state = driveOwners.get(drive);
    if (state) releaseExternalCarriage(state);
    if (!state?.running || state.flushing || isExternalCarriage(state, drive)) return false;
    if (!mayHoldDrive(state, drive)) { if (!drive.dynamicAxis) drive.positionOverwrite = false; return false; }
    state.deferred.add(drive); return true;
  },
};

/** Read-only diagnostic state for the inspector and measurement fixtures. */
export function coupledPathState(path: RVIKPath): Readonly<Pick<CoupledState,
  'running' | 'fault' | 'pendingAck' | 'phase' | 'index' | 'lastReset' | 'needsReentry' | 'predictor'
  | 'entering' | 'entryTicks' | 'entryTickLimit' | 'tracker' | 'lagPrimed' | 'reserveStep' | 'reserveHoldTicks'>> | null {
  return states.get(path) ?? null;
}
