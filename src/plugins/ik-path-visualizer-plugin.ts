// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ik-path-visualizer-plugin.ts — Shows every robot's paths through Robot paths;
 * the category controls lines, markers and numbers for every robot.
 * Mirrors Unity's scene-view path gizmos
 * (IKPath.DrawPath / DrawTargets): a polyline through the waypoints plus a marker
 * + index label at each IKTarget.
 *
 * Two visual cues beyond the plain path:
 * - Each path SEGMENT is colored by the interpolation type that moves to its end
 *   target (PTP / PTP-unsynced / Linear) via per-vertex colors.
 * - Each waypoint MARKER turns red when the pose is not reachable by the analytical
 *   solver (only when a solver + OPW params are available).
 *
 * With the development gate `robot.pointTriad` (plan-2562 Phase 3) every point is a
 * coordinate triad of constant screen size, one batch per path, drawn by the on-demand
 * RobotTools (`rv-robot-point-triads.ts`, shared builder `rv-pose-triad.ts`). The sphere
 * remains the pick handle and shows the point number in its centre. The selected
 * point keeps its bubble and gets the one pooled ring.
 *
 * With the development gate `path.visual` (plan-2585) the one path drawing block
 * (`rv-path-visual.ts`, reached through the same on-demand RobotTools adapter) draws the
 * whole path: line, triads, numbers and, while the path runs, the solid amber ring on its
 * next target (`CurrentTarget`). A running coupled path is drawn in its moving frame (B9),
 * picked where it is drawn (F10) and its reach is checked at the drawn pose and rail value.
 * DrawPath / DrawTargets apply through rule V. This file keeps the pick handles and the
 * reach check. Point names use the public binding snapshot and the shared screen scale;
 * neither dependency loads a Commercial body or the path drawing block.
 *
 * Cross-cutting + selection-driven ⇒ a plugin (not a component). It reacts to the
 * 'selection-changed' viewer event, resolves the selected node's RobotIK ancestor,
 * and retains the path visuals in their shared overlay category. Positions, segment colors and
 * reachability are refreshed each frame so they stay correct as the robot/targets move.
 */

import { LineSegments, BufferGeometry, BufferAttribute, LineBasicMaterial, Vector3 } from 'three';
import type { Object3D, OrthographicCamera, PerspectiveCamera } from 'three';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { SelectionSnapshot } from '../core/engine/rv-selection-manager';
import type { GizmoHandle } from '../core/engine/rv-gizmo-manager';
import type { RVRobotIK } from '../core/engine/rv-robot-ik';
import { type RVIKPath } from '../core/engine/rv-ik-path';
import type { RVIKTarget } from '../core/engine/rv-ik-target';
import { RobotPointReach } from '../core/engine/rv-robot-point-reach';
import { externalAxisHooks, onExternalAxisLinksChanged } from '../core/engine/rv-external-axis-link';
import { ikEditStore } from '../core/hmi/ik-edit-store';
import { robotTools, drawnRobotPoints, drawnRobotPathLines } from '../core/engine/rv-robot-tools-port';
import { registerOverlayProducer, unregisterOverlayProducer, type OverlayCategory } from '../core/overlay-visibility-store';
import type { PathReach, RobotPointTriadsPort, RobotTools } from '../core/engine/rv-robot-tools-types';
import { isReleased } from '../core/rv-release-gate';
import { subscribeIKPointBinding } from '../core/engine/rv-ik-point-binding';
// plan-2585: the ONE colour table of every path drawing (render-free).
import { PATH_INTERP_RGB, PATH_REACH_COLOR } from '../core/engine/rv-path-colors';
import { MotionTargetMarkers } from '../core/engine/rv-motion-target-markers';
import { observeTransformDocumentCommits } from '../core/engine/rv-transform-commit-participants';

/**
 * Marker colours by reach (`PATH_REACH_COLOR`): lavender reachable, red no IK solution,
 * grey UNKNOWN (no solver, no usable OPW parameters, or a cobot whose joint chain could
 * not be derived). `'unknown'` is a first-class state, not a placeholder: the old
 * optimistic default (`fill(true)`) claimed every waypoint was reachable precisely on the
 * rigs where nothing had been checked.
 */
const MARKER_SIZE = 0.28;
const MARKER_OPACITY = 0.95;
const LABEL_SIZE = 0.6;
const SHOW_LABELS = true;

interface PathVisual {
  category: OverlayCategory;
  /** The plain polyline; null when the drawing block draws the whole path (gate `path.visual`). */
  line: LineSegments | null;
  markers: GizmoHandle[];           // one sphere per target (index-aligned with targets)
  labels: GizmoHandle[];
  names?: ReturnType<NonNullable<RobotTools['pointNames']>>;
  targets: readonly RVIKTarget[];
  targetNodes: Object3D[];
  robot: RVRobotIK;
  reach: PathReach[];               // last reachability per target (avoids redundant recolor)
  lastMat: Float64Array;            // cached target matrixWorld (N*16), lossless, for dirty-checking
  lastInterp: string[];             // cached interpolation per target
  /** The RobotTools triads that draw this path (gate `robot.pointTriad`), else round markers. */
  triads?: RobotPointTriadsPort;
}

export class IKPathVisualizerPlugin implements RVViewerPlugin {
  readonly id = 'ik-path-visualizer';

  private viewer: RVViewer | null = null;
  private motionTargets: MotionTargetMarkers | null = null;
  private modelRevision = 0;
  private unsub: (() => void) | null = null;
  private unsubEdit: (() => void) | null = null;
  private deferSelection: (() => void) | null = null;
  private contentUnsubs: Array<() => void> = [];
  /** Node path of the marker currently hidden behind the edit gizmo (or null). */
  private hiddenMarkerPath: string | null = null;
  private readonly shown = new Map<RVIKPath, PathVisual>();
  private readonly _tmp = new Vector3();
  private readonly reachCheck = new RobotPointReach();

  init(viewer: RVViewer): void {
    this.viewer = viewer;
    this.motionTargets = new MotionTargetMarkers(viewer);
    this.attachRuntime();
  }

  onModelCleared(): void {
    this.modelRevision++;
    this.motionTargets?.clear();
    this.clearAll();
  }

  onModelLoaded(): void {
    const viewer = this.viewer;
    const revision = ++this.modelRevision;
    void viewer?.whenSceneReady().then(() => {
      if (this.viewer === viewer && this.unsub && revision === this.modelRevision) this.refreshSelection();
    });
  }

  private refreshSelection(): void {
    const snap = this.viewer?.selectionManager?.getSnapshot();
    if (snap) this.onSelectionChanged(snap);
  }

  /**
   * User switched the plugin off (plan-436). Drops the path visuals and both
   * subscriptions that `init()` installed. `hiddenMarkerPath` is deliberately
   * NOT reset — it is plain bookkeeping, and `onActivate` re-reads it from the
   * edit store anyway.
   */
  onDeactivate(): void {
    this.detachRuntime();
  }

  /**
   * User switched the plugin back on (plan-436). With `onActivate` present the
   * host replays NO `onModelLoaded` (plan-435 invariant 2), so the paths have
   * to be pulled back from the current selection rather than waited for.
   */
  onActivate(viewer: RVViewer): void {
    this.viewer = viewer;
    this.attachRuntime();
    // The edit store may have moved while the subscription was off.
    this.hiddenMarkerPath = ikEditStore.getSnapshot()?.path ?? null;
    // Pull the current selection now (plan-436: ON alone restores the visuals),
    // and once more when placements still loading have settled (plan-2306).
    this.refreshSelection();
    this.onModelLoaded();
    // FORCE the marker state onto the freshly built visuals. Never
    // `syncActiveMarker()` here: it early-returns when the store path already
    // equals `hiddenMarkerPath`, which would leave the actively edited marker
    // fully visible on top of its edit gizmo (plan-436 §2.2).
    this.applyActiveMarker();
  }

  dispose(): void {
    this.detachRuntime();
    this.motionTargets = null;
    this.viewer = null;
  }

  // ── Attach / detach (ONE path, shared by init/dispose and the toggle) ──

  /** Install both subscriptions. Idempotent — repeated off/on cycles never
   *  double a listener (plan-436 F5). */
  private attachRuntime(): void {
    const viewer = this.viewer;
    if (!viewer) return;
    this.unsub?.();
    this.unsub = viewer.on('selection-changed', (snap) => this.onSelectionChanged(snap));
    // Hide the marker of the pathpoint being edited — the edit gizmo sits exactly
    // on it and the fat sphere would bury the gizmo's centre handle.
    this.unsubEdit?.();
    this.unsubEdit = ikEditStore.subscribe(() => this.syncActiveMarker());
    this.contentUnsubs.splice(0).forEach(off => off());
    const pending = new Set<RVIKPath>();
    const changes: Array<{ node?: Object3D; drive: boolean }> = [];
    let queued = false;
    let waiting = false;
    let selectionDirty = false;
    let active = true;
    const schedule = (): void => {
      if (queued) return;
      queued = true;
      // Component binders finish first; all notifications share one visual rebuild.
      queueMicrotask(() => {
        queued = false;
        if (!active || this.viewer !== viewer || !this.unsub) return;
        if (viewer.sceneLoadGate?.loading || viewer.placements?.state === 'materializing') {
          if (!waiting) {
            waiting = true;
            void viewer.whenSceneReady().then(() => {
              waiting = false;
              if (active && this.viewer === viewer && this.unsub) schedule();
            });
          }
          return;
        }
        if (!pending.size && !changes.length && !selectionDirty) return;
        selectionDirty = false;
        const paths = new Set(pending); pending.clear();
        const requests = changes.splice(0);
        try {
          for (const [path, visual] of this.shown) {
            const affected = paths.has(path) || requests.some(({ node, drive }) => drive
              ? !!node && [...visual.robot.getAxisDrives(), externalAxisHooks()?.linkOf(visual.robot)?.drive].some(d => d?.node === node)
              : !node || [path.node, visual.robot.node, path.robot?.node, ...visual.targetNodes].includes(node));
            if (!affected) continue;
            this.disposeVisual(visual);
            this.shown.delete(path);
          }
          this.refreshSelection();
        } catch (error) { console.warn('IK path visual refresh failed', error); }
      });
    };
    const refresh = (node?: Object3D, drive = false): void => {
      this.motionTargets?.invalidateReach();
      changes.push({ node, drive }); schedule();
    };
    this.deferSelection = () => { selectionDirty = true; schedule(); };
    this.contentUnsubs = [
      () => { active = false; pending.clear(); changes.length = 0; },
      viewer.on('ik-paths-rebuilt', ({ paths }) => {
        paths.forEach(path => pending.add(path)); schedule();
      }),
      viewer.on('layout-content-added', ({ root }) => { if (root) this.motionTargets?.add(root); refresh(); }),
      viewer.on('layout-content-removed', ({ root }) => { if (root) this.motionTargets?.remove(root); refresh(); }),
      ...(['component-reloaded',
        'placements-materialized', 'socket-swap-completed', 'editor-structure-changed'] as const).map(type => viewer.on(type, () => refresh())),
      viewer.on('component-field-changed', e => {
        if (/^(IKPath|RobotIK|IKTarget|Drive)(?:_\d+)?$/.test(e.componentType)) refresh(viewer.registry?.getNode(e.nodePath) ?? undefined, e.componentType.startsWith('Drive'));
        else if (/^(MotionTarget|MotionGroup|MotionFrame|AssetReference|AssetOverrides)(?:_\d+)?$/.test(e.componentType)) this.deferSelection?.();
      }),
      observeTransformDocumentCommits(() => this.deferSelection?.()),
      viewer.on('plugins-changed', ({ id }) => { if (id === 'motion-target-grid-preview') this.deferSelection?.(); }),
      onExternalAxisLinksChanged(refresh),
      subscribeIKPointBinding(() => viewer.markRenderDirty?.()),
    ];
  }

  /** Release both subscriptions and every path visual. Shared by `dispose()`
   *  and the user toggle; the plugin holds no permanent resources beyond
   *  them (each `PathVisual` owns its own geometry/material). */
  private detachRuntime(): void {
    this.modelRevision++;
    this.contentUnsubs.splice(0).forEach(off => off());
    this.deferSelection = null;
    this.clearAll();
    this.motionTargets?.clear();
    this.unsub?.();
    this.unsub = null;
    this.unsubEdit?.();
    this.unsubEdit = null;
  }

  /** Fade out the marker under the active edit gizmo; restore the previous one. */
  private syncActiveMarker(): void {
    const activePath = ikEditStore.getSnapshot()?.path ?? null;
    if (activePath === this.hiddenMarkerPath) return;
    this.hiddenMarkerPath = activePath;
    this.applyActiveMarker();
  }

  private applyActiveMarker(): void {
    const registry = this.viewer?.registry;
    if (!registry) return;
    const activePath = this.hiddenMarkerPath;
    let selected: Object3D | null = null;
    for (const visual of this.shown.values()) {
      for (let i = 0; i < visual.targetNodes.length; i++) {
        const isActive = !!activePath && registry.getPathForNode(visual.targetNodes[i]) === activePath;
        // Triads: the selected point keeps its dot (picked through its one entry) and gets the ring.
        if (visual.triads) { if (isActive) selected = visual.targetNodes[i]; continue; }
        visual.markers[i]?.update({ opacity: isActive ? 0 : MARKER_OPACITY });
        if (isActive) robotTools.current?.pointMarkers?.resetCursor();
      }
    }
    robotTools.current?.pointTriads?.select(selected);
    this.frameTriads();
  }

  /** Keep polylines, segment colors and reachability glued to the targets — but only
   *  rebuild when a target actually moved or its interpolation changed (skips the
   *  per-frame solver + buffer upload for idle selections). */
  onRender(): void {
    this.motionTargets?.frame();
    if (this.shown.size === 0) { this.frameTriads(); return; }
    for (const visual of this.shown.values()) {
      visual.names ??= robotTools.current?.pointNames?.(this.viewer!, visual.targetNodes, visual.labels, visual.category);
      visual.names?.sync();
      // plan-2585: the block reads the drawn pose (B9), run state and visibility every frame.
      if (!visual.line) { if (visual.triads!.moved(visual)) this.updateReachability(visual); continue; }
      if (!this.changed(visual)) continue;
      this.updateLine(visual);
      this.updateReachability(visual);
      visual.triads?.moved(visual);
    }
    this.frameTriads();
    for (const visual of this.shown.values()) visual.names?.frame();
  }

  /** Triads follow pose, camera, projection and canvas changes; each check is allocation-free. */
  private frameTriads(): void {
    const viewer = this.viewer, canvas = viewer?.renderer?.domElement;
    if (canvas && robotTools.current?.pointTriads?.frame(viewer!.camera as PerspectiveCamera | OrthographicCamera,
      canvas.clientWidth, canvas.clientHeight)) viewer!.markRenderDirty?.();
  }

  /** True if any target's world matrix or interpolation changed since last check;
   *  syncs the cache as a side effect. (Targets are normally children of the robot,
   *  so a base move is captured via their matrixWorld.) */
  private changed(visual: PathVisual): boolean {
    let dirty = false;
    const nodes = visual.targetNodes;
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i].matrixWorld.elements;
      const base = i * 16;
      for (let k = 0; k < 16; k++) {
        if (visual.lastMat[base + k] !== el[k]) { dirty = true; visual.lastMat[base + k] = el[k]; }
      }
      const interp = visual.targets[i].InterpolationToTarget;
      if (visual.lastInterp[i] !== interp) { dirty = true; visual.lastInterp[i] = interp; }
    }
    return dirty;
  }

  // ── Selection → desired path set ───────────────────────────────

  private onSelectionChanged(_snap: SelectionSnapshot): void {
    const viewer = this.viewer;
    if (!viewer?.registry) { this.clearAll(); return; }
    if (viewer.sceneLoadGate?.loading || viewer.placements?.state === 'materializing') {
      this.deferSelection?.();
      return;
    }
    const registry = viewer.registry;
    this.motionTargets?.sync();
    // Every robot shares the same overlay visibility, including selected robots.
    const desired = new Set<RVIKPath>();
    for (const { instance: robot } of registry.getAll<RVRobotIK>('RobotIK')) {
      const category = 'robot-paths';
      for (const path of robot.getPaths()) {
        desired.add(path);
        const visual = this.shown.get(path);
        if (!visual) {
          const created = this.createVisual(path, robot, category);
          if (created) this.shown.set(path, created);
        }
      }
    }
    // Remove paths no longer desired.
    for (const [path, visual] of this.shown) {
      if (!desired.has(path)) {
        this.disposeVisual(visual);
        this.shown.delete(path);
      }
    }
    robotTools.current?.pointMarkers?.syncPaths();
    // Rebuilt visuals start fully visible — re-hide the actively edited marker.
    this.applyActiveMarker();
  }

  // ── Build / update / dispose visuals ──────────────────────────

  private createVisual(path: RVIKPath, robot: RVRobotIK, category: OverlayCategory): PathVisual | null {
    const viewer = this.viewer;
    if (!viewer) return null;
    const targets = [...path.targets];
    if (targets.length === 0) return null;

    const targetNodes = targets.map((t) => t.node);

    // Markers (+ optional index labels) at each waypoint.
    const markers: GizmoHandle[] = [];
    const labels: GizmoHandle[] = [];
    targets.forEach((t, i) => {
      markers.push(viewer.gizmoManager.create(t.node, {
        shape: 'sphere',
        // Starts UNKNOWN and is recoloured by the updateReachability() call at
        // the end of this method — nothing is claimed before it was checked.
        color: PATH_REACH_COLOR.unknown,
        opacity: MARKER_OPACITY,
        size: MARKER_SIZE,
        attachToNode: true,
        excludeFromRaycast: true, // Always-on-top screen handles, independent of model geometry.
        resolveAncestors: true,
        depthTest: false,
        renderOrder: 9998,
        category,
      }));
      drawnRobotPoints.set(markers[i], { node: t.node, path: path.node, robot: robot.node });
      if (SHOW_LABELS) {
        labels.push(viewer.gizmoManager.create(t.node, {
          shape: 'text',
          color: 0xffffff,
          opacity: 1,
          text: String(i + 1),
          size: LABEL_SIZE,
          attachToNode: true,
          excludeFromRaycast: true,
          category,
        }));
      }
    });

    // plan-2585 (gate `path.visual`): the on-demand drawing block draws the whole path,
    // including the line; without RobotTools (not yet loaded) today's picture stays.
    const tools = robotTools.current?.pointTriads, whole = isReleased('path.visual') ? tools : undefined;
    const triads = whole ?? (isReleased('robot.pointTriad') ? tools : undefined);
    let line: LineSegments | null = null;
    if (!whole) {
      // Polyline as colored SEGMENTS (vertex colors per interpolation type). N-1
      // segments = 2*(N-1) vertices; positions/colors filled by updateLine().
      const segs = Math.max(0, targetNodes.length - 1);
      const geom = new BufferGeometry();
      geom.setAttribute('position', new BufferAttribute(new Float32Array(segs * 2 * 3), 3));
      geom.setAttribute('color', new BufferAttribute(new Float32Array(segs * 2 * 3), 3));
      const mat = new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, depthTest: false });
      line = new LineSegments(geom, mat);
      line.renderOrder = 9997;
      line.frustumCulled = false;
      viewer.scene.add(line);
      // Keep cold visuals correct before the lazy overlay subscriber arrives.
      line.visible = markers[0].root.visible;
      drawnRobotPathLines.set(line, category);
    }
    // Presence belongs to paths existing, even when all robots are selected.
    registerOverlayProducer('robot-paths');

    const visual: PathVisual = {
      category, line, markers, labels, targets, targetNodes, robot,
      reach: targets.map(() => 'unknown'),
      // Float64: the same precision as matrixWorld, so an unchanged rotated target is never "moved".
      lastMat: new Float64Array(targets.length * 16),
      lastInterp: targets.map(() => ''),
      triads,
    };
    triads?.add(visual, viewer.scene, targetNodes, markers, labels, category, markers[0].root.visible, whole && path, visual.reach);
    this.updateLine(visual);
    this.updateReachability(visual);
    this.changed(visual); // prime the dirty cache so the next frame is a no-op
    return visual;
  }

  /** Refresh segment endpoints + per-segment colors (interpolation may change live). */
  private updateLine(visual: PathVisual): void {
    if (!visual.line) return;
    const { position, color } = visual.line.geometry.attributes;
    const nodes = visual.targetNodes;
    for (let s = 0; s < nodes.length - 1; s++) {
      // Read straight from matrixWorld (frozen-node safe — getWorldPosition would corrupt).
      this._tmp.setFromMatrixPosition(nodes[s].matrixWorld);
      position.setXYZ(s * 2, this._tmp.x, this._tmp.y, this._tmp.z);
      this._tmp.setFromMatrixPosition(nodes[s + 1].matrixWorld);
      position.setXYZ(s * 2 + 1, this._tmp.x, this._tmp.y, this._tmp.z);
      // Color the segment by the interpolation used to reach the END target.
      const rgb = PATH_INTERP_RGB[visual.targets[s + 1].InterpolationToTarget] ?? PATH_INTERP_RGB.PointToPoint;
      color.array.set(rgb, s * 6);
      color.array.set(rgb, s * 6 + 3);
    }
    position.needsUpdate = true;
    color.needsUpdate = true;
    // No computeBoundingSphere: the line has frustumCulled = false and isn't raycast.
  }

  /**
   * Refresh the reach cache. PathVisual owns bubble colours in both triad modes.
   *
   * Without OPW parameters or without a solver nothing CAN be checked, so every
   * marker goes to `'unknown'` — it used to return here and leave the whole path
   * at the optimistic `fill(true)` default, i.e. permanently green on exactly
   * the robots where no check had ever run.
   */
  private updateReachability(visual: PathVisual): void {
    const { robot } = visual;
    for (let i = 0; i < visual.targetNodes.length; i++) {
      // plan-2585 B9: the drawn pose and its rail value (a running coupled path), else the teach pose.
      const pose = visual.triads?.pose?.(visual, i) ?? visual.targetNodes[i].matrixWorld, rail = visual.triads?.rail?.(visual, i);
      const target = visual.targets[i], hooks = externalAxisHooks();
      const state = (rail === undefined ? hooks?.reach(robot, target) : hooks?.reach(robot, target, pose, rail))
        ?? this.reachCheck.check(robot, pose);
      if (state === visual.reach[i]) continue;
      visual.reach[i] = state;
      if (!visual.triads) visual.markers[i]?.update({ color: PATH_REACH_COLOR[state] });
    }
  }

  private disposeVisual(visual: PathVisual): void {
    unregisterOverlayProducer('robot-paths');
    for (const h of visual.markers) { drawnRobotPoints.delete(h); h.dispose(); }
    robotTools.current?.pointMarkers?.resetCursor();
    for (const h of visual.labels) h.dispose();
    visual.names?.dispose();
    visual.triads?.remove(visual);
    if (visual.line) {
      drawnRobotPathLines.delete(visual.line);
      this.viewer?.scene.remove(visual.line);
      visual.line.geometry.dispose();
      (visual.line.material as LineBasicMaterial).dispose();
    }
    robotTools.current?.pointMarkers?.syncPaths();
  }

  private clearAll(node?: Object3D, drive = false): void {
    for (const [path, visual] of this.shown) {
      // Cached ownership also covers paths or targets whose binding just changed.
      // Drive limits affect reachability, including the rail outside the robot subtree.
      if (drive
        ? !node || ![...visual.robot.getAxisDrives(), externalAxisHooks()?.linkOf(visual.robot)?.drive].some(d => d?.node === node)
        : node && ![path.node, visual.robot.node, path.robot?.node, ...visual.targetNodes].includes(node)) continue;
      this.disposeVisual(visual);
      this.shown.delete(path);
    }
  }
}
