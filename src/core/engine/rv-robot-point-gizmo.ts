// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-point-gizmo — the IK path-point editor on the ONE shared
 * TransformGizmo (plan-2516 Phase 3; plan-2459 2.8 G). Loaded with the robot
 * tools feature; the eager point-editor plugin reaches it through the
 * `robotTools` port and keeps only selection, ghosts, the quick-edit popover
 * and the solver.
 *
 * Gesture contract:
 *  - Preview: every pointer move re-solves the robot at the dragged pose
 *    (`hooks.live`), AT MOST ONCE PER FRAME — a further move in the same frame
 *    is solved by the next `update()`. The handles turn red while unreachable.
 *  - Release: ONE commit (`hooks.commit`) — one undo step with the angles.
 *  - Cancel (Escape, pointercancel, lost capture, deselect, detach, a robot
 *    that must yield): the gizmo puts the node back to its drag-start pose, no op.
 *  - S4: every gesture gets a generation and an immutable snapshot of its
 *    start pose. Until its commit settled, no new gesture starts (`canDrag`). A
 *    commit that resolves false or rejects restores exactly the snapshot of ITS
 *    generation; `abort` marks the pending generation, so its queued write is
 *    skipped (the `current` check) and the pose comes back as well.
 *  - plan-2585 R3-3: a point whose path runs coupled to a moving WorkObject is drawn at
 *    `displayFrame · node`. The gizmo then hangs on a private display PROXY (never in the
 *    scene, never in a document: bake-picking 13/18), not on `c.node`; live solves and the
 *    commit receive the proxy's world pose as `shown`. The snapshot fixes the dragged object
 *    and its frame for the whole gesture and keeps the authored pose separately, so a late
 *    refusal never writes a display pose onto `c.node` (node-identity 12).
 */

import { robotGizmoRotation, subscribeRobotGizmoRotation } from './rv-robot-gizmo-session';
import { Matrix4, Object3D } from 'three';
import { pointDisplayFrame } from './rv-robot-point-display';
import { isReleased } from '../rv-release-gate';
import { TransformGizmo, type TransformGizmoHost } from './rv-transform-gizmo';
import { applyLocalPose, refreshWorldMatricesDeep } from './rv-node-transform';
import type { IKEditCandidate } from './rv-external-axis-types';
import type { RVRobotIK } from './rv-robot-ik';
import { robotJogOf } from './rv-robot-jog';
import type { RobotPointGizmo, RobotPointGizmoHooks } from './rv-robot-tools-types';

/** Handle tint while the dragged pose is unreachable. */
import { POINT_UNREACHABLE_TINT } from './rv-path-colors';

interface GestureSnapshot {
  readonly gen: number;
  readonly c: IKEditCandidate;
  /** The object this gesture drags, fixed at drag start: `c.node` (author frame) or the display proxy. */
  readonly target: Object3D;
  /** Drag-start local pose of `target` (its own frame). */
  readonly pos: [number, number, number];
  readonly quat: [number, number, number, number];
  /** Drag-start AUTHORED local pose of `c.node`; equals pos/quat when `target` is `c.node`. */
  readonly authorPos: [number, number, number];
  readonly authorQuat: [number, number, number, number];
  /** Proxy gestures: F_start, the display frame at drag start (private copy, never mutated); else null. */
  readonly frame: Matrix4 | null;
}

const tuple3 = (o: Object3D): [number, number, number] => [o.position.x, o.position.y, o.position.z];
const tuple4 = (o: Object3D): [number, number, number, number] =>
  [o.quaternion.x, o.quaternion.y, o.quaternion.z, o.quaternion.w];

class PointGizmo implements RobotPointGizmo {
  readonly gizmo: TransformGizmo;
  private readonly offRotation: () => void;
  private c: IKEditCandidate | null = null;
  /** plan-2585 R3-3: the display proxy of a coupled point (overlay only, parentless, never in the scene). */
  private readonly proxy = new Object3D();
  private readonly shown = new Matrix4();
  /** The display frame the proxy was last placed in (F_start of the next gesture). */
  private readonly proxyFrame = new Matrix4();
  private generation = 0;
  private abortedGen = -1;
  private snapshot: GestureSnapshot | null = null;
  private pendingGen: number | null = null;
  private frame = 0;
  private solvedFrame = -1;
  private liveDirty = false;
  private _liveSolves = 0;

  constructor(host: TransformGizmoHost, private readonly hooks: RobotPointGizmoHooks) {
    this.gizmo = new TransformGizmo(host, {
      canDrag: () => !!this.c && this.pendingGen === null && hooks.mayEdit(this.c),
      onDragStart: (nodes) => this.begin(nodes),
      onChange: () => this.onLive(),
      onDragEnd: (_nodes, moved) => this.end(moved),
      onDragCancel: () => this.cancelled(),
    });
    const syncRotation = () => { this.gizmo.rotationEnabled = robotGizmoRotation(); };
    syncRotation();
    this.offRotation = subscribeRobotGizmoRotation(syncRotation);
  }

  requestSolve(): void { this.liveDirty = true; }
  setReach(reachable: boolean | undefined): void { this.gizmo.setTint(reachable === false ? POINT_UNREACHABLE_TINT : null); }
  get visible(): boolean { return this.c !== null && this.gizmo.attachedNodes.length > 0; }
  get isDragging(): boolean { return this.gizmo.isDragging; }
  get pending(): boolean { return this.pendingGen !== null; }
  get liveSolves(): number { return this._liveSolves; }

  show(c: IKEditCandidate): void {
    if (robotJogOf(c.robot)) { this.hide(); return; }
    if (this.c === c && this.visible) return;
    if (this.gizmo.isDragging) this.gizmo.cancelDrag('selection');
    this.c = c;
    this.gizmo.setTint(null);
    this.gizmo.attach([this.displayTarget(c)]); // single node: the gizmo aligns to the TCP frame
  }

  /**
   * plan-2585 R3-3: the object the gizmo hangs on. A coupled point: the proxy, synced to the
   * drawn pose `displayFrame · node` (the marker's pose). Otherwise `c.node` itself. Reads only.
   */
  private displayTarget(c: IKEditCandidate): Object3D {
    if (!pointDisplayFrame(c, this.proxyFrame)) return c.node;
    refreshWorldMatricesDeep(c.node);
    this.shown.multiplyMatrices(this.proxyFrame, c.node.matrixWorld);
    this.shown.decompose(this.proxy.position, this.proxy.quaternion, this.proxy.scale);
    this.proxy.updateMatrixWorld(true);
    return this.proxy;
  }

  /** Outside a gesture, the gizmo follows the drawn pose (moving WorkObject, run start/stop). */
  private follow(c: IKEditCandidate): void {
    const target = this.displayTarget(c);
    if (this.gizmo.attachedNodes[0] !== target) this.gizmo.attach([target]);
  }

  hide(): void {
    if (this.gizmo.isDragging) this.gizmo.cancelDrag('selection');
    this.c = null;
    this.gizmo.detach();
  }

  handleAt(e: PointerEvent): boolean { return this.gizmo.handleAt(e) !== null; }

  update(): void {
    this.frame++;
    const c = this.c;
    // The dragged object and its frame stay fixed during a gesture and its pending commit.
    if (c && !this.gizmo.isDragging && this.pendingGen === null) this.follow(c);
    if (this.liveDirty && c && this.gizmo.isDragging) this.solveNow(c);
    this.gizmo.update();
  }

  abort(reason: string, robot?: RVRobotIK): void {
    const c = this.snapshot?.c ?? this.c;
    if (robot && c && c.robot !== robot) return;
    if (this.gizmo.isDragging) this.gizmo.cancelDrag(reason);
    if (this.pendingGen !== null) this.abortedGen = this.pendingGen;
  }

  dispose(): void {
    this.offRotation();
    if (this.pendingGen !== null) this.abortedGen = this.pendingGen;
    this.gizmo.dispose();
    this.c = null;
  }

  // ── gesture ──

  private begin(nodes: readonly Object3D[]): void {
    const c = this.c;
    const target = nodes[0];
    if (!c || !target || (target !== c.node && target !== this.proxy)) return;
    // The gizmo made the local transform writable before this call. The dragged object (and
    // with it the frame of pos/quat) is frozen here; the authored pose is kept separately.
    // A proxy gesture also freezes F_start, the display frame the proxy was placed in: the drop
    // maps back with exactly that frame, so WorkObject travel during the gesture never lands
    // in the authored pose (review 2a4a34cca, finding 1).
    // F_start is the frame the proxy was actually placed in (its last follow), not a newer one.
    this.snapshot = Object.freeze({
      gen: ++this.generation, c, target,
      pos: tuple3(target), quat: tuple4(target),
      authorPos: tuple3(c.node), authorQuat: tuple4(c.node),
      frame: target === this.proxy ? this.proxyFrame.clone() : null,
    });
    this.liveDirty = false;
  }

  /** The dragged display pose of a proxy gesture (world; the proxy has no parent), else undefined. */
  private shownOf(snap: GestureSnapshot): Matrix4 | undefined {
    if (snap.target === snap.c.node) return undefined;
    snap.target.updateMatrixWorld(true);
    return this.shown.copy(snap.target.matrixWorld);
  }

  private onLive(): void {
    const c = this.snapshot?.c;
    if (!c) return;
    if (!this.hooks.mayEdit(c)) { this.gizmo.cancelDrag('locked'); return; }
    if (this.solvedFrame === this.frame) { this.liveDirty = true; return; }
    this.solveNow(c);
  }

  private solveNow(c: IKEditCandidate): void {
    this.solvedFrame = this.frame;
    this.liveDirty = false;
    this._liveSolves++;
    const snap = this.snapshot;
    const shown = snap && snap.c === c ? this.shownOf(snap) : undefined;
    const reachable = shown ? this.hooks.live(c, shown) : this.hooks.live(c);
    this.setReach(reachable);
  }

  private end(moved: boolean): void {
    const snap = this.snapshot;
    this.snapshot = null;
    if (!snap) return;
    // A move deferred to the next frame needs no extra preview: the commit solves the final pose.
    this.liveDirty = false;
    this.gizmo.setTint(null);
    if (!moved) return;
    const gen = snap.gen;
    this.pendingGen = gen;
    const current = (): boolean => gen === this.generation && gen !== this.abortedGen;
    // prev is always the AUTHORED pose; a proxy gesture hands over a private copy of its drop pose
    // and its frozen F_start. A proxy gesture without F_start has no authored equivalent: refused.
    const shown = this.shownOf(snap)?.clone();
    let result: Promise<boolean> | boolean;
    try {
      result = !shown ? this.hooks.commit(snap.c, snap.authorPos, snap.authorQuat, current)
        : snap.frame ? this.hooks.commit(snap.c, snap.authorPos, snap.authorQuat, current, shown, snap.frame.clone())
          : false;
    } catch (e) { result = Promise.reject(e); }
    void Promise.resolve(result).then(
      (stored) => { if (!stored) this.restore(snap); },
      (e: unknown) => {
        console.warn('[robot-point-gizmo] the move was not stored:', e instanceof Error ? e.message : e);
        this.restore(snap);
      },
    ).finally(() => { if (this.pendingGen === gen) this.pendingGen = null; });
  }

  /**
   * Put the dragged object back to the snapshot of ITS gesture (S4) and refresh the preview.
   * plan-2585 R3-3 / node-identity 12: the target and its frame come from the snapshot only. A
   * display proxy is never mapped onto `c.node` (the editor's own refusal puts the AUTHORED pose
   * back); the proxy follows the drawn pose again only while it still belongs to this candidate.
   */
  private restore(snap: GestureSnapshot): void {
    if (snap.target === snap.c.node) {
      applyLocalPose(snap.c.node, snap.pos, snap.quat);
      refreshWorldMatricesDeep(snap.c.node);
    } else if (this.c === snap.c && this.gizmo.attachedNodes[0] === snap.target) {
      this.follow(snap.c);
    }
    this.hooks.cancelled(snap.c);
  }

  private cancelled(): void {
    const snap = this.snapshot;
    this.snapshot = null;
    this.liveDirty = false;
    this.gizmo.setTint(null);
    if (snap) this.hooks.cancelled(snap.c);
  }
}

/**
 * The editor's viewer as the gizmo host. The inline gizmo this replaces never asked
 * for render/shadow invalidation, so a host without them (a headless editor) stays
 * usable; the rest is read live.
 */
function hostOf(v: TransformGizmoHost): TransformGizmoHost {
  return {
    get camera() { return v.camera; }, get renderer() { return v.renderer; }, get scene() { return v.scene; },
    get controls() { return v.controls; }, get pointerPickBlocked() { return v.pointerPickBlocked; },
    markRenderDirty: () => v.markRenderDirty?.(), markShadowsDirty: () => v.markShadowsDirty?.(),
  };
}

/** The point editor's gizmo; IMPLEMENTS RobotTools::pointGizmo. */
export function createRobotPointGizmo(host: TransformGizmoHost, hooks: RobotPointGizmoHooks): RobotPointGizmo | null {
  if (!isReleased('robot.pointGizmo')) return null;
  return new PointGizmo(hostOf(host), hooks);
}
