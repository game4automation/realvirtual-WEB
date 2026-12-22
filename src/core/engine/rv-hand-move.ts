// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Euler, Quaternion, Vector3, type Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { RVMovable } from './rv-free-body';
import { handMoveReadiness, HandMoveError, type HandMoveRefusal } from './rv-hand-move-readiness';
export { handMoveReadiness, HandMoveError, type HandMoveRefusal } from './rv-hand-move-readiness';
export { MuHandDrag, moveMUs, type MuHandTarget } from './rv-hand-move-mu';
import { transformDragBackend, type MovablePose } from './rv-movable-drag-backend';

/** No plugin imports. Both command and gesture use this runtime-only engine port. */
export interface HandMoveViewer {
  readonly registry: NodeRegistry | null;
  readonly currentModelRoot: Object3D | null;
  readonly modes: { readonly activeMode: string | null } | null;
  readonly runtime: { readonly state: string };
}
export interface MovableHandTarget { kind: 'movable'; node: Object3D; movable: RVMovable }
const refused = (code: string, reason: string): HandMoveRefusal => ({ code, reason });
const poseOwners = new WeakMap<object, Map<Object3D, string>>();
const OWNER_TYPE = /^(Drive|FreeBody|MU|MovingUnit|KinematicMechanism|KinematicJoint|MechanismBody|DESParticipant)(?:_\d+)?$/;
const ownershipVersions = new WeakMap<object, number>();
const activeDrags = new WeakMap<Object3D, MovableHandDrag>();
export function cancelMovableDrag(node: Object3D): void { activeDrags.get(node)?.cancel(); }
export function ensureOwnershipFresh(viewer: HandMoveViewer): void {
  if (viewer.registry && (!poseOwners.has(viewer.registry) || ownershipVersions.get(viewer.registry) !== viewer.registry.handMoveOwnershipRevision)) refreshHandMoveOwnership(viewer);
}

function extras(node: Object3D): Record<string, Record<string, unknown>> {
  return node.userData.realvirtual ?? {};
}
function groups(node: Object3D, integrated: boolean): string[] {
  return Object.entries(extras(node)).flatMap(([type, data]) =>
    (integrated ? /^Kinematic(?:_\d+)?$/.test(type) && data.IntegrateGroupEnable === true : /^Group(?:_\d+)?$/.test(type))
      && typeof data.GroupName === 'string' && data.GroupName ? [data.GroupName] : []);
}

/** Inventory at scene-ready / placement changes and before pose writes, never hover.
 * The public mechanism `links` seam includes non-descendant kinematic group followers.
 * Group expansion is conservative: an integrated group is pose-owned in Phase A.
 */
export function refreshHandMoveOwnership(viewer: HandMoveViewer): void {
  const owners = new Map<Object3D, string>();
  const nodes: Object3D[] = [];
  viewer.registry?.forEachNode((_path, node) => nodes.push(node));
  const names = new Set<string>();
  for (const { instance } of viewer.registry?.getAll<{ links?: readonly Object3D[] }>('KinematicMechanism') ?? []) {
    for (const link of instance.links ?? []) {
      owners.set(link, 'kinematic mechanism link');
      for (const name of groups(link, true)) names.add(name);
    }
  }
  // Even an inactive/not-yet-built integrator is conservatively excluded.
  for (const node of nodes) for (const name of groups(node, true)) names.add(name);
  for (let changed = true; changed;) {
    changed = false;
    for (const node of nodes) {
      if (!groups(node, false).some(name => names.has(name))) continue;
      owners.set(node, 'kinematic mechanism/group follower');
      for (const name of groups(node, true)) if (!names.has(name)) { names.add(name); changed = true; }
    }
  }
  if (viewer.registry) { poseOwners.set(viewer.registry, owners); ownershipVersions.set(viewer.registry, viewer.registry.handMoveOwnershipRevision); }
}
export function clearHandMoveOwnership(viewer: HandMoveViewer): void { if (viewer.registry) poseOwners.delete(viewer.registry); }

/** Ownership diagnostics are independent of release/workspace readiness. */
export function movablePoseOwner(node: Object3D, viewer: HandMoveViewer): string | null {
  const inventory = viewer.registry ? poseOwners.get(viewer.registry) : undefined;
  for (let cur: Object3D | null = node; cur; cur = cur.parent) {
    const path = viewer.registry?.getPathForNode(cur);
    const type = Object.keys(extras(cur)).find(key => OWNER_TYPE.test(key))
      ?? (path ? viewer.registry?.getComponentTypes(path).find(key => OWNER_TYPE.test(key)) : undefined);
    const owner = inventory?.get(cur) ?? type
      ?? (cur.userData._muRef || cur.userData._muPool || cur.userData._muSelectable ? 'MU transport' : undefined);
    if (owner) return `${owner} owns ${path ?? cur.name}`;
    if (cur === viewer.currentModelRoot || viewer.registry?.isScopeRoot(cur)) break;
  }
  return null;
}

/** Cheap ancestor-only read, also repeated immediately before every forward pose write. */
export function checkMovableDraggable(node: Object3D, viewer: HandMoveViewer): HandMoveRefusal | null {
  const readiness = handMoveReadiness(viewer);
  if (readiness) return readiness;
  const movable = viewer.registry?.componentOn<RVMovable>(node, 'Movable');
  if (!movable || !viewer.registry?.getPathForNode(node)) return refused('movable-missing', 'Movable was removed');
  if (!movable.Enabled) return refused('movable-disabled', 'Movable is disabled');
  const owner = movablePoseOwner(node, viewer);
  if (owner) return refused('movable-not-free', `Movable is not free: ${owner}`);
  let inModel = false;
  for (let cur: Object3D | null = node; cur; cur = cur.parent) {
    if (cur === viewer.currentModelRoot) inModel = true;
    // SnapMm is physical mm: reject scaled/sheared parent frames instead of silently changing its unit.
    if (cur !== node && Math.max(Math.abs(Math.abs(cur.scale.x) - 1), Math.abs(Math.abs(cur.scale.y) - 1), Math.abs(Math.abs(cur.scale.z) - 1)) > 1e-6)
      return refused('movable-scaled-parent', 'Move by hand requires an unscaled parent frame');
  }
  return inModel ? null : refused('movable-missing', 'Movable is outside the current model');
}
export function requireMovable(node: Object3D, viewer: HandMoveViewer): MovableHandTarget {
  const failure = checkMovableDraggable(node, viewer);
  if (failure) throw new HandMoveError(failure);
  return { kind: 'movable', node, movable: viewer.registry!.componentOn<RVMovable>(node, 'Movable')! };
}
/** Euler rotation follows frame; yawDeg is always home-relative parent-Y twist. */
export interface MovePosition { positionMm?: readonly number[]; rotationDeg?: readonly number[]; yawDeg?: number; frame?: 'parent' | 'world' }
const DEG = Math.PI / 180;
const PARENT_Y = new Vector3(0, 1, 0);
const ROTATION_TOLERANCE = 1e-6;
const wrapAngle = (angle: number): number => Math.atan2(Math.sin(angle), Math.cos(angle));
const roundedDegrees = (angle: number): number => Number((angle / DEG).toFixed(6)) || 0;
/** Parent-Y swing/twist projection; the 180-degree swing singularity has zero twist. */
function parentYTwist(quaternion: Quaternion): Quaternion {
  const length = Math.hypot(quaternion.y, quaternion.w);
  return length < 1e-12 ? new Quaternion() : new Quaternion(0, quaternion.y / length, 0, quaternion.w / length);
}
/** Absolute parent-Y twist of q * inverse(home), in [0, 360) degrees. Home is yaw zero. */
function homeYaw(quaternion: Quaternion, home: Quaternion): number {
  const twist = parentYTwist(quaternion.clone().multiply(home.clone().invert()));
  const degrees = roundedDegrees(wrapAngle(2 * Math.atan2(twist.y, twist.w)));
  return Number((degrees < 0 ? degrees + 360 : degrees).toFixed(6)) % 360;
}
export function movableSupportsRotation(node: Object3D, viewer: HandMoveViewer): boolean {
  return !movablePoseOwner(node, viewer) && transformDragBackend(node).supportsRotation;
}
export function rotationDegrees(quaternion: Quaternion, reference?: readonly number[]): number[] {
  const e = new Euler().setFromQuaternion(quaternion, 'XYZ');
  const primary = [e.x, e.y, e.z];
  const alternate = [wrapAngle(e.x + Math.PI), wrapAngle(Math.PI - e.y), wrapAngle(e.z + Math.PI)];
  if (reference) {
    // After a world-to-parent conversion, retain the equivalent branch nearest the input.
    const branches = [primary, alternate].map(angles => angles.map((angle, i) => {
      const degrees = roundedDegrees(angle);
      return degrees + 360 * Math.round((reference[i] - degrees) / 360);
    }));
    const distance = (angles: number[]) => angles.reduce((sum, angle, i) => sum + Math.abs(angle - reference[i]), 0);
    return distance(branches[1]) < distance(branches[0]) ? branches[1] : branches[0];
  }
  // Equivalent XYZ branch with the least X/Z tilt: pure Y=120 stays [0,120,0].
  return (Math.abs(alternate[0]) + Math.abs(alternate[2]) + 1e-10 < Math.abs(e.x) + Math.abs(e.z) ? alternate : primary).map(roundedDegrees);
}
export interface MovableMoveResult { positionMm: number[]; rotationDeg: number[]; frame: 'parent' | 'world'; yawDeg?: number }
type MovablePoseRequest =
  | { mode: 'absolute-command'; args: MovePosition }
  | { mode: 'ring-delta'; delta: Quaternion; start: Quaternion };
export function moveMovable(target: MovableHandTarget, viewer: HandMoveViewer, args: MovePosition): MovableMoveResult {
  return writeMovablePose(target, viewer, { mode: 'absolute-command', args });
}
/** XYZ ring deltas are angle-snapped by TransformGizmo, never absolute-Euler snapped here. */
function writeMovablePose(target: MovableHandTarget, viewer: HandMoveViewer, request: MovablePoseRequest): MovableMoveResult {
  const args: MovePosition = request.mode === 'absolute-command' ? request.args : {};
  const isRing = request.mode === 'ring-delta';
  ensureOwnershipFresh(viewer);
  requireMovable(target.node, viewer);
  const triple = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n));
  if (args.rotationDeg !== undefined && args.yawDeg !== undefined)
    throw new HandMoveError(refused('movable-rotation-conflict', 'yawDeg and rotationDeg are mutually exclusive'));
  if (args.yawDeg !== undefined && (typeof args.yawDeg !== 'number' || !Number.isFinite(args.yawDeg)))
    throw new HandMoveError(refused('movable-invalid-rotation', 'yawDeg must be a finite number of home-relative parent-Y degrees'));
  if (args.positionMm === undefined && args.rotationDeg === undefined && args.yawDeg === undefined && !isRing || args.positionMm !== undefined && !triple(args.positionMm)
    || args.frame !== undefined && args.frame !== 'parent' && args.frame !== 'world')
    throw new HandMoveError(refused('movable-invalid-position', 'positionMm must contain three finite numbers; frame is parent or world'));
  if (args.rotationDeg !== undefined && !triple(args.rotationDeg))
    throw new HandMoveError(refused('movable-invalid-rotation', 'rotationDeg must contain three finite XYZ Euler degrees'));
  const backend = transformDragBackend(target.node);
  const pose = backend.capture();
  const desired = args.positionMm ? new Vector3().fromArray(args.positionMm).multiplyScalar(0.001) : pose.position.clone();
  if (args.positionMm && args.frame === 'world' && target.node.parent) desired.applyMatrix4(target.node.parent.matrixWorld.clone().invert());
  const movable = viewer.registry!.componentOn<RVMovable>(target.node, 'Movable')!;
  const axes = movable.allowedAxes;
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!axes[axis] && Math.abs(desired[axis] - pose.position[axis]) > 1e-8)
      throw new HandMoveError(refused('movable-axis-locked', `Movable ${axis.toUpperCase()} axis is locked in the parent frame`));
    desired[axis] = args.positionMm && axes[axis] ? movable.snap(desired[axis]) : pose.position[axis];
  }
  if (![desired.x, desired.y, desired.z].every(Number.isFinite))
    throw new HandMoveError(refused('movable-invalid-position', 'Position or SnapMm exceeds finite parent-frame precision'));
  const quaternion = pose.quaternion.clone();
  let reportedRotation: number[] | undefined;
  if (args.rotationDeg || args.yawDeg !== undefined || isRing) {
    if (!backend.supportsRotation)
      throw new HandMoveError(refused('movable-rotation-unsupported', 'Rotation is supported only on non-physics Movables'));
    const requested = args.rotationDeg?.map(v => v * DEG);
    if (args.yawDeg !== undefined && movable.Rotate !== 'Y')
      throw new HandMoveError(refused('movable-rotation-locked', "yawDeg requires Rotate:'Y'"));
    const next = request.mode === 'ring-delta' ? request.delta.clone().multiply(request.start) : (args.yawDeg !== undefined
      ? new Quaternion().setFromAxisAngle(PARENT_Y, (args.yawDeg % 360) * DEG).multiply(movable.homeQuaternion)
      : new Quaternion().setFromEuler(new Euler(requested![0], requested![1], requested![2], 'XYZ')));
    if (!isRing && args.yawDeg === undefined && args.frame === 'world' && target.node.parent) {
      const parent = target.node.parent.getWorldQuaternion(new Quaternion());
      next.premultiply(parent.invert());
    }
    const delta = next.clone().multiply(pose.quaternion.clone().invert()).normalize();
    if (movable.Rotate === 'none') {
      if (delta.angleTo(new Quaternion()) > ROTATION_TOLERANCE)
        throw new HandMoveError(refused('movable-rotation-locked', 'Movable XYZ rotation is locked in the parent frame'));
      next.copy(pose.quaternion);
    } else if (movable.Rotate === 'Y') {
      const twist = parentYTwist(delta);
      const swing = delta.clone().multiply(twist.clone().invert());
      if (swing.angleTo(new Quaternion()) > ROTATION_TOLERANCE) {
        const locked = Math.abs(swing.x) >= Math.abs(swing.z) ? 'X' : 'Z';
        throw new HandMoveError(refused('movable-rotation-locked', `Movable ${locked} rotation is locked in the parent frame (only parent Y twist is allowed; use yawDeg to set home-relative yaw)`));
      }
      // Preserve the current tilt exactly, including sub-tolerance command noise.
      next.copy(pose.quaternion).premultiply(twist);
      if (movable.SnapDeg > 0) {
        const yaw = homeYaw(next, movable.homeQuaternion);
        const snapped = Math.round(yaw / movable.SnapDeg) * movable.SnapDeg;
        if (!Number.isFinite(snapped))
          throw new HandMoveError(refused('movable-invalid-rotation', 'Rotation or SnapDeg exceeds finite parent-frame precision'));
        // The circular grid starts at zero; an overshooting final cell wraps to zero.
        next.premultiply(new Quaternion().setFromAxisAngle(PARENT_Y, ((snapped < 360 ? snapped : 0) - yaw) * DEG));
      }
    } else if (request.mode === 'absolute-command' && movable.SnapDeg > 0) {
      // Replaying a ring result must not quantize its composed pose a second time.
      if (delta.angleTo(new Quaternion()) <= ROTATION_TOLERANCE) {
        next.copy(pose.quaternion);
        reportedRotation = args.rotationDeg!.slice();
      } else {
        const angles = args.frame === 'world' ? rotationDegrees(next, args.rotationDeg) : args.rotationDeg!;
        const snapped = angles.map(angle => Math.round(angle / movable.SnapDeg) * movable.SnapDeg);
        next.setFromEuler(new Euler(snapped[0] * DEG, snapped[1] * DEG, snapped[2] * DEG, 'XYZ'));
        // Keep the snapped INPUT branch: least-tilt equivalents need not lie on this grid.
        if (args.frame !== 'world') reportedRotation = snapped;
      }
    }
    quaternion.copy(next);
    if (!quaternion.toArray().every(Number.isFinite))
      throw new HandMoveError(refused('movable-invalid-rotation', 'Rotation or SnapDeg exceeds finite parent-frame precision'));
  }
  requireMovable(target.node, viewer);
  backend.write({ position: desired, quaternion });
  const actual = desired.clone();
  if (args.frame === 'world' && target.node.parent) actual.applyMatrix4(target.node.parent.matrixWorld);
  const actualRotation = quaternion.clone();
  if (args.frame === 'world' && target.node.parent) actualRotation.premultiply(target.node.parent.getWorldQuaternion(new Quaternion()));
  const resultBranch = movable.Rotate === 'XYZ' && movable.SnapDeg > 0 ? args.rotationDeg : undefined;
  return { positionMm: actual.multiplyScalar(1000).toArray().map(v => Number(v.toFixed(6))), rotationDeg: reportedRotation ?? rotationDegrees(actualRotation, resultBranch), frame: args.frame ?? 'parent',
    ...(movable.Rotate === 'Y' ? { yawDeg: homeYaw(quaternion, movable.homeQuaternion) } : {}) };
}
export function resetMovable(target: MovableHandTarget, viewer: HandMoveViewer): void {
  ensureOwnershipFresh(viewer);
  const { movable } = requireMovable(target.node, viewer);
  const pose = { position: new Vector3().copy(movable.homePosition), quaternion: movable.homeQuaternion.clone() };
  requireMovable(target.node, viewer);
  transformDragBackend(target.node).write(pose);
}
export class MovableHandDrag {
  readonly start: MovablePose;
  private ended = false;
  constructor(readonly target: MovableHandTarget, private readonly viewer: HandMoveViewer, private readonly onCancel?: () => void) {
    ensureOwnershipFresh(viewer);
    requireMovable(target.node, viewer);
    cancelMovableDrag(target.node);
    this.start = transformDragBackend(target.node).capture();
    activeDrags.set(target.node, this);
  }
  get active(): boolean { return !this.ended; }
  move(position: Vector3, rotationDeg?: readonly number[]): ReturnType<typeof moveMovable> {
    return this.apply({ positionMm: position.clone().multiplyScalar(1000).toArray(), rotationDeg });
  }
  apply(args: MovePosition): ReturnType<typeof moveMovable> {
    if (this.ended) throw new HandMoveError(refused('movable-drag-ended', 'Drag has ended'));
    try { return moveMovable(this.target, this.viewer, args); }
    catch (error) { this.cancel(); throw error; }
  }
  /** Parent-axis ring delta is composed on the drag-start pose, never on Euler components. */
  rotateParent(delta: Quaternion): MovableMoveResult {
    if (this.ended) throw new HandMoveError(refused('movable-drag-ended', 'Drag has ended'));
    try { return writeMovablePose(this.target, this.viewer, { mode: 'ring-delta', delta, start: this.start.quaternion }); }
    catch (error) { this.cancel(); throw error; }
  }
  commit(): void {
    ensureOwnershipFresh(this.viewer);
    const failure = checkMovableDraggable(this.target.node, this.viewer);
    if (failure) { this.cancel(); throw new HandMoveError(failure); }
    this.ended = true;
    activeDrags.delete(this.target.node);
  }
  cancel(): void {
    if (this.ended) return;
    this.ended = true;
    activeDrags.delete(this.target.node);
    // Rollback is deliberately allowed after loss of readiness: gate row 3 requires
    // the drag-start pose on takeover, reset, removal, disabling and mode change.
    checkMovableDraggable(this.target.node, this.viewer);
    transformDragBackend(this.target.node).write(this.start);
    this.onCancel?.();
  }
}
