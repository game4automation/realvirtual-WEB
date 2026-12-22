// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Matrix4, Object3D, Vector3, Quaternion, OrthographicCamera, PerspectiveCamera } from 'three';
import type { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import type { PoseTriad } from './rv-pose-triad';
import type { RVRobotIK } from './rv-robot-ik';
import type { RVRobotGhost } from './rv-robot-ghost';
import type { ArmConfigurationLabels, AxisLimitProximity } from './rv-ik-arm-flags';

import type { RVIKPath } from './rv-ik-path';
import type { AxisOwner } from './rv-axis-ownership';
import type { SignalStore } from './rv-signal-store';
import type { NodeRegistry } from './rv-node-registry';
import type { SelectionSnapshot } from './rv-selection-manager';
import type { IKEditCandidate } from './rv-external-axis-types';
import type { IKEditActive, IKEditValues, IKEditField } from '../hmi/ik-edit-store';
import type { RobotPointEditHost } from '../hmi/robot-point-edit-command';
import type { RVIKTarget } from './rv-ik-target';
import type { TransformGizmo, TransformGizmoHost } from './rv-transform-gizmo';
import type { RobotPointMarkers } from './rv-robot-point-markers';
import type { RobotBusyPointHost } from './rv-robot-point-preview';
import type { CoupledPathPort } from './rv-ik-path-workobject';
import type { GizmoHandle } from './rv-gizmo-manager';
import type { OverlayCategory } from '../overlay-visibility-store';
import type { RVDrive } from './rv-drive';
import type { RVDriveFollowPosition } from './rv-drive-follow-position';

export interface RobotPointSolutionDetails {
  labels?: ArmConfigurationLabels;
  nearLimit?: AxisLimitProximity[];
  railMm?: number;
}
export interface RobotPointConfigurations {
  solutions: number[][];
  selectedIndex: number;
  closestIndex: number;
  /** Parallel to solutions, preserving the existing numeric solution port. */
  details?: RobotPointSolutionDetails[];
  rejected: number;
  rejectedAxes: number[];
}

/** plan-2404 Phase 2c: the follower hooks of the lazy handover logic (`rv-robot-motion-epoch.ts`), reached through
 *  the stateless seam `robotTools.handover` (rv-robot-tools-port.ts). */
export interface FollowerHandoverPort {
  /** In the follower's own update, after the live/force latch; true = a robot motion owns the axis (suspend). */
  update(follower: RVDriveFollowPosition, drive: RVDrive, external: boolean): boolean;
  /** K6: an accepted write on Position, or Enable false -> true. */
  resume(follower: RVDriveFollowPosition): void;
  /** K4/R2-3: an external authority (live, force, remote session) took these axes: every path/editor motion on them ends
   *  with `reason`, its kinematic overwrite is freed and no hold starts. */
  takeover(drives: readonly RVDrive[], reason: string): boolean;
  /** R2-3: a new base on these axes (remote session left): transitions retired, follower holds/pending cleared. */
  rebase(drives: readonly RVDrive[]): void;
}

/** plan-2404 Phase 2c (K1): who moves a robot axis. `editor` = goTo, Jog, moveTcp and the posing
 *  point editor (editor sessions); `des` = the DES RobotHandling cycle (R2-4, DES state). The virtual PLC uses `plc`. */
export type RobotMotionOwnerKind = 'path' | 'editor' | 'des' | 'plc';

/**
 * plan-2404 Phase 2c (K1): the robot-motion lifecycle of one real robot axis (a `RobotIK.Axis` drive or the rail
 * of `externalAxisOf`, K2), recorded on the drive itself, so it is per viewer and needs no lookup in the tick.
 * Written synchronously by the owners' acquire/release (lazy `rv-robot-motion-epoch.ts`), read by the position
 * follower in its own update.
 */
export interface RobotMotionEpoch {
  /** Rises on every acquisition AND every release; monotonic, never restored from a snapshot. */
  epoch: number;
  /** Transitions up to this epoch are retired (end of a simulation reset, DES restore): they start no follower hold. */
  retired: number;
  /** The active owners. Local followers suspend writes while an owner holds the axis. */
  readonly owners: Map<unknown, RobotMotionOwnerKind>;
}

export type RobotBusyKind = 'path' | 'jog' | 'live' | 'foreign' | 'group' | 'chain';
export interface RobotMotionRefusal { kind: RobotBusyKind; reason: string }

/** Shared disclosure for point authoring while the PLC owns the robot. */
export const MOTION_GROUP_POINT_EDIT_HINT = 'The PLC program drives this robot: the change takes effect at its next move to this point.';

/** What the point editor lends its gizmo adapter (plan-2516 Phase 3). */
export interface RobotPointGizmoHooks {
  /** The session gates (claim, run, document); false cancels a running drag. */
  mayEdit(c: IKEditCandidate): boolean;
  /**
   * Live preview at the node's current pose. Undefined means no reach verdict yet.
   * plan-2585 R3-3: `shown` is the dragged DISPLAY pose (world) of a point whose path runs
   * coupled; the gizmo then drags an overlay proxy and `c.node` stays at its authored pose.
   */
  live(c: IKEditCandidate, shown?: Matrix4): boolean | undefined;
  /**
   * Commit the moved pose. `current` is false once the gesture's generation was
   * aborted. Resolves false (or rejects) when nothing was stored: the adapter then
   * puts the node back to its drag-start pose. `prevPos`/`prevQuat` are always the
   * AUTHORED local pose of `c.node` at drag start. `shown` (plan-2585 R3-3): the dropped
   * display pose (world, a private copy) of a coupled point; the editor maps it back to the
   * author's frame with `shownFrame` = F_start, the display frame the proxy was placed in at drag
   * start (a private copy), so WorkObject travel during the gesture never enters the authored pose.
   * Without `shown`, the dragged node is `c.node` itself.
   */
  commit(c: IKEditCandidate, prevPos: [number, number, number], prevQuat: [number, number, number, number],
    current: () => boolean, shown?: Matrix4, shownFrame?: Matrix4): Promise<boolean> | boolean;
  /** A gesture ended without a stored move: refresh the preview at the restored pose. */
  cancelled(c: IKEditCandidate): void;
}

/** The point editor's view of the shared TransformGizmo (lazy, robot tools feature). */
export interface RobotPointGizmo {
  requestSolve?(): void;
  setReach?(reachable: boolean | undefined): void;
  readonly gizmo: TransformGizmo;
  readonly visible: boolean;
  readonly isDragging: boolean;
  /** A commit of the last gesture has not settled; no new gesture starts meanwhile (S4). */
  readonly pending: boolean;
  /** Live solves so far (diagnostics; at most one per frame). */
  readonly liveSolves: number;
  show(c: IKEditCandidate): void;
  hide(): void;
  /** True when the pointer is over a handle — the plugin leaves that press to the gizmo. */
  handleAt(e: PointerEvent): boolean;
  /** Per render: one deferred live solve at most, then the screen-constant size. */
  update(): void;
  /** Cancel the running gesture and abort a pending commit of `robot`'s point (or any). */
  abort(reason: string, robot?: RVRobotIK): void;
  dispose(): void;
}

export interface RobotMotionAuthority {
  owner: 'none' | 'motion-group' | 'live' | 'forced' | 'claimed' | 'unresolved';
  groupId?: string;
  claimant?: AxisOwner;
  reason: string;
}
/** A Robot MotionGroup configured for a robot; `programAddress` null = the program is unbound. */
export interface PlcDrivenRobot {
  groupName: string;
  programAddress: string | null;
  programName: string | null;
}
export type ToolState = Readonly<{ revision: number; tool: Object3D | null }>;
export type ToolStateReader = (robot: Object3D, registry: NodeRegistry) => ToolState;
type TcpCode = 'tcp-change-in-motion' | 'tcp-unknown' | 'tcp-name-ambiguous' | 'tcp-no-tool';
/** A code, optionally followed by its cause (`tcp-change-in-motion: Axis A3 is moving.`). The command,
 *  the Inspector tooltip and ST read the same string from the provider (commands-mcp 1, plan-2807 F7). */
export type TcpRefusal = TcpCode | `${TcpCode}: ${string}`;
export type RobotToolTcpProvider = {
  canSelectTcp?(robot: Object3D, registry: NodeRegistry, tcp?: string): TcpRefusal | null;
  applyRuntimeTcp?(robot: Object3D, registry: NodeRegistry, tcp: string): TcpRefusal | null;
  (robot: Object3D, registry: NodeRegistry): { node: Object3D | null; changed: boolean } | null;
  active?(robot: Object3D, registry: NodeRegistry): {
    node: Object3D | null; name: string | null; selection: string; selectionState: string | null;
    findings: readonly string[]; changePending: boolean; revision: number;
    /** Address of the socket hosting the active tool, or null without a mounted tool. */
    toolAddress?: string | null;
    availableTcps: readonly { node: Object3D; name: string | null; address: string | null; marked: boolean; preferred?: boolean }[];
  };
  describeSolverRefusal?(robot: RVRobotIK): string;
  toolState?: ToolStateReader;
};

export type MotionBusyReason = 'profile' | 'queue' | 'replacement' | 'tracking' | 'braking' | 'reach';
export interface MotionGroupPort {
  motionBusy?(robot: RVRobotIK): MotionBusyReason | null;
  ownerOf(robot: RVRobotIK): object | null;
  /** Static: a Robot MotionGroup whose Kinematics resolves to this robot occurrence (before and after Play).
   *  Resolved from `registry` on every call, never cached. Absent without the PLC feature. */
  configuredFor?(robot: RVRobotIK, registry: NodeRegistry): PlcDrivenRobot | null;
}
export interface RobotPointDisplay {
  angles: number[] | null;
  railMm?: number;
  replay: boolean;
  unavailable: boolean;
  limitRefused: boolean;
}

/** plan-2585: interpolation INTO a point; the segment ending at the point takes its colour (`PATH_INTERP_RGB`). */
export type PathInterp = 'PointToPoint' | 'PointToPointUnsynced' | 'Linear';
/** plan-2585: what a point marker may say about reachability; `unknown` = nothing was checked. */
export type PathReach = 'reachable' | 'unreachable' | 'unknown';
/**
 * plan-2585 point state (Motion semantics): `next` = the target the run moves to (solid ring),
 * `selected` = the edited point of an idle path (solid ring), `pending` = queued (dashed ring),
 * `done` = faded, `error` = every segment red.
 */
export type PathPointState = 'normal' | 'next' | 'selected' | 'pending' | 'done' | 'error';
/** plan-2585 rule V: what of one path is drawn. */
export interface PathVisibility { line: boolean; points: boolean; labels: boolean; ring: boolean }
/** plan-2585 rule V input (`pathVisible`, rv-path-visual.ts); DrawPath and DrawTargets separate. */
export interface PathVisibilityInput {
  inPlacedContent: boolean; selectedTouches: boolean; categoryVisible: boolean;
  /** IKPath.DrawPath | MechanismPath.ShowPath */
  drawPath: boolean;
  /** IKPath.DrawTargets | MechanismPath.ShowPath */
  drawTargets: boolean;
  sampleInactive: boolean; running: boolean;
}
/** plan-2585: what a path consumer supplies to the one drawing block; frames are world poses as DRAWN. */
export interface PathVisualSource {
  readonly count: number;
  /** World pose of point `i`; false = not placeable now (the last pose stays). */
  frame(i: number, out: Matrix4): boolean;
  /** Interpolation INTO point `i` (`PathInterp`); colours the segment ending at `i`. */
  interp(i: number): string;
  state?(i: number): PathPointState;
  /** Cached reach read at placement. Only unreachable overrides the usual bubble style. */
  reach?(i: number): PathReach;
  /** A point moved (called once per moving sync, before states and reach are read). */
  moved?(): void;
  /** Rule V input, written into `out`; without it everything is shown. */
  visibility?(out: PathVisibilityInput): PathVisibilityInput;
}
export interface PathVisualOptions {
  category: OverlayCategory;
  /** Draw the polyline (default true). */
  line?: boolean;
  /** The owner's dot handles (pick handles stay with the owner) and number labels. */
  markers?: readonly GizmoHandle[];
  labels?: readonly GizmoHandle[];
  dotPx?: number;
  /** Maximum glyph height; defaults to the shared bubble label token, fitted for long numbers. */
  labelPx?: number;
  /** At most this many labels (Motion 40); `done` points carry none. */
  maxLabels?: number;
  /** After a visibility change outside a frame (category switch). */
  onChange?(): void;
  /** Rings inside the triad batch of their pose and a faded batch from the start (the MotionTarget overlay's look). */
  inlineRings?: boolean;
  /** Put the triad and faded batches into one named overlay group (the MotionTarget overlay's marker group). */
  groupName?: string;
}
/** plan-2585: one drawn path (implemented by `PathVisual`, rv-path-visual.ts). */
export interface PathVisualHandle {
  readonly line: LineSegments2 | null;
  readonly triads: PoseTriad;
  readonly ring: PoseTriad;
  readonly faded: PoseTriad | null;
  /** Reads poses, states and visibility. Returns true when a point moved. Allocation-free. */
  sync(): boolean;
  /** Places screen-sized markers using current reach and hover. Returns true on a visual change. Allocation-free. */
  frame(camera: PerspectiveCamera | OrthographicCamera, width: number, height: number): boolean;
  /** The drawn position of point `i` (pick projection, F10). */
  displayPosition(i: number, out: Vector3): Vector3;
  /** The drawn pose of point `i`. */
  matrixAt(i: number, out: Matrix4): Matrix4;
  /** The batch and slot point `i` was drawn in by the last sync, null when not drawn (owner-placed labels). */
  slotOf(i: number): { batch: PoseTriad; slot: number } | null;
  refreshVisibility(): void;
  dispose(): void;
}
/** plan-2585: the slot `robotTools.pathVisual`, installed by every feature that draws paths. */
export interface PathVisualFactory {
  create(scene: Object3D, src: PathVisualSource, opts: PathVisualOptions): PathVisualHandle;
  visible(input: PathVisibilityInput, out?: PathVisibility): PathVisibility;
}

/**
 * plan-2562 Phase 3 (gate `robot.pointTriad`): the path points as coordinate triads,
 * keyed by the visualizer's path visual. Implemented by `rv-robot-point-triads.ts`
 * as an adapter over the one drawing block (plan-2585). With `path` (gate `path.visual`)
 * it draws the whole path: line, points, numbers and the next-target ring, in the moving
 * frame of a running coupled path (B9).
 */
export interface RobotPointTriadsPort {
  /** One triad batch with numbered bubbles. The owner updates the optional reach cache in place. */
  add(key: object, scene: Object3D, nodes: readonly Object3D[], markers: readonly GizmoHandle[],
    labels: readonly GizmoHandle[], category: OverlayCategory, visible: boolean, path?: RVIKPath, reaches?: readonly PathReach[]): void;
  /** Re-reads the point poses of `key`; true when a drawn point moved (reach must be re-checked). */
  moved(key: object): boolean;
  /** plan-2585: the drawn pose of point `i` (B9 display pose), null without `key`. */
  pose?(key: object, i: number): Matrix4 | null;
  /** plan-2585: the rail value of the drawn pose of a running coupled path, else undefined. */
  rail?(key: object, i: number): number | undefined;
  /** Releases the batch of `key`; the ring goes with the last path. */
  remove(key: object): void;
  /** The one ring around the selected point, or none. */
  select(node: Object3D | null): void;
  /** Screen-constant rewrite on a pose, camera, projection or canvas change; true when anything was rewritten. */
  frame(camera: PerspectiveCamera | OrthographicCamera, width: number, height: number): boolean;
}

/** plan-2585: the live state of a sample path (`IKPath.Role = Sample`), derived, never stored. */
export type SampleState = 'active' | 'inactive' | 'enabled';
/** plan-2585: the sample state of `IKPath.Role = Sample` (rv-robot-own-program.ts), lazy with the robot tools. */
export interface SamplePort {
  /** null for a path that is not a sample. */
  state(path: RVIKPath): SampleState | null;
  /** May the sample start by itself now (not inactive)? */
  autoStart(path: RVIKPath): boolean;
  /** The session switch (`ik.path.setSampleActive`), not stored, not undoable. */
  set(path: RVIKPath, active: boolean): void;
  /** Drop the cached states (document structure, fields, placements, providers changed). */
  invalidate(): void;
}

/** The slots of the RobotTools seam (`robotTools`, rv-robot-tools-port.ts). */
export interface RobotToolSlots {
  pointKinds?: typeof import('./rv-robot-point-kinds').pointKindsFor;
  current?: RobotTools;
  group?: MotionGroupPort;
  handover?: FollowerHandoverPort;
  /** plan-2585: the one path drawing block, installed by every feature that draws paths. */
  pathVisual?: PathVisualFactory;
  /** plan-2585 F12: the one point-ghost flow (rv-path-point-ghost-session.ts), installed by robot tools and mechanism planner. */
  pointGhost?: PointGhostSlot;
}
/** plan-2585: one point-ghost session per scene; point kinds register adapters on it. */
export interface PointGhostSlot {
  session(scene: Object3D): import('./rv-path-point-ghost-session').PathPointGhostSession;
  dispose(scene: Object3D): void;
}
/** A drawn robot point handle (`drawnRobotPoints`); `at` (plan-2585 F10) = the drawn position when it is not the node's. */
export interface DrawnRobotPoint { node: Object3D; path: Object3D; robot: Object3D; at?: (out: Vector3) => Vector3 }

export interface RobotTools {
  /** Optional point-name drawing, loaded with the robot feature rather than startup. */
  pointNames?(viewer: import('../rv-viewer').RVViewer, nodes: readonly Object3D[], labels: readonly GizmoHandle[], category: OverlayCategory): {
    sync(): void; frame(): void; dispose(): void;
  };
  coupled?: CoupledPathPort;
  /** plan-2585 R3-3 (rv-robot-point-display.ts): the drawn pose of a point; true = a coupled display frame applied. */
  pointDisplayWorld?(c: IKEditCandidate, out: Matrix4): boolean;
  /** plan-2585 R3-3: display pose -> author's frame with `frame` (F_start of the gesture; default the
   *  current display frame); false = the path no longer runs coupled (refuse). */
  pointAuthorWorld?(c: IKEditCandidate, shown: Matrix4, out: Matrix4, frame?: Matrix4): boolean;
  /** plan-2585 R3-3: the rail value the coupled run uses at the display pose `shown`. */
  pointDisplayRail?(c: IKEditCandidate, shown: Matrix4): number | undefined;
  /** plan-2585: sample state of `IKPath.Role = Sample` (gate `path.visual`). */
  sample?: SamplePort;
  pointMarkers: RobotPointMarkers;
  /** Coordinate triads of the path points (plan-2562), absent in hosts that do not draw them. */
  pointTriads?: RobotPointTriadsPort;
  documentRefusal(): string | undefined;
  touched(node: Object3D): void;
  drag(editor: object, active: boolean): void;
  runRefusal(ctx: import('../hmi/rv-command-registry').CommandContext, args: { pathPath?: string; robotPath?: string; timeoutMs?: number }): string | undefined;
  removeRefusal(ctx: import('../hmi/rv-command-registry').CommandContext, args: { targetPath?: string; pathPath?: string; robotPath?: string; index?: number; keepNode?: boolean }): string | undefined;
  follower(node: Object3D, store: SignalStore | null, position: string | null): 'local' | 'live' | 'forced';
  selection(registry: NodeRegistry, snap: SelectionSnapshot, editor: object, yieldMotion: (robot: RVRobotIK) => void, viewer?: import('../rv-viewer').RVViewer): IKEditCandidate[];
  hoverCandidate?(registry: NodeRegistry, node: Object3D, viewer: import('../rv-viewer').RVViewer): IKEditCandidate | null;
  release(editor: object): void;
  refusal(robot: RVRobotIK, editor: object): string | undefined;
  /** Authoring refusal, independent of the real robot's motion ownership. */
  editRefusal(robot: RVRobotIK, editor: object): string | undefined;
  /** Rig refusal only; read-only documents still permit cold display solves. */
  displayRefusal(robot: RVRobotIK): string | undefined;
  /** Cached motion refusal, independent of document access; validated before render. */
  motionRefusal(robot: RVRobotIK, editor: object): RobotMotionRefusal | undefined;
  busyPointFrame(host: RobotBusyPointHost, previous: IKEditCandidate | null, blockedReason?: string): void;
  /** Busy-point sessions are an optional capability; stepper-only tools own no session. */
  clearBusyPoint?(host: RobotBusyPointHost): void;
  pointEditActive(host: RobotBusyPointHost, c: IKEditCandidate, reachable: boolean, path: string): IKEditActive;
  pushEditState(host: RobotBusyPointHost, c: IKEditCandidate, reach: boolean): void;
  showBusyPoint(host: RobotBusyPointHost, c: IKEditCandidate, scene: Object3D, ghosts: Map<RVRobotIK, RVRobotGhost>): boolean;
  frame(editor: object, refresh: () => void, robot?: RVRobotIK): string | undefined;
  invalidate(robot?: RVRobotIK): void;
  pathStart(path: RVIKPath): string | undefined;
  /** plan-2693: before the claim gate of a direct start, release the tools' own soft claims on the
   *  path's robot (a manual Jog, a point editor that poses the arm). Foreign claims stay untouched. */
  pathClaim?(path: RVIKPath): void;
  pathReset(path: RVIKPath): void;
  /** plan-2404 Phase 2c (K1): an IK path run owns `drives` (its RobotIK.Axis drives + rail) or released them (null). */
  pathMotion?(path: RVIKPath, drives: readonly RVDrive[] | null): void;
  /** plan-2404 Phase 2c (R2-1): retire every recorded transition of these drives (end of the reset transaction). */
  retireRobotMotion?(drives: readonly RVDrive[]): void;
  groupEnable(robot: RVRobotIK): void;
  groupChanged(robot: RVRobotIK): void;
  removed(robot: RVRobotIK): void;
  values(target: RVIKTarget): IKEditValues;
  solvePointGesture?(c: import('./rv-external-axis-types').IKTargetEditCandidate, claim: boolean): import('./rv-ik-authoring').IkSolveOutcome;
  pointConfigurations(robot: RVRobotIK, target: RVIKTarget, path?: RVIKPath): RobotPointConfigurations;
  /** Presentation only; the lazy provider owns the ghost and its lifetime. Returns a token-scoped hide. */
  previewPointSolution?(robot: RVRobotIK, angles: readonly number[], railMm?: number): () => void;
  pointEditSession(editor: import('../hmi/robot-point-edit-command').RobotPointEditor): import('../hmi/robot-point-edit-command').RobotPointEditSession;
  commitPointEdit(host: RobotPointEditHost, c: IKEditCandidate, id: string, args: Record<string, unknown>, field: IKEditField): void | Promise<void>;
  commitPointPose(host: RobotPointEditHost, c: IKEditCandidate, position: Vector3, rotation: Quaternion, field: IKEditField): void | Promise<void>;
  pushState(reachable: boolean, solutionCount: number, solutionIndex: number, pose: Pick<IKEditActive, 'poseMm' | 'poseDeg'>): void;
  fieldName(field: keyof IKEditValues): string;
  setValue<K extends keyof IKEditValues>(target: RVIKTarget, field: K, value: IKEditValues[K]): void;
  persistField(nodePath: string, field: string, value: unknown, prev: unknown, allow: () => boolean): void;
  command(id: string, args: Record<string, unknown>, allow: () => boolean): Promise<{ ok: true; value: unknown } | { ok: false; reason: string | null; kind?: string; details?: Readonly<Record<string, unknown>> }>;
  /** Resolves true when the move was stored (plan-2516: the gizmo restores the pose otherwise). */
  persist(c: IKEditCandidate, nodePath: string | null | undefined, prevPos: [number, number, number],
    prevQuat: [number, number, number, number], angles: readonly number[] | null,
    candidates: () => readonly IKEditCandidate[], allow: (current: IKEditCandidate) => boolean, refuse: () => void): Promise<boolean>;
  /** plan-2516 Phase 3: the point editor's gizmo on the shared TransformGizmo. */
  pointGizmo(host: TransformGizmoHost, hooks: RobotPointGizmoHooks): RobotPointGizmo | null;
  /** Whole-arm preview factory, supplied by the same on-demand feature as pointGizmo. */
  solutionGhost(scene: Object3D): RVRobotGhost;
  busyPointPreview(scene: Object3D, ghosts: Map<RVRobotIK, RVRobotGhost>, c: IKEditCandidate,
    display: RobotPointDisplay): Pick<IKEditActive, 'previewState' | 'previewReason'>;
}

/** Generic point authoring seam (plan-2726); feature-owned document writes stay behind the adapter. */
export interface PointEditCandidate {
  kind: 'adapter'; node: Object3D; robot: RVRobotIK;
  params: import('./rv-ik-solver').OpwParams | null; drives: RVDrive[];
  adapter: PointEditKindAdapter; group: Object3D;
}
export interface PointFieldCommand { id: string; args: Record<string, unknown>; valueArg: string }
export type PointEditField =
  | { kind: 'readonly'; id: string; label: string; value: string }
  | { kind: 'number'; id: string; label: string; value: number; unit: string; min?: number; max?: number; command: PointFieldCommand }
  | { kind: 'toggle'; id: string; label: string; value: boolean; command: PointFieldCommand }
  | { kind: 'select'; id: string; label: string; value: string; options: string[]; command: PointFieldCommand };
export interface PointConfigurationChoice {
  value: string; label: string; angles: number[]; railMm?: number; selected: boolean;
  command: { id: string; args: Record<string, unknown> };
}
export interface PointSolve { pending?: boolean; reachable: boolean; angles: number[] | null; railMm?: number; reason?: string }
export interface GridReachRun { readonly revision: number; step(budgetMs: number): void; cancel(): void }
export interface PointEditKindAdapter {
  readonly kind: string; readonly ordinal: false;
  subscribe?(node: Object3D, changed: () => void): () => void;
  reach?(node: Object3D, index: number): 'reachable' | 'unreachable' | 'unknown';
  owns(node: Object3D): boolean;
  candidate(node: Object3D): PointEditCandidate | null;
  editRefusal(c: PointEditCandidate): string | null;
  motionOwner(c: PointEditCandidate): 'free' | 'group' | 'other';
  solve(c: PointEditCandidate, world: Matrix4, seed: readonly number[] | null): PointSolve;
  /** Apply kind-specific real-axis preview (e.g. a rail), only after the editor owns motion. */
  preview?(c: PointEditCandidate, result: PointSolve): void;
  gridCheck?(c: PointEditCandidate, world: Matrix4): GridReachRun;
  configurations(c: PointEditCandidate): PointConfigurationChoice[];
  commitGesture(c: PointEditCandidate, world: Matrix4, previous: { position: [number, number, number]; quaternion: [number, number, number, number] }, current: () => boolean): Promise<boolean>;
  fields(c: PointEditCandidate): PointEditField[];
  label(node: Object3D): string;
  poseCommand(c: PointEditCandidate): { id: string; args: Record<string, unknown> };
}
