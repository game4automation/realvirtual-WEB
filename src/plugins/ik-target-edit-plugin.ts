// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { isOverlayVisible, subscribeOverlayVisibility } from '../core/overlay-visibility-store';

/**
 * ik-target-edit-plugin.ts — Interactive IK target editing (gizmo + quick-edit).
 *
 * Selecting a robot (or one of its IKTargets) makes its path waypoints editable:
 * move the pointer near a pathpoint → a translate/rotate gizmo pops on it; grab an
 * axis arrow (move), a ring (rotate the TCP orientation), or the centre (free move).
 * The robot's joints re-solve (Pieper/Cobot WASM solver) and follow in real time,
 * A selected busy point shows its target pose as a whole-arm ghost.
 *
 * Solution selection: every solve keeps the full REACHABLE configuration set of
 * the active point (shoulder/elbow/wrist branches). The quick-edit popover steps
 * through them (cycleSolution — hovering the stepper previews the neighbor
 * configuration as a whole-arm ghost: reachable cyan, replay grey). The applied
 * configuration is written back to the target's AxisPos by ik.target.solve,
 * through the same registry dispatch used by the toolbar and macro replay.
 *
 * Persistence: moving a point (gizmo drag, numeric pose edit, align shortcut)
 * persists the new LOCAL transform as a scale-less `transformNode` op plus the fresh
 * AxisPos in ONE undoable transaction — edited paths survive scene reloads and
 * every drag is a single undo step.
 * Numeric pose and Align commits dispatch ik.target.set; interpolation uses
 * ik.target.setInterpolation and the remaining parameter fields use ik.target.set.
 * Only the live gizmo gesture writes its transaction through the gesture hooks.
 *
 * Preview/replay consistency: activating a point seeds the
 * closest-solution selection with the target's stored AxisPos, so the preview
 * shows the SAME configuration the replay will drive — not whatever branch
 * happens to be nearest to the robot's momentary pose.
 *
 * The gizmo is the ONE shared `TransformGizmo` (plan-2516 Phase 3): the robot
 * tools feature hands it out through `robotTools.current.pointGizmo`
 * (`rv-robot-point-gizmo.ts`), which owns the drag, the at-most-once-per-frame
 * live solve, the single commit on release, Escape/cancel back to the start pose
 * and the commit generation. This plugin keeps selection, activation, ghosts,
 * the quick-edit popover and the solver it lends the gizmo through hooks. A
 * press on a gizmo handle is left to the gizmo (`handleAt`); the CAPTURE-phase
 * pointerdown here only activates points and picks robots.
 *
 * Marker handles are picked in screen space; robot geometry uses the shared pipeline.
 */

import { Vector3, Quaternion, Euler, Matrix4 } from 'three';
import type { Object3D } from 'three';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { SelectionSnapshot } from '../core/engine/rv-selection-manager';
import { ikSolverRegistry, isSerialChain, solveChainForRobot, solveFrameFor, solvePieperForRobot, targetPoseInBase, type CobotSolveOpts, type IKSolution } from '../core/engine/rv-ik-solver';
import { reachableSolutions, closestSolutionIndex, solutionsWithinLimits, type LimitFilteredSolutions } from '../core/engine/rv-ik-solution-utils';
import { resolveAxisPositions } from '../core/engine/rv-axis-angle-utils';
import { writeLiveAxisPos, reportTargetReplayAngles } from '../core/engine/rv-ik-authoring';
import type { RVRobotGhost } from '../core/engine/rv-robot-ghost';
import { ensureMovableTransform, applyLocalPose, refreshWorldMatricesDeep } from '../core/engine/rv-node-transform';
import type { RobotPointGizmo, RobotPointGizmoHooks, RobotMotionRefusal } from '../core/engine/rv-robot-tools-types';
import { externalAxisHooks } from '../core/engine/rv-external-axis-link';
import type { PointEditCandidate, PointSolve, GridReachRun } from '../core/engine/rv-robot-tools-types';
import type { IKEditCandidate as Candidate } from '../core/engine/rv-external-axis-types';
import { robotTools, pointMarkerGizmos } from '../core/engine/rv-robot-tools-port';
import type { RVRobotIK } from '../core/engine/rv-robot-ik';
import { executePointDelete } from '../core/hmi/point-delete-view';
import { ikEditStore, type IKEditController, type IKEditValues, type IKEditActive, type PoseField, type IKEditField } from '../core/hmi/ik-edit-store';
import { clearProblem, reportProblem } from '../core/hmi/problems-store';
import { popoverStore } from '../core/hmi/popover-store';
import { getSceneStore } from '../core/hmi/scene/scene-store-singleton';
import type { RobotPointEditSession } from '../core/hmi/robot-point-edit-command';
import { withCommandWrites } from '../core/rv-app-profile';


export class IKTargetEditPlugin implements RVViewerPlugin {
  readonly id = 'ik-target-edit';

  /** @internal Lifecycle access for the lazy point-command session. */
  viewer: RVViewer | null = null;
  private unsub: (() => void) | null = null;
  private contentUnsubs: Array<() => void> = [];
  private editCommands: RobotPointEditSession | undefined;

  private candidates: Candidate[] = [];
  private offKindGesture: (() => void) | undefined;
  private gridRun: GridReachRun | undefined;
  adapterSolve: PointSolve | undefined;
  private hovered: Candidate | null = null;
  private hoverOffs: (() => void)[] = [];
  private kindVersion = -1;

  /** The shared gizmo (plan-2516 Phase 3), created on the first activation. */
  gizmo: RobotPointGizmo | null = null;
  /** @internal RobotBusyPointHost adapter for the lazy display implementation. */
  active: Candidate | null = null;
  private readonly solutionGhosts = new Map<RVRobotIK, RVRobotGhost>();
  private readonly updateSolutionGhost = (ghost: RVRobotGhost, robot: RVRobotIK): void => {
    ghost.update();
    if (ghost.disposed) this.solutionGhosts.delete(robot);
  };

  private readonly _v = new Vector3();
  private readonly _hit = new Vector3();
  private readonly _pos = new Vector3();
  private readonly _q = new Quaternion();
  private readonly _dPos = new Vector3();
  private readonly _dScl = new Vector3();
  private readonly _wtmp = new Vector3();
  private readonly _mat = new Matrix4();
  private readonly _q2 = new Quaternion();
  // plan-2585 R3-3: display pose of a coupled point (read-only overlay pose, never persisted).
  private readonly _displayWorld = new Matrix4();
  private readonly _authorWorld = new Matrix4();
  private readonly _shownPos = new Vector3();
  private readonly _shownQuat = new Quaternion();
  /** A persistence solve: the authored pose of `c.node`, never the display pose. */
  private _authorSolve = false;
  /** The dragged display pose of a coupled gesture, set only for the duration of one live solve. */
  private _shownPose: Matrix4 | null = null;
  // Reusable solver tuples (avoid per-frame allocation during drag / live anchor).
  private readonly _p3: [number, number, number] = [0, 0, 0];
  private readonly _q4: [number, number, number, number] = [0, 0, 0, 1];
  private readonly _seed: number[] = [];
  // Reusable Cobot-solve inputs (plan-233 Phase 2): warm start = current drive
  // angles; opts object is mutated per call — never allocated in the drag loop.
  private _warm = new Float64Array(0);
  private readonly _cobotOpts: CobotSolveOpts = {};
  private _lastSnap: SelectionSnapshot | null = null;
  /** Reachable configuration set of the ACTIVE pathpoint (for the solution stepper). */
  _activeSolutions: number[][] = [];
  _activeSolutionIdx = -1;
  _limitRefused = false;
  _busyReason: RobotMotionRefusal | undefined;
  _holdRealPose = false;
  _motionYielded = false;
  _displayReplay = false;
  _displayUnavailable = false;
  _previewState: IKEditActive['previewState'];
  _previewReason: string | undefined;
  /** Fresh display solve only. Replay is never a source for a moved point. */
  private _solvedAngles: number[] | null = null;
  /** plan-2585 R3-3 (RobotBusyPointHost): a stepper hover ghost is shown; the busy ghost does not follow meanwhile. */
  _stepperPreview = false;

  refusal(c: Candidate): string | undefined {
    if (c.kind === 'adapter') return robotTools.current?.documentRefusal() ?? c.adapter.editRefusal(c) ?? undefined;
    return robotTools.current?.documentRefusal() ?? robotTools.current?.editRefusal(c.robot, this) ?? (robotTools.current ? undefined : 'Robot tools are loading');
  }
  private mayPose(c: Candidate): boolean {
    // Keep a busy gesture ghost-only through its cancellation on a free-state
    // selection refresh. activate() then installs the new session state.
    if (c.kind === 'adapter' && c.adapter.motionOwner(c) !== 'free') return false;
    return !!robotTools.current && !this._motionYielded && !this._busyReason && !robotTools.current.refusal(c.robot, this);
  }
  /** @internal The command session validates current candidate membership. */
  mayEdit(c: Candidate): boolean {
    // Refresh and lock-release frames replace candidate wrappers. Accept the
    // same live point, path and robot, while refusing removed/rebuilt content.
    if (!this.candidates.some(current => current.node === c.node && current.robot === c.robot && current.kind === c.kind
      && (current.kind === 'ik-target' && c.kind === 'ik-target' ? current.target === c.target && current.ikPath === c.ikPath
        : current.kind === 'adapter' && c.kind === 'adapter' && current.adapter === c.adapter && !!this.viewer && robotTools.pointKinds?.(this.viewer).has(c.adapter)))) return false;
    const blockedReason = this.refusal(c);
    if (ikEditStore.getSnapshot()?.blockedReason !== blockedReason) ikEditStore.updateValues({ blockedReason });
    return !blockedReason;
  }
  private yieldMotion(robot: RVRobotIK): void {
    if (this.active?.robot === robot) { this._motionYielded = true; this._holdRealPose = true; }
    this.gizmo?.abort('yield', robot);
    if (this.active?.robot === robot) {
      if (this.refusal(this.active)) this.gizmo?.hide();
      this.clearPreview();
    }
  }

  /** What the shared gizmo borrows from this editor (plan-2516 Phase 3). */
  private readonly gizmoHooks: RobotPointGizmoHooks = {
    mayEdit: (c) => this.mayEdit(c) && !this._poseEditPending,
    live: (c, shown) => {
      this._shownPose = shown ?? null;
      try {
        const reach = this.resolve(c);
        this.pushEditState(c, reach);
        return this._displayUnavailable || this._displayReplay ? undefined : reach;
      } finally { this._shownPose = null; }
    },
    commit: (c, prevPos, prevQuat, current, shown, shownFrame) => c.kind === 'adapter'
      ? this.commitAdapter(c, prevPos, prevQuat, current) : shown
      ? this.applyShownPose(c, shown, shownFrame, prevPos, prevQuat, current)
      : this.applyWorldPose(c, this.worldPos(c.node, this._v), this.worldQuat(c.node, this._q), prevPos, prevQuat, current),
    cancelled: (c) => { if (c === this.active && this.mayEdit(c)) this.pushEditState(c, this.resolve(c, this.replaySeed(c))); },
  };

  // ── World read/write that respects the loader's frozen matrixWorld ──
  // Static nodes are frozen (matrixWorldAutoUpdate=false, baked matrixWorld). Calling
  // getWorldPosition()/updateWorldMatrix() RECOMPUTES from (often identity) local
  // matrices and corrupts the pose to the origin. So read straight from matrixWorld.
  private worldPos(node: Object3D, out: Vector3): Vector3 {
    return out.setFromMatrixPosition(node.matrixWorld);
  }
  private worldQuat(node: Object3D, out: Quaternion): Quaternion {
    node.matrixWorld.decompose(this._dPos, out, this._dScl);
    return out;
  }

  init(viewer: RVViewer): void {
    this.viewer = viewer;
    this.kindVersion = robotTools.pointKinds?.(viewer).version ?? -1;
    this.unsub = viewer.on('selection-changed', (s) => this.onSelection(s));
    const refresh = (): void => {
      queueMicrotask(() => {
        if (this.viewer === viewer) this.onSelection(viewer.selectionManager.getSnapshot(), true);
      });
    };
    this.contentUnsubs = [viewer.on('object-hover', hit => this.hoverPoint(hit?.contentNode ?? hit?.node ?? null)), subscribeOverlayVisibility(() => {
      if (!isOverlayVisible('robot-paths') && this.active) {
        this.gizmo?.abort('yield'); this.hideGizmo();
      }
      if (!isOverlayVisible('robot-paths')) this.clearHover();
    }), viewer.on('layout-content-added', refresh), viewer.on('layout-content-removed', refresh),
      viewer.on('component-field-changed', (e) => {
        if (/^(IKPath|RobotIK)(?:_\d+)?$/.test(e.componentType)
          || (this._busyReason && /^IKTarget(?:_\d+)?$/.test(e.componentType))) refresh();
      }), viewer.on('component-reloaded', refresh), viewer.on('layout-transform-update', e => {
        if (this._busyReason && this.active && e.path === viewer.registry?.getPathForNode(this.active.node)) refresh();
      })];
    // pointerdown stays live (click-frequency only) so a robot can be picked — and its
    // path edited — even in planner mode, where the planner's canvas handler would
    // otherwise treat the robot as empty canvas and start a box-select.
    pointMarkerGizmos.set(viewer.scene, () => this.active ? this.gizmo : null);
  }

  onModelCleared(): void {
    this.clearHover();
    this.editCommands?.dispose(); this.editCommands = undefined;
    robotTools.current?.pointMarkers?.clear();
    clearProblem('robot-tools-loading');
    clearProblem('ik-insert-point');
    this.offKindGesture?.(); this.offKindGesture = undefined; this.gridRun?.cancel(); this.gridRun = undefined;
    this._lastSnap = null;
    this.gizmo?.abort('model-cleared'); this.candidates = []; this.hideGizmo(); this.clearPreview();
    this.disposeSolutionGhosts();
    robotTools.current?.release(this);
    // Reset per-robot free-tier claims (plan-233 §11-A3-Reset): the registry is a
    // module singleton, so without this a 1→2→1-robot scene switch would keep the
    // old robot's slot taken and never re-free live-solving for the new scene.
    ikSolverRegistry.resetLiveSolveClaims();
  }

  onModelLoaded(): void {
    const viewer = this.viewer;
    void viewer?.whenSceneReady().then(() => {
      if (viewer && this.viewer === viewer) this.onSelection(viewer.selectionManager.getSnapshot());
    });
  }

  dispose(): void {
    this.clearHover();
    this.offKindGesture?.(); this.offKindGesture = undefined; this.gridRun?.cancel(); this.gridRun = undefined;
    this.editCommands?.dispose(); this.editCommands = undefined;
    for (const off of this.contentUnsubs) off();
    this.contentUnsubs = [];
    this.unsub?.(); this.unsub = null;
    robotTools.current?.release(this);
    if (this.viewer) pointMarkerGizmos.delete(this.viewer.scene);
    robotTools.current?.pointMarkers?.dispose();

    this.hideGizmo();
    this.disposeSolutionGhosts();
    this.gizmo?.dispose(); this.gizmo = null; this.viewer = null;
  }

  private readonly refreshSelection = (): void => { if (this._lastSnap) this.onSelection(this._lastSnap, true); };
  onRender(): void {
    if (this.viewer) {
      const version = robotTools.pointKinds?.(this.viewer).version ?? -1;
      if (version !== this.kindVersion) { this.kindVersion = version; this.refreshSelection(); }
    }
    this.gridRun?.step(6);

    const tools = robotTools.current;
    const previousActive = this.active;
    const blockedReason = tools ? tools.frame(this, this.refreshSelection, previousActive?.robot) : 'Robot tools are loading';
    tools?.busyPointFrame(this, previousActive, blockedReason);
    this.gizmo?.update();
    if (this.active?.kind === 'adapter') {
      const reach = this.active.adapter.reach?.(this.active.node, -1);
      this.gizmo?.setReach?.(reach === 'unreachable' ? false : reach === 'reachable' ? true : undefined);
      if (reach && reach !== 'unknown' && ikEditStore.getSnapshot()?.reachable !== (reach === 'reachable')) ikEditStore.updateValues({ reachable: reach === 'reachable' });
    } else if (this.gizmo && !this.gizmo.isDragging) {
      // commitMovedPose publishes the final IKTarget solve here, and cancellation restores it.
      // A missing solver or an unverified replay gives no reach verdict.
      const state = this.active && ikEditStore.getController() === this.controller ? ikEditStore.getSnapshot() : null;
      this.gizmo.setReach?.(this._displayUnavailable || state?.previewState === 'unavailable' || state?.previewState === 'replay'
        ? undefined : state?.reachable);
    }
    this.solutionGhosts.forEach(this.updateSolutionGhost);
  }

  // ── Selection → candidate pathpoints ──

  /** @internal A completed command refreshes content while keeping its applied drive pose. */
  onSelection(snap: SelectionSnapshot, preserveActive = false, keepRealPose = false): void {
    this.clearHover();
    const viewer = this.viewer;
    const previous = preserveActive ? this.active : null;
    const holdRealPose = keepRealPose || (!!previous && this._holdRealPose);
    this._lastSnap = snap;
    this.candidates = []; this.hideGizmo(!!previous);
    // Release axes claimed for the previous selection FIRST: a running IKPath
    // resumes (driveToTarget from its current target) the moment the robot is
    // deselected or the selection moves to another robot.
    robotTools.current?.release(this);
    if (!robotTools.current && viewer?.registry?.getAll('RobotIK').length) reportProblem({
      id: 'robot-tools-loading', code: 'robot-tools-loading', severity: 'info', title: 'Robot tools are loading',
      detail: 'Point editing is unavailable until the robot tools have loaded.',
    });
    if (viewer?.registry) this.candidates = robotTools.current?.selection(viewer.registry, snap, this, r => this.yieldMotion(r), viewer) ?? [];
    if (viewer?.registry) {
      const robots = viewer.registry.getAll<RVRobotIK>('RobotIK');
      for (const [robot, ghost] of this.solutionGhosts) {
        if (!robots.some(r => r.instance === robot)) { ghost.dispose(); this.solutionGhosts.delete(robot); }
      }
    }
    // Field/reload events refresh membership while a quick edit is committing.
    // Rebind its candidate instead of closing the active controller each time.
    const restored = previous && this.candidates.find(c => c.node === previous.node && c.robot === previous.robot);
    const selected = this.candidates.filter(c => snap.selectedPaths.includes(viewer!.registry!.getPathForNode(c.node)!));
    const active = restored || (selected.length === 1 ? selected[0] : null);
    if (active) this.activate(active, holdRealPose);
    else if (previous) { popoverStore.hide('ik-target'); ikEditStore.clear(); }
  }

  private clearHover(): void {
    for (const off of this.hoverOffs.splice(0)) off();
    if (this.hovered) this.solutionGhosts.get(this.hovered.robot)?.hide();
    this.hovered = null;
  }

  /** Hover borrows the same display solve and ghost presenter, without selecting or claiming axes. */
  private hoverPoint(node: Object3D | null): void {
    if (this.hovered?.node === node) return;
    this.clearHover();
    const viewer = this.viewer, tools = robotTools.current;
    if (!node || this.active || !viewer?.registry || !tools || !isOverlayVisible('robot-paths')) return;
    const c = tools.hoverCandidate?.(viewer.registry, node, viewer);
    if (!c) return;
    this.hovered = c;
    const show = () => {
      if (this.hovered !== c || this.viewer !== viewer || !viewer.registry?.getPathForNode(c.node)) return;
      const angles = this.solveDisplay(c, this.replaySeed(c), 'unavailable');
      tools.busyPointPreview(viewer.scene, this.solutionGhosts, c, { angles,
        railMm: c.kind === 'adapter' ? this.adapterSolve?.railMm : undefined,
        replay: this._displayReplay, unavailable: this._displayUnavailable, limitRefused: this._limitRefused });
      viewer.markRenderDirty();
    };
    if (c.kind === 'adapter') {
      const off = c.adapter.subscribe?.(c.node, show); if (off) this.hoverOffs.push(off);
      const unregister = robotTools.pointKinds?.(viewer).watchGesture(c.adapter, () => this.clearHover());
      if (unregister) this.hoverOffs.push(unregister);
    }
    show();
  }

  // ── Pointer handling (capture phase) ──

  /** Push reachability, solution set and world pose of the active point into
   *  the edit store (no-op when nothing changed — avoids React churn). */
  pushEditState(c: Candidate, reach: boolean): void {
    robotTools.current?.pushEditState(this, c, reach);
  }

  private readonly _euler = new Euler();
  computePose(c: Candidate): Pick<IKEditActive, 'poseMm' | 'poseDeg'> {
    const p = this.worldPos(c.node, this._v);
    const q = this.worldQuat(c.node, this._q);
    this._euler.setFromQuaternion(q, 'XYZ');
    const r1 = (v: number) => Math.round(v * 10) / 10;
    const deg = (rad: number) => rad * 180 / Math.PI;
    return {
      poseMm: [r1(p.x * 1000), r1(p.y * 1000), r1(p.z * 1000)],
      poseDeg: [r1(deg(this._euler.x)), r1(deg(this._euler.y)), r1(deg(this._euler.z))],
    };
  }

  /**
   * The pose and the joint angles move TOGETHER or not at all (plan-773 Phase 4).
   *
   * A drag into an UNREACHABLE pose used to persist the transform and keep the
   * AxisPos of the pose before it: the waypoint then looked fine and drove
   * somewhere else — a drift nobody can see. It is now emptied instead, so the
   * waypoint is visibly replay-less (red ring, and the Problems panel's
   * `IK_PROBLEM_CODES.targetNoAngles` entry says "the waypoint is skipped").
   * Visibly wrong beats invisibly wrong, and it is the same rule the MCP route
   * keeps (`web_robot_target_set` with `allowUnreachable`).
   */
  private commitMovedPose(
    c: Candidate,
    prevPos: [number, number, number],
    prevQuat: [number, number, number, number],
    sourceAngles: readonly number[] | null,
    current: () => boolean = () => true,
  ): Promise<boolean> {
    if (!this.mayEdit(c)) return Promise.resolve(false);
    if (c.kind === 'adapter') return Promise.resolve(false);
    const reach = sourceAngles !== null;
    const externalRefused = this.refuseUnavailableExternalEdit(c);
    if (this._limitRefused || externalRefused) {
      applyLocalPose(c.node, prevPos, prevQuat);
      this.pushEditState(c, false);
      return Promise.resolve(false);
    }
    const angles = sourceAngles ? resolveAxisPositions(sourceAngles, c.drives, [], sourceAngles) : null;
    if (reach && !angles) { this.pushEditState(c, false); return Promise.resolve(false); }
    // ALWAYS — `null` writes an EMPTY AxisPos, never a stale one. The shared
    // helper exists because AxisPos is a raw extras field that no setField
    // executor writes back onto the live instance (see its doc comment).
    // Finding 3: the live replay values change optimistically; a move that is not
    // stored gives them back (the rail adapter writes ExternalAxisPos ahead as well).
    const liveAxis = [...c.target.AxisPos], liveRail = c.target.ExternalAxisPos;
    const nodePath = this.viewer?.registry?.getPathForNode(c.node);
    const giveBack = (): void => {
      c.target.AxisPos = liveAxis; c.target.ExternalAxisPos = liveRail;
      if (nodePath) reportTargetReplayAngles(c.target, c.ikPath, nodePath);
    };
    writeLiveAxisPos(c.target, angles);
    let stored: Promise<boolean>;
    // A synchronous throw gives the live replay values back too (review 2a4a34cca, finding 3).
    // The gesture commits directly (commands-mcp 2) as the equivalent of `ik.target.set`; an application
    // profile that limits generic component writes lets exactly this commit write the point's component.
    try { stored = withCommandWrites('ik.target.set', () => this.persistPose(c, prevPos, prevQuat, angles, current)); } catch (e) { giveBack(); throw e; }
    if (nodePath) reportTargetReplayAngles(c.target, c.ikPath, nodePath);
    this.pushEditState(c, reach);
    return stored.then((ok) => { if (!ok) giveBack(); return ok; }, (e: unknown) => { giveBack(); throw e; });
  }

  /** Solve the final input pose before constructing the existing persistence transaction. */
  private solveMovedAngles(c: Candidate, coupled = false): number[] | null {
    // plan-2585 R3-3: the persistence solve always runs at the AUTHORED pose (AxisPos and rail
    // belong to the authored point), also if a run started coupling during the gesture.
    // Uncoupled gesture: unchanged, the preview may show this solve (authored = drawn pose).
    // Coupled gesture: kept apart from the visible preview, which the caller returns to the
    // display pose; a busy point is solved with the busy ghost's inputs but never presented.
    if (c.kind === 'ik-target' && robotTools.current?.solvePointGesture) {
      const result = robotTools.current.solvePointGesture(c, this.mayPose(c));
      this._limitRefused = result.limitRejected > 0 && !result.reachable || result.externalStatus === 'LimitExceeded';
      this._solvedAngles = result.angles;
      if (result.angles && this.mayPose(c)) this.applyAngles(c, result.angles);
      return result.angles;
    }
    this._authorSolve = true;
    try {
      if (!coupled || this.mayPose(c)) { this.resolve(c); return this._solvedAngles; }
      this._solvedAngles = null;
      if (!this.mayEdit(c)) return null;
      if (c.kind === 'ik-target') c.externalSolved = undefined;
      this.solveDisplay(c, this.replaySeed(c), 'unavailable');
      return this._solvedAngles;
    } finally { this._authorSolve = false; }
  }

  /** plan-2585 R3-3: after a coupled commit the preview shows the display pose again. */
  private refreshDisplayPreview(c: Candidate): void {
    if (c === this.active && this.mayEdit(c)) this.pushEditState(c, this.resolve(c));
  }

  /**
   * plan-2585 R3-3: commit a dropped DISPLAY pose of a coupled point. It maps back to the
   * author's frame with `F_start^-1` (the frame the proxy was placed in at drag start, frozen
   * in the gesture snapshot), so WorkObject travel during the gesture never enters the authored
   * pose (review 2a4a34cca, finding 1). Without F_start, or when the run no longer couples, the
   * display pose has no authored equivalent and the edit is refused without writing anything.
   */
  private applyShownPose(c: Candidate, shown: Matrix4, start: Matrix4 | undefined,
    prevPos: [number, number, number], prevQuat: [number, number, number, number],
    current: () => boolean): Promise<boolean> {
    if (!start || !robotTools.current?.pointAuthorWorld?.(c, shown, this._authorWorld, start)) return Promise.resolve(false);
    this._authorWorld.decompose(this._shownPos, this._shownQuat, this._dScl);
    return this.applyWorldPose(c, this._shownPos, this._shownQuat, prevPos, prevQuat, current, true);
  }

  /** A pose edit that was not stored: the point goes back, the preview follows (finding 7). */
  private restorePose(c: Candidate, prevPos: [number, number, number], prevQuat: [number, number, number, number]): void {
    applyLocalPose(c.node, prevPos, prevQuat);
    refreshWorldMatricesDeep(c.node);
    if (c === this.active && this.mayEdit(c)) this.pushEditState(c, this.resolve(c, this.replaySeed(c)));
  }

  /** A declared but unavailable rail refuses the edit, rather than authoring a six-axis pose. */
  private refuseUnavailableExternalEdit(c: Candidate): boolean {
    if (c.kind === 'adapter') return false;
    const adapter = externalAxisHooks()?.targetEdit;
    if (adapter) return adapter.refuse(c);
    if (!c.robot.externalAxisDeclared()) return false;
    void import('../core/hmi/rv-ik-target-edit-external').then(({ targetEdit }) => targetEdit.refuse(c));
    return true;
  }

  /** Persist the target's CURRENT local transform AND its AxisPos as one
   *  undoable transaction — both halves always, the AxisPos empty when the pose
   *  has no solution. No-op without an active document / registry path. */
  private persistPose(
    c: Candidate,
    prevPos: [number, number, number],
    prevQuat: [number, number, number, number],
    angles: readonly number[] | null,
    current: () => boolean = () => true,
  ): Promise<boolean> {
    if (!this.mayEdit(c)) return Promise.resolve(false);
    return robotTools.current?.persist(c, this.viewer?.registry?.getPathForNode(c.node), prevPos, prevQuat, angles,
      () => this.candidates, x => current() && this.mayEdit(x), () => this.pushEditState(c, false)) ?? Promise.resolve(false);
  }

  private showGizmoAt(c: Candidate): void {
    if (!this.mayEdit(c)) return;
    const viewer = this.viewer, tools = robotTools.current;
    if (!viewer || !tools) return;
    // Single node: the shared gizmo aligns to the TCP / tool frame.
    this.gizmo ??= tools.pointGizmo(viewer, this.gizmoHooks);
    if (!this.gizmo) return;
    ensureMovableTransform(c.node);
    this.gizmo.show(c);
  }

  /** Activate the gizmo and prepare values; parameters open only by command. */
  private activate(c: Candidate, holdRealPose = false): void {
    if (!isOverlayVisible('robot-paths')) return;
    if (!robotTools.current) { this.mayEdit(c); return; }
    if (this.active && this.active.node !== c.node) popoverStore.hide('ik-target');
    this.offKindGesture?.(); this.offKindGesture = undefined;
    if (c.kind === 'adapter' && this.viewer) this.offKindGesture = robotTools.pointKinds?.(this.viewer).watchGesture(c.adapter, () => {
      this.gizmo?.abort('point-kind-removed'); this.gridRun?.cancel(); this.gridRun = undefined; this.hideGizmo(); robotTools.current?.release(this);
    });
    if (c.kind === 'adapter') {
      const offRegistration = this.offKindGesture;
      const offResults = c.adapter.subscribe?.(c.node, () => {
        if (this.active?.node !== c.node || !this.mayEdit(c)) return;
        if (this.gizmo?.isDragging) this.gizmo.requestSolve?.();
        else this.pushEditState(c, this.resolve(c));
      });
      this.offKindGesture = () => { offResults?.(); offRegistration?.(); };
    }
    this.commandHost.observeDocument();
    robotTools.current.touched(c.node);
    this.clearPreview(); this.gizmo?.hide();
    this.active = c;
    robotTools.current.refusal(c.robot, this);
    const owner = c.kind === 'adapter' ? c.adapter.motionOwner(c) : 'free';
    this._busyReason = owner === 'free' ? robotTools.current.motionRefusal(c.robot, this) : { kind: owner === 'group' ? 'group' : 'foreign', reason: 'Robot motion is owned' };
    this._holdRealPose = holdRealPose || !!this._busyReason;
    this._motionYielded = false; this._previewState = undefined; this._previewReason = undefined;
    this.showGizmoAt(c);
    const seed = this.replaySeed(c);
    const editable = this.mayEdit(c);
    const reachable = c.kind === 'adapter' || this._busyReason ? this.showBusyPoint(c)
      : editable && !this._holdRealPose && !this._poseEditPending ? this.resolve(c, seed) : !!this.solveDisplay(c, seed, true);
    const state = this.buildActive(c, reachable);
    if (state) ikEditStore.setActive(state, this.controller, this.viewer ?? undefined);
    // plan-2585 R3-3: a coupled point's display solves leave the stepper list alone; it lists the
    // AUTHORED configurations (the ones a commit stores) from the start (review finding 4).
    if (robotTools.current.pointDisplayWorld?.(c, this._displayWorld)) this.refreshStepperSolutions(c);
  }

  /** The target's stored AxisPos when it holds usable replay angles, else undefined. */
  replaySeed(c: Candidate): readonly number[] | undefined {
    if (c.kind === 'adapter') return undefined;
    return c.target.hasReplayAngles(c.drives.length) ? c.target.AxisPos : undefined;
  }

  private hideGizmo(preserveStore = false): void {
    this.gizmo?.hide();
    this.active = null;
    this._busyReason = undefined; this._holdRealPose = false; this._motionYielded = false;
    this._previewState = undefined; this._previewReason = undefined;
    this._activeSolutions = [];
    this._activeSolutionIdx = -1;
    this._lastLimitRejected = -1;
    this.clearPreview();
    if (!preserveStore) popoverStore.hide('ik-target');
    if (!preserveStore) ikEditStore.clear();
  }

  /** Existing field commands are independent of whether the panel is open. */
  private readonly controller: IKEditController = {
    setProp: (field, value) => this.setProp(field, value),
    setPose: (field, value) => this.setPoseField(field, value),
    align: (mode) => this.alignPose(mode),
    addPoint: (where) => this.addPathpoint(where),
    deleteTarget: () => this.deleteActiveTarget(),
    cycleSolution: (dir) => this.cycleSolution(dir),
    previewSolution: (dir) => this.previewSolution(dir),
    close: () => { this.hideGizmo(); },
  };

  /** Set one world-pose component (mm / degrees) from the numeric editors. */
  private setPoseField(field: PoseField, value: number): void | Promise<void> {
    const c = this.active;
    if (!c || !Number.isFinite(value)) return;
    if (robotTools.current) return this.commandHost.setPose(c, field, value);
    else this.editResult(c, field, 'Robot tools are loading');
  }

  /** Align shortcuts: nearest local axis exactly world-down / snap to the
   *  nearest of the 24 axis-aligned world orientations. Minimal rotations. */
  private alignPose(mode: 'down' | 'world'): void | Promise<void> {
    const c = this.active;
    if (!c) return;
    if (robotTools.current) return this.commandHost.alignPose(c, mode);
    else this.editResult(c, 'align', 'Robot tools are loading');
  }

  /** Apply a WORLD pose during a gesture (parent-local via baked matrices),
   *  refresh gizmo, re-solve, write AxisPos and persist as one undo unit.
   *  Discrete numeric/Align commits use commitWorldPose and the registry. */
  private applyWorldPose(c: Candidate, worldPos: Vector3, worldQuat: Quaternion,
    prevPos: [number, number, number], prevQuat: [number, number, number, number],
    current: () => boolean = () => true, coupled = false): Promise<boolean> {
    if (!this.mayEdit(c) || this._poseEditPending) return Promise.resolve(false);
    // The same pending-edit fence as a gesture — no pose edit while the previous
    // one has not settled, so a failure never restores onto a newer edit.
    const parent = c.node.parent;
    this._wtmp.copy(worldPos);
    if (parent) {
      this._mat.copy(parent.matrixWorld).invert();
      this._wtmp.applyMatrix4(this._mat);
      this.worldQuat(parent, this._q2).invert().multiply(worldQuat);
    } else this._q2.copy(worldQuat);
    applyLocalPose(c.node, this._wtmp.toArray(), this._q2.toArray());
    const fenced = !!getSceneStore();
    if (fenced) this._poseEditPending = true;
    // node-identity 12 (review 2a4a34cca, finding 3): the optimistic authored write above is
    // undone by THIS editor on every failure, including a synchronous throw of the solve or the
    // persistence. A proxy gesture's gizmo never touches c.node, so nobody else would undo it.
    let stored: Promise<boolean>;
    try {
      stored = this.commitMovedPose(c, prevPos, prevQuat, this.solveMovedAngles(c, coupled), current);
    } catch (e: unknown) {
      console.warn('[ik-edit] the pose was not stored:', e instanceof Error ? e.message : e);
      if (fenced) this._poseEditPending = false;
      this.restorePoseSafely(c, prevPos, prevQuat);
      return Promise.resolve(false);
    }
    const settled = stored.then(ok => {
      if (!ok) this.restorePoseSafely(c, prevPos, prevQuat);
      return ok;
    }, (e: unknown) => {
      console.warn('[ik-edit] the pose was not stored:', e instanceof Error ? e.message : e);
      this.restorePoseSafely(c, prevPos, prevQuat);
      return false;
    }).finally(() => { if (fenced) this._poseEditPending = false; });
    // The op and its rail value were built synchronously from the authored solve. A coupled point's
    // ghost then shows the display pose again (also when a run started coupling during an uncoupled
    // gesture's commit); the numeric readout keeps showing the authored world pose (follow-up 6).
    if (coupled || robotTools.current?.pointDisplayWorld?.(c, this._displayWorld)) {
      try { this.refreshDisplayPreview(c); } catch (e: unknown) {
        console.warn('[ik-edit] the display preview could not be refreshed:', e instanceof Error ? e.message : e);
      }
    }
    return settled;
  }

  /** restorePose puts the authored node back FIRST; a throwing preview refresh after it is only logged. */
  private restorePoseSafely(c: Candidate, prevPos: [number, number, number], prevQuat: [number, number, number, number]): void {
    try { this.restorePose(c, prevPos, prevQuat); } catch (e: unknown) {
      console.warn('[ik-edit] the preview could not be refreshed after a refused edit:', e instanceof Error ? e.message : e);
    }
  }

  /** Keep drafts local until the command settles; refusal restores the authored readout. */
  private commitPointCommand(c: Candidate, id: string, args: Record<string, unknown>, field: IKEditField): void | Promise<void> {
    const tools = robotTools.current;
    if (tools) return tools.commitPointEdit(this.commandHost, c, id, args, field);
    else this.editResult(c, field, 'Robot tools are loading');
  }

  private get commandHost(): RobotPointEditSession {
    return this.editCommands ??= robotTools.current!.pointEditSession(this);
  }

  /** Feedback is scoped to its field and survives content-only candidate refreshes. */
  private editResult(c: Candidate, field: IKEditField, error?: string): void {
    this.editCommands?.result(c, field, error);
  }

  /** A numeric pose / align edit has not settled (review 2, finding 7). */
  _poseEditPending = false;

  /** Step through the reachable configurations of the active point and write the
   *  choice back to the target's AxisPos (replay follows the selection). */
  private cycleSolution(dir: 1 | -1): void | Promise<void> {
    const c = this.active;
    if (c && !this.mayEdit(c)) return;
    this.clearPreview();
    if (c) this.refreshStepperSolutions(c);
    const n = this._activeSolutions.length;
    if (!c || n === 0) return;
    if (c.kind === 'adapter') {
      const choices = c.adapter.configurations(c);
      const current = choices.findIndex(x => x.selected);
      const choice = choices[(current + dir + choices.length) % choices.length];
      if (choice) return this.commitPointCommand(c, choice.command.id, choice.command.args, 'configuration');
      return;
    }
    const idx = this._activeSolutionIdx < 0
      ? (dir > 0 ? 0 : n - 1)
      : (this._activeSolutionIdx + dir + n) % n;
    return this.commitPointCommand(c, 'ik.target.solve', { solutionIndex: idx }, 'configuration');
  }

  // ── Solution preview (stepper hover) ──

  /** FK-only whole-arm overlay; the robot moves only on click (cycleSolution). */
  private previewSolution(dir: 1 | -1 | null): void {
    const c = this.active;
    if (c && !this.mayEdit(c)) return;
    this.clearPreview();
    if (dir && c) this.refreshStepperSolutions(c);
    const n = this._activeSolutions.length;
    if (!dir || !c || n < 2) { if (c && (this._busyReason || c.kind === 'adapter')) this.showBusyPoint(c); return; }
    const cur = this._activeSolutionIdx < 0 ? 0 : this._activeSolutionIdx;
    const idx = (cur + dir + n) % n;
    if (idx === this._activeSolutionIdx) return;
    const tools = robotTools.current;
    if (!this.viewer || !tools) return;
    let ghost = this.solutionGhosts.get(c.robot);
    if (!ghost) { ghost = tools.solutionGhost(this.viewer.scene); this.solutionGhosts.set(c.robot, ghost); }
    ghost.show(c.robot, this._activeSolutions[idx], (c.kind === 'ik-target' ? c.externalSolved?.externalAxisMm : this.adapterSolve?.railMm), 'reachable');
    // While this hover ghost is shown the busy ghost must not follow (and replace) it (finding 4).
    this._stepperPreview = true;
  }

  /** A selected busy point borrows the lazy FK overlay and never the robot's axes. */
  showBusyPoint(c: Candidate): boolean {
    const tools = robotTools.current, scene = this.viewer?.scene;
    return !!tools && !!scene && tools.showBusyPoint(this, c, scene, this.solutionGhosts);
  }

  clearPreview(): void {
    this._stepperPreview = false;
    robotTools.current?.clearBusyPoint?.(this);
    for (const ghost of this.solutionGhosts.values()) ghost.hide();
  }

  private disposeSolutionGhosts(): void {
    for (const ghost of this.solutionGhosts.values()) ghost.dispose();
    this.solutionGhosts.clear();
  }

  private buildActive(c: Candidate, reachable: boolean): IKEditActive | null {
    return robotTools.current?.pointEditActive(this, c, reachable,
      this.viewer?.registry?.getPathForNode(c.node) ?? c.node.uuid) ?? null;
  }

  private setProp<K extends keyof IKEditValues>(field: K, value: IKEditValues[K]): void {
    const c = this.active;
    if (!c || c.kind === 'adapter') return;
    const tools = robotTools.current;
    if (!tools) return this.editResult(c, field, 'Robot tools are loading');
    if (field === 'interpolation') this.commitPointCommand(c, 'ik.target.setInterpolation', { mode: value }, field);
    else this.commitPointCommand(c, 'ik.target.set', { fieldsJson: JSON.stringify({ [tools.fieldName(field)]: value }) }, field);
  }

  private deleteActiveTarget(): void | Promise<void> {
    const c = this.active;
    const viewer = this.viewer, reg = viewer?.registry, tools = robotTools.current;
    if (!c || c.kind === 'adapter' || !viewer || !reg || !tools) return;
    if (!this.mayEdit(c)) return;
    const targetPath = reg.getPathForNode(c.node), pathPath = reg.getPathForNode(c.ikPath.node);
    if (!targetPath || !pathPath) return;
    // Rewrite IKPath.Path without the deleted target (matched by node → robust
    // against dedup-renames / runtime reorders).
    // plan-769 Phase 3: a ref of any stored form, read as IKPath's node reads it.
    // Added node: also remove it (and cancel its addNode) so it doesn't
    // resurrect on reload. Original scene GLB nodes only get dropped from the
    // path unless forced; owned asset points use the removal of the document open in the editor.
    // The command now owns these operations and the shared consumer gate;
    // runtime membership stays intact until the edit has actually committed.
    return executePointDelete(viewer, 'ik.target.remove', { targetPath, pathPath }, 'ui',
      args => tools.command('ik.target.remove', args, () => this.mayEdit(c))).then(() => this.refresh());
  }

  /** Insert is a registry command; it resolves and records the interpolated pose. */
  private addPathpoint(where: 'before' | 'after'): void {
    const c = this.active, viewer = this.viewer, tools = robotTools.current;
    const registry = viewer?.registry;
    if (!c || c.kind === 'adapter' || !viewer || !registry || !tools || !this.mayEdit(c)) return;
    const pathPath = registry.getPathForNode(c.ikPath.node), targetPath = registry.getPathForNode(c.node);
    if (pathPath == null || targetPath == null) return;
    void tools.command('ik.target.insert', { pathPath, targetPath, where }, () => this.mayEdit(c)).then(result => {
      if (!result.ok) {
        // A refusal (point no longer editable, document changed) stays silent; a failed
        // insert rolled back inside its transaction and is reported (b149ee45c).
        const code = typeof result.details?.code === 'string' ? result.details.code : result.kind === 'threw' ? 'ik-insert-point-failed' : null;
        if (code === null) return;
        this.pushEditState(c, false);
        reportProblem({ id: 'ik-insert-point', code, severity: 'error', title: 'Cannot insert path point',
          detail: result.reason ?? 'The path point could not be inserted', nodePath: pathPath, componentType: 'IKPath' });
        return;
      }
      if (!result.value || typeof result.value !== 'object'
        || !('created' in result.value) || result.value.created !== true
        || !('path' in result.value) || typeof result.value.path !== 'string') return;
      clearProblem('ik-insert-point');
      this.refresh(); this.activateByPath(result.value.path);
    });
  }

  /** Activate the candidate whose node sits at `nodePath` (after refresh()). */
  private activateByPath(nodePath: string): void {
    const node = this.viewer?.registry?.getNode(nodePath);
    if (!node) return;
    const c = this.candidates.find((x) => x.node === node);
    if (c) this.activate(c);
  }

  /** Rebuild candidates / path visualizer after a structural change. */
  private refresh(): void {
    if (this.viewer && this._lastSnap) this.viewer.emit('selection-changed', this._lastSnap);
  }

  // ── Helpers ──

  // ── Re-solve and apply ──

  /**
   * plan-2585 R3-3: the pose a solve uses. Persistence: the authored node (undefined = its own
   * matrixWorld, the unchanged default). A coupled gesture: the dragged display pose. Otherwise
   * the drawn pose — `displayFrame · node` while the path runs coupled, else the node itself.
   */
  private solvePose(c: Candidate): Matrix4 | undefined {
    if (this._authorSolve) return undefined;
    if (this._shownPose) return this._shownPose;
    return robotTools.current?.pointDisplayWorld?.(c, this._displayWorld) ? this._displayWorld : undefined;
  }

  /** Solve the pose in this._p3/this._q4 (set via targetPoseInBase beforehand),
   *  routed by wrist type (plan-233 Phase 2): NonSpherical robots use the
   *  numerical Cobot solver — with the OPW params as analytic cold-start and
   *  (optionally) `warmStart` joint angles — when a pro solver and a valid
   *  joint chain exist; everything else falls back to the analytic Pieper
   *  solve. No allocation in the drag hot path (reused opts/warm). */
  private solveFor(c: Candidate, warmStart: readonly number[] | null, claim = true): IKSolution[] | null {
    if (c.kind === 'adapter') return null;
    const display = this.solvePose(c);
    const railMm = display ? robotTools.current?.pointDisplayRail?.(c, display) : undefined;
    const rail = railMm !== undefined
      ? externalAxisHooks()?.targetEdit?.solve(c, warmStart, display, claim, railMm)
      : externalAxisHooks()?.targetEdit?.solve(c, warmStart, display, claim);
    if (rail !== undefined) return rail;
    // The registry declaration remains visible before the lazy adapter is installed.
    if (c.robot.externalAxisDeclared()) return null;
    c.drives = c.robot.getAxisDrives();
    if (this._warm.length !== c.drives.length) this._warm = new Float64Array(c.drives.length);
    if (isSerialChain(c.robot.getJointChain())) {
      if (warmStart) for (let i = 0; i < c.drives.length; i++) this._warm[i] = warmStart[i] ?? 0;
      this._cobotOpts.opw = undefined;
      this._cobotOpts.warmStart = warmStart ? this._warm : undefined;
      return solveChainForRobot(c.robot, this._p3, this._q4, this._cobotOpts);
    }
    if (c.robot.WristType === 'NonSpherical' && ikSolverRegistry.canSolveCobot) {
      const chain = c.robot.getJointChain();
      if (chain) {
        if (warmStart) {
          for (let i = 0; i < c.drives.length; i++) this._warm[i] = warmStart[i] ?? 0;
        }
        this._cobotOpts.opw = c.robot.getOpwParams() ?? undefined;
        this._cobotOpts.warmStart = warmStart ? this._warm : undefined;
        return ikSolverRegistry.solveCobot(chain, this._p3, this._q4, this._cobotOpts);
      }
    }
    return solvePieperForRobot(c.robot, this._p3, this._q4);
  }

  /** Explicit stepper actions must not reuse slots checked before a rig/target edit. */
  refreshStepperSolutions(c: Candidate): void {
    c.drives = c.robot.getAxisDrives();
    if (c.kind === 'adapter') {
      const choices = c.adapter.configurations(c);
      this._activeSolutions = choices.map(x => x.angles);
      this._activeSolutionIdx = choices.findIndex(x => x.selected);
      ikEditStore.updateValues({ solutionIndex: this._activeSolutionIdx, solutionCount: choices.length, fields: c.adapter.fields(c) });
      return;
    }
    const set = robotTools.current?.pointConfigurations(c.robot, c.target, c.ikPath);
    if (!set) return;
    this.reportLimitRejections(c, { ...set, kept: set.solutions }, set.solutions.length + set.rejected);
    this._activeSolutions = set.solutions;
    this._activeSolutionIdx = set.selectedIndex;
    ikEditStore.updateValues({ solutionIndex: this._activeSolutionIdx, solutionCount: this._activeSolutions.length });
  }

  /** Re-solve the robot to the candidate's pose and apply the configuration
   *  closest to `seed` (default: current drive angles — drag continuity). Also
   *  keeps the active point's reachable-solution set for the quick-edit stepper.
   *  Returns true if reachable. Refresh the target from its local matrix and
   *  baked parent world, even when frozen; never recurse into frozen ancestors. */
  private resolve(c: Candidate, seed?: readonly number[]): boolean {
    this._solvedAngles = null;
    if (!this.mayEdit(c)) return false;
    if (c.kind === 'adapter') return this.resolveAdapter(c, seed);
    if (!this.mayPose(c)) return this.showBusyPoint(c);
    this._limitRefused = false;
    // Free-tier limit (plan-233 §11-A3): only the first `maxRobots` robots get
    // live re-solving; further robots fall back to AxisPos replay. Claim is keyed
    // by the robot node uuid (stable per scene) and reset on model clear.
    if (!ikSolverRegistry.claimLiveSolve(c.robot.node.uuid)) { this._displayUnavailable = true; return false; }
    const best = this.solveDisplay(c, seed);
    return best ? this.applyAngles(c, best) : false;
  }

  /** Compute the point's display configuration without applying angles or reserving
   *  a licence slot, including through the external-axis adapter. Blocked views may
   *  fall back to valid stored replay angles when the solver has no answer or the
   *  existing free-tier budget denies a solve. Busy-point replay is restricted to
   *  an unavailable solver; other blocked views keep their existing fallback. */
  solveDisplay(c: Candidate, seed?: readonly number[], replayFallback: boolean | 'unavailable' = false): number[] | null {
    if (c.kind === 'adapter') { this.resolveAdapter(c, seed, true); return this.adapterSolve?.angles ?? null; }
    this._solvedAngles = null;
    this._limitRefused = false;
    this._displayReplay = false;
    const rigRefusal = robotTools.current?.displayRefusal(c.robot);
    if (rigRefusal) {
      this._activeSolutions = []; this._activeSolutionIdx = -1;
      this._displayUnavailable = true;
      this._previewState = 'unavailable';
      this._previewReason = `Robot preview unavailable for this rig. ${rigRefusal}`;
      ikEditStore.updateValues({ blockedReason: rigRefusal });
      return null;
    }
    // Same condition `solveFor` below routes on, so pose frame and solver
    // cannot disagree (plan-772 F5).
    refreshWorldMatricesDeep(c.node);
    const displayPose = this.solvePose(c);
    // plan-2585 R3-3 (review 2a4a34cca, finding 4): for a coupled point the stepper lists the
    // AUTHORED configurations, the ones a commit stores (`refreshStepperSolutions`, the persistence
    // solve). A display-pose solve (drawn pose, follow, drag) therefore never touches the list or
    // its index, so "Solution n/m" cannot jump between the display and the authored set, and the
    // per-frame follow solve runs no cold multi-branch solve (finding 2).
    const stepperAuthored = displayPose !== undefined;
    targetPoseInBase(c.robot.node.matrixWorld, displayPose ?? c.node.matrixWorld, this._p3, this._q4,
      solveFrameFor(c.robot.WristType, c.robot.getJointChain()));
    c.drives = c.robot.getAxisDrives();
    // _seed doubles as Cobot warm start AND closest-selection reference.
    this._seed.length = c.drives.length;
    const posing = this.mayPose(c), busy = !!this._busyReason || this._motionYielded;
    for (let i = 0; i < c.drives.length; i++) this._seed[i] = (seed ? seed[i] : busy ? 0 : c.drives[i].currentPosition) ?? 0;
    const allowed = ikSolverRegistry.wouldGrantLiveSolve(c.robot.node.uuid);
    const solutions = allowed ? this.solveFor(c, this._seed, false) : null;
    this._displayUnavailable = solutions === null;
    if (stepperAuthored) { /* the authored list stays (see above) */ }
    else if (allowed) this.refreshSolutionList(c, solutions, false);
    else if (c === this.active) this._activeSolutions = [];
    // The rig's joint limits are a hard gate on the selection (plan-772 Phase 5).
    // The solvers never see the limits, so "reachable" only means the geometry
    // closes; without this a branch that violates a limit could be applied while
    // an admissible one sat next to it. All of them violating one reads as
    // unreachable here — see `solutionsWithinLimits` for what that does NOT fix.
    let best: number[] | null = null;
    if (solutions) {
      if (posing) best = ikSolverRegistry.selectClosest(solutions, this._seed, c.drives);
      else {
        const kept = solutionsWithinLimits(solutions.filter(s => s.reachable).map(s => s.angles), c.drives, this._seed, true).kept;
        best = kept[closestSolutionIndex(kept, this._seed, c.drives)] ?? null;
      }
    }
    if (!best && replayFallback && (replayFallback === true || this._displayUnavailable)) {
      const replay = this.replaySeed(c);
      best = replay ? resolveAxisPositions(replay, c.drives, [], posing ? undefined : replay) : null;
      this._displayReplay = !!best;
      if (best && c === this.active && !stepperAuthored) this._activeSolutions = [best];
    }
    if (c === this.active && !stepperAuthored) this._activeSolutionIdx = best ? closestSolutionIndex(this._activeSolutions, best, c.drives) : -1;
    if (!best) {
      this._limitRefused = c.externalSolved?.externalStatus === 'LimitExceeded' || (solutions?.some(s => s.reachable) ?? false);
      return null;
    }
    this._solvedAngles = this._displayReplay ? null : [...best];
    return best;
  }

  /** Rebuild the stepper's solution list for the ACTIVE point. Pieper returns
   *  the full 8-branch set on every solve, but the numerical Cobot solver
   *  EARLY-EXITS once the warm start converges (one reachable slot) — the
   *  branch variety only comes from a COLD solve. That extra solve is skipped
   *  in the drag hot path (the list from activation stays; it refreshes on
   *  drag end / pose edits via the post-drag resolve).
   *
   *  The list is limit-filtered too, so the stepper cannot offer a configuration
   *  the rig refuses — and the popover's "Solution n/m" count visibly shrinks
   *  when the limits take branches away. */
  private refreshSolutionList(c: Candidate, warmSolutions: IKSolution[] | null, claim = true): void {
    if (c !== this.active) return;
    if (isSerialChain(c.robot.getJointChain()) || (c.robot.WristType === 'NonSpherical' && ikSolverRegistry.canSolveCobot)) {
      if (this.gizmo?.isDragging) return; // keep the last cold list while dragging
      const cold = this.solveFor(c, null, claim);
      this._activeSolutions = this.admissible(c, cold ? reachableSolutions(cold, c.drives) : []);
      return;
    }
    this._activeSolutions = this.admissible(c, warmSolutions ? reachableSolutions(warmSolutions, c.drives) : []);
  }

  /** Last reported joint-limit rejection count — so the note below is logged on
   *  CHANGE only and never once per pointermove. */
  private _lastLimitRejected = -1;

  /** Drop the configurations the candidate's drive limits refuse, and say so.
   *
   *  The quick-edit's "Solution n/m" count already shrinks visibly, and all of
   *  them being refused reads as unreachable (red ring + the Problems entry).
   *  The console line is the third surface, for the case where a user wonders
   *  why a branch they expect is not offered — see doc-web-debugging.md. */
  private admissible(c: Candidate, solutions: number[][]): number[][] {
    const filtered = solutionsWithinLimits(solutions, c.drives, this._seed, !this.mayPose(c));
    this.reportLimitRejections(c, filtered, solutions.length);
    return filtered.kept;
  }

  private reportLimitRejections(c: Candidate, filtered: LimitFilteredSolutions, solutionCount: number): void {
    if (filtered.rejected !== this._lastLimitRejected) {
      this._lastLimitRejected = filtered.rejected;
      if (filtered.rejected > 0) {
        console.info(
          `[ik-edit] ${filtered.rejected} of ${solutionCount} IK configuration(s) discarded at `
          + `"${c.node.name}": joint limits of `
          + `${filtered.rejectedAxes.map((i) => `A${i + 1}`).join(', ')} refuse them in every 360° `
          + 'representation. The solver is not given the limits, so this is a rejection, not a search.',
        );
      }
    }
  }

  /** Validate the entire preview pose before changing any drive. */
  private applyAngles(c: Candidate, angles: readonly number[]): boolean {
    if (!this.mayEdit(c) || !this.mayPose(c)) return false;
    const resolved = resolveAxisPositions(angles, c.drives);
    if (!resolved) { this._limitRefused = true; this.pushEditState(c, false); return false; }
    if (c.kind !== 'adapter') externalAxisHooks()?.targetEdit?.preview(c);
    for (let i = 0; i < c.drives.length; i++) {
      const d = c.drives[i];
      d.positionOverwrite = true;
      d.currentPosition = resolved[i];
      d.applyToNode();
    }
    return true;
  }
  private resolveAdapter(c: PointEditCandidate, seed?: readonly number[], displayOnly = false): boolean {
    if (!displayOnly && this.mayPose(c) && !ikSolverRegistry.claimLiveSolve(c.robot.node.uuid)) { this._displayUnavailable = true; return false; }
    refreshWorldMatricesDeep(c.node);
    const world = this._shownPose ?? c.node.matrixWorld;
    const result = c.adapter.solve(c, world, seed ?? null);
    if (!displayOnly && c.adapter.gridCheck) {
      const next = c.adapter.gridCheck(c, world);
      if (next.revision !== this.gridRun?.revision) { this.gridRun?.cancel(); this.gridRun = next; }
    }
    this.adapterSolve = result; this._solvedAngles = result.angles;
    if (c === this.active) this.refreshStepperSolutions(c);
    this._previewState = result.pending ? 'unavailable' : result.reachable ? 'reachable' : 'unreachable'; this._previewReason = result.reason;
    this._displayReplay = false; this._displayUnavailable = !!result.pending; this._limitRefused = false;
    if (!displayOnly) {
      if (result.angles && this.mayPose(c) && this.applyAngles(c, result.angles)) c.adapter.preview?.(c, result);
      if (this.viewer && robotTools.current) robotTools.current.busyPointPreview(this.viewer.scene, this.solutionGhosts, c,
        { angles: result.angles, railMm: result.railMm, replay: false, unavailable: !!result.pending, limitRefused: false });
    }
    return result.reachable;
  }
  private commitAdapter(c: PointEditCandidate, position: [number, number, number], quaternion: [number, number, number, number], current: () => boolean): Promise<boolean> {
    const viewer = this.viewer;
    const document = this.commandHost.currentDocument();
    const allowed = () => current() && this.viewer === viewer && this.commandHost.currentDocument() === document && this.mayEdit(c);
    if (!allowed()) return Promise.resolve(false);
    refreshWorldMatricesDeep(c.node);
    const next = c.adapter.gridCheck?.(c, c.node.matrixWorld.clone());
    if (next?.revision !== this.gridRun?.revision) { this.gridRun?.cancel(); this.gridRun = next; }
    return c.adapter.commitGesture(c, c.node.matrixWorld.clone(), { position, quaternion }, allowed);
  }

}
